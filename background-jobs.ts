// Runs shell commands as background jobs, so that the agent can go on working while they run.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatSize,
	getShellConfig,
	isToolCallEventType,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

type Job = {
	id: number;
	label: string;
	command: string;
	pgid: number; // child.pid from the spawn: the shell leads its own process group
	outputPath: string;
	status: string; // "running" until the first event that ends the job, such as "exited 1"
	startedAt: number;
	endedAt?: number;
	exitCode?: number | null; // the shell's exit code; null when a signal ended it
	timeoutTimer?: NodeJS.Timeout; // stops the job at its timeout
	sizeTimer?: NodeJS.Timeout; // checks the output file's size every 250 ms
	stopping?: Promise<void>; // the job's one stop, shared by every request
	killAt?: number; // when the stop sends SIGKILL; unset while it only waits for the group to go
	signalled: boolean; // job_stop sent the job a signal: when its shell exits, the extension sends nothing more
	gone?: boolean; // the group was seen gone, or counted as gone when a stop gave up: never signal it again
	gaveUp?: boolean; // the stop gave up: the group was still there 2 s after SIGKILL
	waiters: number; // job_stop calls waiting for the job to end: while one waits, the end sends no message
};

// The `details` of the end message. pi stores it in the session, so a later version must still read it.
type EndDetails = {
	id: number;
	label: string;
	command: string;
	status: string;
	exitCode: number | null;
	durationMs: number;
	outputPath: string;
	signalled?: boolean; // job_stop sent the job a signal; missing in sessions from before it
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

// Reads a job's output file: its size, its number of lines, and its last whole lines that fit in `maxBytes`, at most
// `maxLines` of them, cleaned. A last line without a newline counts too; a last line longer than `maxBytes` leaves
// no lines to show. `cut` tells whether earlier lines were left out. Throws when the file cannot be read.
const readOutput = (path: string, maxBytes: number, maxLines: number) => {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size; // a running job's file grows: everything below stops at this size
		const start = Math.max(0, size - maxBytes);
		// Reading one byte more shows whether the first line is cut: if so, it is dropped.
		const extra = start > 0 ? 1 : 0;
		const tail = Buffer.alloc(size - start + extra);
		let data = tail.subarray(0, readSync(fd, tail, 0, tail.length, start - extra));
		let lines = size > 0 && data[data.length - 1] !== 10 ? 1 : 0;
		// A plain loop: indexOf is many times slower on short lines, such as the 128M lines of `yes` at the limit.
		const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
		for (let position = 0, n = 1; position < size && n > 0; position += n) {
			n = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
			for (let i = 0; i < n; i++) if (buffer[i] === 10) lines++;
		}
		if (extra) {
			// Drop the cut first line, and with it the extra byte; nothing is left when it is the only line.
			const newline = data.indexOf(10);
			data = data.subarray(newline >= 0 ? newline + 1 : data.length);
		}
		const text = clean(data.toString()).replace(/\n$/, ""); // so a cut and an uncut result end alike
		const all = data.length ? text.split("\n") : [];
		const shown = all.slice(-maxLines);
		return { size, lines, shown, cut: start > 0 || shown.length < all.length };
	} finally {
		closeSync(fd);
	}
};

// A job's status as the tools show it: `stopping (exited SIGTERM)` while some of its processes are still running
// after the event that ended it.
const formatStatus = (job: Job) => (job.endedAt || job.status === "running" ? job.status : `stopping (${job.status})`);

const GAVE_UP =
	"Some of the job's processes may still be running: its process group was still there 2 s after SIGKILL.";

// Shows a job one field per line, then the end of its output as readOutput reads it. Never throws: the end message
// is sent from the child's exit callback, where a throw would crash pi.
const formatJob = (job: Job, maxBytes: number, maxLines: number) => {
	const fields =
		(job.gaveUp ? `${GAVE_UP}\n` : "") +
		`ID: ${job.id}\nLabel: ${job.label}\nCommand: ${job.command}\nStatus: ${formatStatus(job)}\n` +
		`Duration: ${formatDuration((job.endedAt ?? Date.now()) - job.startedAt)}\nOutput file: ${job.outputPath}`;
	let output;
	try {
		output = readOutput(job.outputPath, maxBytes, maxLines);
	} catch (error) {
		return `${fields}\nCannot read the output file: ${error instanceof Error ? error.message : error}`;
	}
	const { size, lines, shown, cut } = output;
	const text = `${fields} (${lines} ${lines === 1 ? "line" : "lines"}, ${formatSize(size)})`;
	if (!shown.length) return text; // no output, or a last line too long to show
	const heading = !cut
		? "Output:"
		: shown.length === 1
			? "Output (last line):"
			: `Output (last ${shown.length} lines):`;
	return `${text}\n${heading}\n${shown.join("\n")}`;
};

const OUTPUT_LIMIT = 256 * 1024 * 1024; // as pi's exec; /tmp is often held in RAM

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
			? `jobs: ${running.length} running: ${running.map((job) => job.label).join(", ")}`
			: undefined;
		ctx?.ui.setStatus("background-jobs", text);
	};

	const jobById = (id: number) => {
		const job = jobs.find((job) => job.id === id);
		if (!job) throw new Error(`No background job with id ${id}. job_list lists this session's jobs.`);
		return job;
	};

	// Runs once per job, when its stop is over: then tells the agent, unless the session is ending or a job_stop
	// waiting for the job shows its end.
	const finish = (job: Job) => {
		if (job.endedAt) return;
		job.endedAt = Date.now();
		clearTimeout(job.timeoutTimer);
		clearInterval(job.sizeTimer);
		if (closing) return;
		updateStatus();
		if (job.waiters) return;
		const { id, label, command, status, outputPath } = job;
		const durationMs = job.endedAt - job.startedAt;
		pi.sendMessage<EndDetails>(
			{
				customType: "background-job",
				content: `Background job ${id} ended.\n${formatJob(job, 4096, 20)}`,
				display: true,
				details: {
					id,
					label,
					command,
					status,
					exitCode: job.exitCode ?? null,
					durationMs,
					outputPath,
					signalled: job.signalled,
				},
			},
			{ deliverAs: "steer", triggerTurn: true },
		);
	};

	// Sets the job's status if it is still running, then stops its process group: SIGTERM, then SIGKILL after 5 s,
	// sent again at each check for 2 s more, as macOS signals a group's members one by one. With `waitOnly`, it sends
	// nothing and waits until the group is gone. A later request joins the stop in progress; one without `waitOnly`
	// starts the SIGTERM if no request has. Runs the finish step at the end.
	const stop = (job: Job, status?: string, waitOnly = false) => {
		if (status && job.status === "running") job.status = status; // the first event sets the status
		if (!waitOnly && job.killAt === undefined) {
			job.killAt = Date.now() + 5000;
			kill(job, "SIGTERM");
		}
		return (job.stopping ??= (async () => {
			const isKillTime = (afterMs: number) => job.killAt !== undefined && Date.now() >= job.killAt + afterMs;
			let alive = kill(job, 0);
			while (alive && !isKillTime(2000)) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				alive = kill(job, isKillTime(0) ? "SIGKILL" : 0);
			}
			if (alive) job.gone = job.gaveUp = true; // gave up: nothing signals the group again
			finish(job);
		})());
	};

	// pi exits without awaiting session_shutdown, as on a second SIGTERM or a crash. An exit handler must be
	// synchronous, hence SIGKILL at once.
	const killAll = () => {
		for (const job of jobs) kill(job, "SIGKILL");
	};

	pi.registerMessageRenderer<EndDetails>("background-job", (message, { expanded, outputPad, keyText }, theme) => {
		if (!message.details) return undefined; // pi falls back to its default box
		const { id, label, status, durationMs, signalled } = message.details;
		// A job that ends of the signal job_stop sent it is no error.
		const color =
			status === "exited 0" ? "success" : status.startsWith("exited ") && !signalled ? "error" : "warning";
		const line = theme.fg(color, `Job ${id} (${label}) ${status} after ${formatDuration(durationMs)}`);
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
			"ends. Do not sleep or poll job_view to wait for it: go on with other work, or " +
			"end your turn if there is nothing else to do. A server never ends: to see that it is " +
			"ready, check job_view or send it a request. Running jobs are stopped when the session ends.",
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
			label: Type.String({ description: "Short label for the job" }),
			timeout: Type.Optional(
				Type.Number({
					description: "Seconds until the job is stopped (optional, no default). Leave it out for servers",
				}),
			),
		}),
		async execute(_toolCallId, { command, label, timeout }, _signal, _onUpdate, toolCtx) {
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
				label,
				command,
				pgid: child.pid,
				outputPath,
				status: "running",
				startedAt: Date.now(),
				signalled: false,
				waiters: 0,
			};
			jobs.push(job);
			child.once("exit", (code, signal) => {
				job.exitCode = code;
				// Stops what the command left in its group, then finishes. After job_stop's signal, only waits: the
				// agent decides whether to send another.
				void stop(job, `exited ${code ?? signal}`, job.signalled);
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

			return result(`Started job ${id} (pid ${child.pid}). Output file: ${outputPath}`);
		},
	});

	pi.registerTool({
		name: "job_stop",
		label: "job_stop",
		description:
			"Send a signal to a background job's process group, wait up to 2.5 s for the job to end, and " +
			"return the job as job_view shows it. SIGTERM, the default, asks the job to shut down; SIGINT " +
			"is like Ctrl+C, after which tools such as test runners report where they were. No other signal " +
			"follows on its own. A job still running or stopping when this returns is either shutting down " +
			"or ignoring the signal: you get a message when it ends, but a job that ignores the signal ends " +
			"only at SIGKILL. Send SIGKILL only to a job that did not end after SIGTERM or SIGINT. Do not " +
			"poll job_view to wait for a job.",
		parameters: Type.Object({
			id: Type.Number({ description: "Job id from job_start or job_list" }),
			// The schema of pi-ai's StringEnum, which providers that reject anyOf accept; TypeBox types it as unknown.
			signal: Type.Optional(
				Type.Unsafe<"SIGTERM" | "SIGINT" | "SIGKILL">({
					type: "string",
					enum: ["SIGTERM", "SIGINT", "SIGKILL"],
					description: "Signal to send (default SIGTERM)",
				}),
			),
		}),
		// Ignores the abort signal: after Esc, pi still waits for the result, at most 2.5 s.
		async execute(_toolCallId, { id, signal = "SIGTERM" }) {
			const job = jobById(id);
			if (!job.endedAt) {
				kill(job, signal);
				job.signalled = true;
				job.waiters++;
				for (let ms = 0; !job.endedAt && ms < 2500; ms += 500) {
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
				job.waiters--; // no await follows: an end from here on sends its message
			}
			return result(formatJob(job, 512, Infinity));
		},
	});

	pi.registerTool({
		name: "job_list",
		label: "job_list",
		description:
			"List this session's background jobs, running and ended, with status, run time, output " +
			"file and its size.",
		parameters: Type.Object({}),
		async execute() {
			if (!jobs.length) return result("No background jobs.");
			const blocks = jobs.map((job) => {
				const time = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
				let size: string;
				try {
					const stats = statSync(job.outputPath, { throwIfNoEntry: false }); // the user may have deleted it
					size = stats ? formatSize(stats.size) : "deleted";
				} catch (error) {
					size = `unreadable: ${(error as NodeJS.ErrnoException).code}`; // such as EACCES; list the rest
				}
				return (
					`Job ${job.id} (${formatStatus(job)}, ${time}): ${job.label}\n` +
					`Command: ${job.command}\n` +
					`Output file: ${job.outputPath} (${size})`
				);
			});
			return result(blocks.join("\n\n"));
		},
	});

	pi.registerTool({
		name: "job_view",
		label: "job_view",
		description:
			"Show a background job's status, its output file with the file's line count and size, and the " +
			"last whole lines of its output that fit in 512 bytes. For more, read the output file with read, " +
			"whose offset can start near the end, or search it with grep. Works for running and ended jobs. " +
			"You get a message when a job ends: do not call this to wait for it.",
		parameters: Type.Object({
			id: Type.Number({ description: "Job id from job_start or job_list" }),
		}),
		async execute(_toolCallId, { id }) {
			return result(formatJob(jobById(id), 512, Infinity));
		},
	});
}
