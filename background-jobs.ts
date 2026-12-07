// Runs shell commands as background jobs, so that the agent can go on working while they run.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	getShellConfig,
	isToolCallEventType,
	truncateTail,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

type Job = {
	id: number;
	description: string;
	command: string;
	pgid: number; // child.pid from the spawn: the shell leads its own process group
	outputPath: string;
	status: string; // "running" until the first event that ends the job, such as "exited 1"
	startedAt: number;
	endedAt?: number;
	readPosition: number; // bytes of output already returned by job_output: the file's size at that call
	exitCode?: number | null; // the shell's exit code; null when a signal ended it
	timeoutTimer?: NodeJS.Timeout; // stops the job at its timeout
	sizeTimer?: NodeJS.Timeout; // checks the output file's size every 250 ms
	stopping?: Promise<boolean>; // the job's one stop, shared by every request; true if it gave up
	gone?: boolean; // the group was seen gone, or counted as gone when a stop gave up: never signal it again
};

// The `details` of the end message. pi stores it in the session, so a later version must still read it.
type EndDetails = {
	id: number;
	description: string;
	command: string;
	status: string;
	exitCode: number | null;
	durationMs: number;
	outputPath: string;
};

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

const formatDuration = (ms: number) => {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
	return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

// Strips ANSI escape sequences, keeps the text after the last \r of each line, drops other control characters.
const clean = (text: string) =>
	text
		.replace(/\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -\/]*[0-~]/g, "")
		.split("\n")
		.map((line) => line.split("\r").filter(Boolean).pop() ?? "")
		.join("\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

// Reads a job's output file from byte `from` to its end, but at most its last `maxBytes`, then cleans it and keeps
// its last `maxLines` lines. Returns the file's size as read and whether output after `from` was skipped. Throws when
// the file cannot be read.
const readOutput = (path: string, from: number, maxBytes: number, maxLines: number) => {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(from, size - maxBytes);
		// Reading one byte more shows whether the first line is cut: if so, it is dropped.
		const extra = start > from ? 1 : 0;
		const buffer = Buffer.alloc(Math.max(0, size - start + extra)); // empty when the file shrank below `from`
		let data = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start - extra));
		if (extra) {
			// Drop the cut first line, unless it is all there is: then keep its end, without the extra byte.
			const newline = data.indexOf(10);
			data = data.subarray(newline >= 0 && newline < data.length - 1 ? newline + 1 : 1);
		}
		const text = clean(data.toString()).replace(/\n$/, ""); // so a cut and an uncut result end alike
		return { size, skipped: start > from, ...truncateTail(text, { maxLines, maxBytes }) };
	} finally {
		closeSync(fd);
	}
};

const OUTPUT_LIMIT = 256 * 1024 * 1024; // as pi's exec; /tmp is often held in RAM
const GAVE_UP =
	"Some of the job's processes may still be running: its process group was still there 2 s after SIGKILL.";

// Sends a signal to a job's process group: every signal the extension sends goes through here. Returns whether the
// group is still there. Never throws, as a throw in a timer or an exit callback would crash pi.
const kill = (job: Job, signal: NodeJS.Signals | 0) => {
	// Once the group is gone its id may be reused; a group id of 0 or 1 would reach pi's own group or every process.
	if (job.gone || job.pgid <= 1) return false;
	try {
		process.kill(-job.pgid, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true; // EPERM: still there
		job.gone = true;
		return false;
	}
};

export default function (pi: ExtensionAPI) {
	const jobs: Job[] = [];
	let outputDir: string | undefined;
	let ctx: ExtensionContext | undefined;
	let closing = false; // once set, nothing calls pi or ctx: both throw after the session is replaced

	const updateStatus = () => {
		const running = jobs.filter((job) => !job.endedAt);
		const text = running.length
			? `jobs: ${running.length} running: ${running.map((job) => job.description).join(", ")}`
			: undefined;
		ctx?.ui.setStatus("background-jobs", text);
	};

	const jobById = (id: number) => {
		const job = jobs.find((job) => job.id === id);
		if (!job) throw new Error(`No background job with id ${id}. job_list lists this session's jobs.`);
		return job;
	};

	// Runs once per job, when its stop is over: then tells the agent, unless the session is ending or the agent
	// stopped the job itself.
	const finish = (job: Job, gaveUp: boolean) => {
		if (job.endedAt) return;
		job.endedAt = Date.now();
		clearTimeout(job.timeoutTimer);
		clearInterval(job.sizeTimer);
		if (closing) return;
		updateStatus();
		if (job.status === "stopped") return;
		const { id, description, command, status, outputPath } = job;
		const durationMs = job.endedAt - job.startedAt;
		let output: string;
		try {
			const { size, skipped, truncated, outputLines, content } = readOutput(outputPath, 0, 4096, 20);
			const heading = skipped || truncated ? `Last ${outputLines} lines of output:` : "Output:";
			const lines = content ? `${heading}\n${content}` : "No output.";
			output = `Output file: ${outputPath} (${formatSize(size)})\n${lines}`;
		} catch (error) {
			// A throw here would crash pi: this runs in the child's exit callback.
			const reason = error instanceof Error ? error.message : error;
			output = `Output file: ${outputPath}\nCannot read the output file: ${reason}`;
		}
		pi.sendMessage<EndDetails>(
			{
				customType: "background-job",
				content:
					`Background job ${id} ended: ${status} after ${formatDuration(durationMs)}.\n` +
					(gaveUp ? `${GAVE_UP}\n` : "") +
					`Description: ${description}\nCommand: ${command}\n${output}`,
				display: true,
				details: { id, description, command, status, exitCode: job.exitCode ?? null, durationMs, outputPath },
			},
			{ deliverAs: "steer", triggerTurn: true },
		);
	};

	// Sets the job's status if it is still running, then stops its process group: SIGTERM, then SIGKILL after 5 s,
	// sent again at each check for 2 s more, as macOS signals a group's members one by one. A later request joins the
	// stop in progress. Runs the finish step at the end, and resolves with whether the stop gave up.
	const stop = (job: Job, status?: string) => {
		if (status && job.status === "running") job.status = status; // the first event sets the status
		return (job.stopping ??= (async () => {
			let alive = kill(job, "SIGTERM");
			for (let ms = 100; alive && ms <= 7000; ms += 100) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				alive = kill(job, ms < 5000 ? 0 : "SIGKILL");
			}
			if (alive) job.gone = true; // gave up: nothing signals the group again
			finish(job, alive);
			return alive;
		})());
	};

	// pi exits without awaiting session_shutdown, as on a second SIGTERM or a crash. An exit handler must be
	// synchronous, hence SIGKILL at once.
	const killAll = () => {
		for (const job of jobs) kill(job, "SIGKILL");
	};

	pi.registerMessageRenderer<EndDetails>("background-job", (message, { expanded, outputPad, keyText }, theme) => {
		if (!message.details) return undefined; // pi falls back to its default box
		const { id, description, status, durationMs } = message.details;
		const color = status === "exited 0" ? "success" : status.startsWith("exited ") ? "error" : "warning";
		const line = theme.fg(color, `Job ${id} (${description}) ${status} after ${formatDuration(durationMs)}`);
		const hint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
		return new Text(line + (expanded ? `\n${message.content}` : hint), outputPad, 0);
	});

	pi.on("session_start", (_event, c) => {
		ctx = c;
		process.on("exit", killAll);
	});
	// Every job stops with the session: a new extension instance could not see, stop or report them.
	pi.on("session_shutdown", async () => {
		closing = true;
		for (const job of jobs) {
			clearTimeout(job.timeoutTimer);
			clearInterval(job.sizeTimer);
		}
		await Promise.all(jobs.map((job) => stop(job))); // pi waits for this handler
		process.off("exit", killAll); // or each /reload would add one
	});

	// A bash command ending in a single & leaves a process that nothing tracks or stops. Only the end of the whole
	// command counts, so `a && b`, `2>&1`, `cmd & wait`, `echo "a&b"` and `echo \&` pass. The user's own ! commands
	// go through user_bash, not tool_call.
	pi.on("tool_call", (event) => {
		if (isToolCallEventType("bash", event) && /(^|[^&\\])&\s*$/.test(event.input.command)) {
			return {
				block: true,
				reason:
					"A trailing & leaves a process that nothing tracks or stops. Use job_start for " +
					"a command that keeps running, or remove the & to run it in the foreground.",
			};
		}
	});

	pi.registerTool({
		name: "job_start",
		label: "job_start",
		description:
			"Start a shell command as a background job and return at once. It runs like bash, with " +
			"stdin from /dev/null; stdout and stderr go to an output file. You get a message when it " +
			"ends on its own. Running jobs are stopped when the session ends.",
		promptSnippet: "Run a command as a background job (servers, watchers, long scripts and tests)",
		promptGuidelines: [
			"Use job_start for commands that run until stopped, such as dev servers and watchers, " +
				"or that may take more than about a minute, such as long scripts, builds and test runs. " +
				"Use bash for shorter commands.",
			"Never leave a process running after a bash call (a trailing `&`, `nohup`, `disown`): " +
				"nothing tracks or stops it. Use job_start instead.",
			"Before starting a server with job_start, check job_list for one that is already running.",
		],
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to run" }),
			description: Type.String({ description: "Short label for the job, 5-10 words" }),
			timeout: Type.Optional(
				Type.Number({
					description: "Seconds until the job is stopped (optional, no default). Leave it out for servers",
				}),
			),
		}),
		async execute(_toolCallId, { command, description, timeout }, _signal, _onUpdate, toolCtx) {
			if (closing) throw new Error("The session is ending: no new job can start.");
			// As pi's bash checks its timeout: setTimeout would fire at once for 0, a negative or a longer delay.
			if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
				throw new Error("Invalid timeout: must be a finite number of seconds");
			}
			if (timeout !== undefined && timeout * 1000 > 2_147_483_647) {
				throw new Error("Invalid timeout: maximum is 2147483.647 seconds");
			}

			// Read when a job starts: pi.getSettings() throws while the extension loads.
			const settings = pi.getSettings();
			const shellPath = settings.shellPath?.replace(/^~(?=\/|$)/, homedir()); // as pi expands it
			const { shell, args } = getShellConfig(shellPath);
			const script = settings.shellCommandPrefix ? `${settings.shellCommandPrefix}\n${command}` : command;

			const env = { ...process.env };
			for (const name of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) {
				delete env[name]; // inherited when pi was started from another pi's bash
			}
			env.PI_SESSION_ID = toolCtx.sessionManager.getSessionId();
			const sessionFile = toolCtx.sessionManager.getSessionFile();
			if (sessionFile) env.PI_SESSION_FILE = sessionFile;
			env.PYTHONUNBUFFERED = "1";

			outputDir ??= mkdtempSync(join(tmpdir(), "pi-jobs-")); // mode 0700
			const id = jobs.length + 1;
			const outputPath = join(outputDir, `${id}.output`);

			const fd = openSync(outputPath, "w");
			let child: ChildProcess;
			try {
				child = spawn(shell, [...args, script], {
					cwd: toolCtx.cwd,
					env,
					detached: true,
					stdio: ["ignore", fd, fd],
				});
			} finally {
				closeSync(fd);
			}
			child.once("error", () => {}); // a failed spawn emits "error" later; with no listener, pi crashes
			if (!child.pid) throw new Error(`Could not start ${shell} in ${toolCtx.cwd}`);

			const job: Job = {
				id,
				description,
				command,
				pgid: child.pid,
				outputPath,
				status: "running",
				startedAt: Date.now(),
				readPosition: 0,
			};
			jobs.push(job);
			child.once("exit", (code, signal) => {
				job.exitCode = code;
				void stop(job, `exited ${code ?? signal}`); // stops what the command left in its group, then finishes
			});
			if (timeout !== undefined) job.timeoutTimer = setTimeout(() => void stop(job, "timed out"), timeout * 1000);
			job.sizeTimer = setInterval(() => {
				let size = 0;
				try {
					size = statSync(outputPath, { throwIfNoEntry: false })?.size ?? 0; // the user may have deleted it
				} catch {} // such as EACCES: a throw in a timer would crash pi
				if (size >= OUTPUT_LIMIT) void stop(job, "output limit");
			}, 250);
			updateStatus();

			return result(
				`Started job ${id} (pid ${child.pid}). Output file: ${outputPath}\n` +
					"You will get a message when the job ends. Do not sleep or poll job_output to wait for it: " +
					"go on with other work, or end your turn if there is nothing else to do. A server never " +
					"ends: to see that it is ready, check job_output or send it a request.",
			);
		},
	});

	pi.registerTool({
		name: "job_stop",
		label: "job_stop",
		description:
			"Stop a background job and wait until its processes are gone: SIGTERM to its process " +
			"group, then SIGKILL after 5 s. Returns the job's final status.",
		parameters: Type.Object({
			id: Type.Number({ description: "Job id from job_start or job_list" }),
		}),
		// Ignores the abort signal: after Esc the stop goes on, and pi waits for it.
		async execute(_toolCallId, { id }) {
			const job = jobById(id);
			const gaveUp = await stop(job, "stopped"); // or joins the stop in progress; at once for an ended job
			const time = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
			const text = `Job ${job.id} (${job.status}, ${time}): ${job.description}\nOutput file: ${job.outputPath}`;
			return result(gaveUp ? `${text}\n${GAVE_UP}` : text);
		},
	});

	pi.registerTool({
		name: "job_list",
		label: "job_list",
		description:
			"List this session's background jobs, running and ended, with status, run time, unread " +
			"output and output file.",
		parameters: Type.Object({}),
		async execute() {
			if (!jobs.length) return result("No background jobs.");
			const blocks = jobs.map((job) => {
				const time = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
				let unread: string;
				try {
					const stats = statSync(job.outputPath, { throwIfNoEntry: false }); // the user may have deleted it
					unread = stats ? `${formatSize(Math.max(0, stats.size - job.readPosition))} unread` : "deleted";
				} catch (error) {
					unread = `unreadable: ${(error as NodeJS.ErrnoException).code}`; // such as EACCES; list the rest
				}
				return (
					`Job ${job.id} (${job.status}, ${time}): ${job.description}\n` +
					`Command: ${job.command}\n` +
					`Output file: ${job.outputPath} (${unread})`
				);
			});
			return result(blocks.join("\n\n"));
		},
	});

	pi.registerTool({
		name: "job_output",
		label: "job_output",
		description:
			"Return a background job's status and its output since the last job_output call for it: " +
			`at most the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB, with skipped lines ` +
			"left in the output file. Works for running and ended jobs.",
		parameters: Type.Object({
			id: Type.Number({ description: "Job id from job_start or job_list" }),
		}),
		async execute(_toolCallId, { id }) {
			const job = jobById(id);
			const output = readOutput(job.outputPath, job.readPosition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES);
			const newBytes = output.size - job.readPosition;
			job.readPosition = output.size; // all new output counts as read, skipped output too
			const time = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
			const news = newBytes > 0 ? `${formatSize(newBytes)} new output` : "no new output";
			let text = `Job ${job.id} (${job.status}, ${time}): ${news}`;
			if (output.content) text += `\n${output.content}`;
			if (output.skipped || output.truncated) {
				text += `\n\n[Showing the last ${output.outputLines} lines. Output file: ${job.outputPath}]`;
			}
			return result(text);
		},
	});
}
