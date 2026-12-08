// Starts pi in RPC mode with the extension and the fake model of fake-model.ts, in a temporary folder of its
// own, and collects the JSON records pi writes to stdout.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";

export type Event = Record<string, any>;

const root = join(import.meta.dirname, "..");

// Resolves once pi answers. `settings` goes to settings.json in the run's agent directory. When the test
// ends, pi is killed if it still runs, and the run's folder is deleted. `env` adds variables pi inherits, and
// `args` arguments pi gets.
export async function startPi(
	t: TestContext,
	options: { settings?: object; env?: Record<string, string>; args?: string[] } = {},
) {
	// HOME is home/, the agent directory agent/, sessions go to sessions/, TMPDIR is tmp/ and pi runs in
	// work/. realpath, so that the paths match what pi sees (on macOS, /var is a link).
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-jobs-test-")));
	for (const name of ["home", "agent", "sessions", "tmp", "work"]) mkdirSync(join(dir, name));
	if (options.settings) writeFileSync(join(dir, "agent", "settings.json"), JSON.stringify(options.settings));
	const args = ["--mode", "rpc", "--provider", "faux", "--model", "faux-1", "--no-session", ...(options.args ?? [])];
	const child = spawn(process.env.PI_BIN || "pi", [...args, "-e", join(root, "test", "fake-model.ts"), "-e", root], {
		cwd: join(dir, "work"),
		env: {
			...process.env,
			...options.env,
			// `npm test` puts node_modules/.bin first, which holds pi's npm build; run the pi the user runs.
			PATH: process.env.PATH?.split(delimiter).filter((p) => !p.endsWith("/node_modules/.bin")).join(delimiter),
			HOME: join(dir, "home"),
			PI_CODING_AGENT_DIR: join(dir, "agent"),
			PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"),
			TMPDIR: join(dir, "tmp"),
			PI_OFFLINE: "1",
		},
	});
	const events: Event[] = [];
	let stderr = "";
	let buffer = "";
	let exitCode: number | null | undefined; // undefined while pi runs
	child.on("error", (error) => (stderr += `${error.message}\n`)); // such as a wrong PI_BIN
	child.stdin.on("error", () => {}); // pi has exited; waitFor says so
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		buffer += chunk; // split on \n only: readline would also split at a U+2028 inside a string
		for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) events.push(JSON.parse(buffer.slice(0, i)));
	});
	const closed = new Promise<void>((resolve) => child.on("close", (code) => { exitCode = code; resolve(); }));
	// Kills pi if it still runs and deletes the run's folder: when the test ends, or when the test process exits,
	// as bun test skips t.after for a test that times out.
	const cleanUp = () => {
		if (exitCode === undefined) child.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	};
	process.once("exit", cleanUp);
	t.after(async () => {
		if (exitCode === undefined) child.kill("SIGKILL");
		await closed;
		process.off("exit", cleanUp);
		cleanUp();
	});

	// Resolves with the first matching event at index `from` or later; rejects once pi has exited, or after 15 s.
	const waitFor = async (match: (event: Event) => boolean, from = 0) => {
		for (const deadline = Date.now() + 15_000; ; await new Promise((r) => setTimeout(r, 20))) {
			const event = events.slice(from).find(match);
			if (event) return event;
			if (exitCode !== undefined) throw new Error(`pi exited (${exitCode}) before the event; stderr:\n${stderr}`);
			if (Date.now() > deadline) throw new Error(`no matching event after 15 s; stderr:\n${stderr}`);
		}
	};
	let ids = 0;
	// Sends an RPC command and resolves with its response.
	const send = (command: object) => {
		const id = `test-${++ids}`;
		const from = events.length;
		child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		return waitFor((e) => e.type === "response" && e.id === id, from);
	};
	// Sends a prompt to the idle agent and resolves with the events until the agent has settled.
	const prompt = async (message: string) => {
		const from = events.length;
		const response = await send({ type: "prompt", message });
		if (!response.success) throw new Error(`prompt failed: ${response.error}`);
		await waitFor((e) => e.type === "agent_settled", from);
		return events.slice(from);
	};
	// Makes the fake model call a tool and resolves with the result's text and isError.
	const tool = async (name: string, args: object) => {
		const end = (await prompt(JSON.stringify({ tool: name, args }))).find((e) => e.type === "tool_execution_end");
		if (!end) throw new Error(`no ${name} result; stderr:\n${stderr}`);
		return { text: end.result.content.map((block: Event) => block.text ?? "").join(""), isError: end.isError as boolean };
	};
	// Closes stdin, as a quitting client does, and resolves with pi's exit code once it has exited; rejects if
	// pi still runs after 15 s.
	const quit = async () => {
		child.stdin.end();
		for (const deadline = Date.now() + 15_000; exitCode === undefined; await new Promise((r) => setTimeout(r, 20))) {
			if (Date.now() > deadline) throw new Error(`pi still running 15 s after stdin closed; stderr:\n${stderr}`);
		}
		return exitCode;
	};
	// Resolves with job `id`'s end message once the agent has settled after it. The message starts a run of its own
	// or joins the one in progress, and a prompt sent before that run ends would fail.
	const ended = async (id: number) => {
		const end = await waitFor(
			(e) => e.type === "message_end" && e.message.customType === "background-job" && e.message.details?.id === id,
		);
		await waitFor((e) => e.type === "agent_settled", events.indexOf(end));
		return end.message as Event;
	};

	await send({ type: "get_state" });
	return { dir, events, stderr: () => stderr, send, prompt, tool, waitFor, ended, quit };
}
