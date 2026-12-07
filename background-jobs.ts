// Runs shell commands as background jobs, so that the agent can go on working while they run.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { formatSize, getShellConfig, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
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
};

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

const formatDuration = (ms: number) => {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
	return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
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

	// Runs once per job, when the job is over.
	const finish = (job: Job) => {
		if (job.endedAt) return;
		job.endedAt = Date.now();
		if (!closing) updateStatus();
	};

	pi.on("session_start", (_event, c) => {
		ctx = c;
	});
	pi.on("session_shutdown", () => {
		closing = true;
	});

	pi.registerTool({
		name: "job_start",
		label: "job_start",
		description:
			"Start a shell command as a background job and return at once. It runs like bash, with " +
			"stdin from /dev/null; stdout and stderr go to an output file. You get a message when it " +
			"ends on its own. Running jobs are stopped when the session ends.",
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to run" }),
			description: Type.String({ description: "Short label for the job, 5-10 words" }),
		}),
		async execute(_toolCallId, { command, description }, _signal, _onUpdate, toolCtx) {
			if (closing) throw new Error("The session is ending: no new job can start.");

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
			};
			jobs.push(job);
			child.once("exit", (code, signal) => {
				if (job.status === "running") job.status = `exited ${code ?? signal}`;
				finish(job);
			});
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
				const stats = statSync(job.outputPath, { throwIfNoEntry: false }); // the user may have deleted it
				const unread = stats ? `${formatSize(stats.size)} unread` : "deleted";
				return (
					`Job ${job.id} (${job.status}, ${time}): ${job.description}\n` +
					`Command: ${job.command}\n` +
					`Output file: ${job.outputPath} (${unread})`
				);
			});
			return result(blocks.join("\n\n"));
		},
	});
}
