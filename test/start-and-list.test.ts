import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { startPi, type Event } from "./helper.ts";

const isJobsStatus = (e: Event) =>
	e.type === "extension_ui_request" && e.method === "setStatus" && e.statusKey === "background-jobs";
// A cleared status arrives without statusText: JSON drops undefined.
const isCleared = (e: Event) => isJobsStatus(e) && e.statusText === undefined;
const GUIDANCE =
	"You will get a message when the job ends. Do not sleep or poll job_output to wait for it: " +
	"go on with other work, or end your turn if there is nothing else to do. A server never " +
	"ends: to see that it is ready, check job_output or send it a request.";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("job_start runs a command as pi's bash does, and job_list lists the jobs", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t, {
		settings: { shellPath: "~/bin/bash", shellCommandPrefix: "PREFIX=from-prefix" },
		env: {
			PI_SESSION_ID: "outer-session",
			PI_SESSION_FILE: "/outer/session.jsonl",
			PI_PROVIDER: "outer-provider",
			PI_MODEL: "outer-model",
			PI_REASONING_LEVEL: "high",
		},
	});
	// pi resolves shellPath only when a command runs, so the shell can be made after pi has started.
	mkdirSync(join(pi.dir, "home", "bin"));
	symlinkSync("/bin/bash", join(pi.dir, "home", "bin", "bash"));
	const sessionId = (await pi.send({ type: "get_state" })).data.sessionId;

	assert.deepEqual(await pi.tool("job_list", {}), { text: "No background jobs.", isError: false });

	const envCommand = [
		'echo "prefix: $PREFIX"',
		'echo "shell: $0"',
		'echo "cwd: $(pwd)"',
		'read -r line; echo "stdin: $?"',
		'echo "pid: $$"',
		'echo "pgid:" $(ps -o pgid= -p $$)',
		'echo "session: $PI_SESSION_ID"',
		'echo "python: $PYTHONUNBUFFERED"',
		'echo "inherited: ${PI_SESSION_FILE-none} ${PI_PROVIDER-none} ${PI_MODEL-none} ${PI_REASONING_LEVEL-none}"',
		'echo "to stdout"; echo "to stderr" >&2; echo "to stdout again"',
	].join("\n");
	const start = (command: string, description: string) => pi.tool("job_start", { command, description });
	const started = await start(envCommand, "Show the job's environment");
	assert.equal(started.isError, false);
	const [, pid, path] = started.text.match(/^Started job 1 \(pid (\d+)\)\. Output file: (.+)\n/) ?? [];
	assert.ok(path, started.text);
	assert.equal(started.text, `Started job 1 (pid ${pid}). Output file: ${path}\n${GUIDANCE}`);
	assert.equal(dirname(dirname(path)), join(pi.dir, "tmp"));
	assert.match(basename(dirname(path)), /^pi-jobs-.{6}$/);
	assert.equal(basename(path), "1.output");
	assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);

	await pi.waitFor(isCleared);
	await pi.ended(1);
	assert.equal(
		readFileSync(path, "utf8"),
		[
			"prefix: from-prefix",
			`shell: ${pi.dir}/home/bin/bash`,
			`cwd: ${pi.dir}/work`,
			"stdin: 1",
			`pid: ${pid}`,
			`pgid: ${pid}`,
			`session: ${sessionId}`,
			"python: 1",
			"inherited: none none none none",
			"to stdout",
			"to stderr",
			"to stdout again",
			"",
		].join("\n"),
	);

	// Two jobs that end after the call has returned, one by an exit code and one by a signal.
	const from = pi.events.length;
	const exitCode = await start("echo before-exit; sleep 2; exit 3", "Exit with code 3");
	const killed = await start("echo before-kill; sleep 3; kill -KILL $$", "Kill its own shell");
	const pathOf = (text: string) => text.match(/Output file: (.+)\n/)![1];
	const paths = [path, pathOf(exitCode.text), pathOf(killed.text)];
	const running = (await pi.tool("job_list", {})).text;
	assert.match(running, /Job 2 \(running, /);
	assert.match(running, /Job 3 \(running, /);

	await pi.waitFor(isCleared, from);
	await pi.ended(2);
	await pi.ended(3);
	const ended = (await pi.tool("job_list", {})).text;
	await sleep(1100);
	assert.equal((await pi.tool("job_list", {})).text, ended, "the run times grow after the jobs have ended");
	const size = (file: string) => {
		const bytes = statSync(file).size;
		assert.ok(bytes < 1024);
		return `${bytes}B`;
	};
	const block = (n: number, status: string, description: string, command: string) =>
		`Job ${n} (${status}, Ns): ${description}\nCommand: ${command}\n` +
		`Output file: ${paths[n - 1]} (${size(paths[n - 1])} unread)`;
	assert.equal(
		ended.replace(/, \d+s\): /g, ", Ns): "),
		[
			block(1, "exited 0", "Show the job's environment", envCommand),
			block(2, "exited 3", "Exit with code 3", "echo before-exit; sleep 2; exit 3"),
			block(3, "exited SIGKILL", "Kill its own shell", "echo before-kill; sleep 3; kill -KILL $$"),
		].join("\n\n"),
	);
	assert.match(ended, /Job 2 \(exited 3, 2s\)/);
	assert.match(ended, /Job 3 \(exited SIGKILL, 3s\)/);

	// A spawn that throws at once: the command is over Linux's limit for one argument.
	const tooLong = await start(`echo ${"x".repeat(2 * 1024 * 1024)}`, "Too long");
	assert.equal(tooLong.isError, true);
	assert.match(tooLong.text, /E2BIG/);
	// A spawn that leaves child.pid unset: the working directory is gone.
	rmSync(join(pi.dir, "work"), { recursive: true });
	const noCwd = await start("echo never", "No working directory");
	assert.deepEqual(noCwd, {
		text: `Could not start ${join(pi.dir, "home", "bin", "bash")} in ${join(pi.dir, "work")}`,
		isError: true,
	});
	assert.equal((await pi.tool("job_list", {})).text, ended, "a failed start added a job");

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
	for (const file of paths) assert.ok(existsSync(file), `${file} was deleted`);
	assert.deepEqual(
		pi.events.filter(isJobsStatus).map((e) => e.statusText),
		[
			"jobs: 1 running: Show the job's environment",
			undefined,
			"jobs: 1 running: Exit with code 3",
			"jobs: 2 running: Exit with code 3, Kill its own shell",
			"jobs: 1 running: Kill its own shell",
			undefined,
		],
	);
});

test("a job stopped by a new session calls nothing on the old session", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	assert.equal((await pi.tool("job_start", { command: "sleep 1", description: "Outlive the session" })).isError, false);
	assert.equal((await pi.send({ type: "new_session" })).success, true);
	const from = pi.events.length;

	// A job that outlived its session would end meanwhile; a call on the old, stale context would end pi.
	await sleep(2000);
	assert.deepEqual(await pi.tool("job_list", {}), { text: "No background jobs.", isError: false });
	assert.deepEqual(pi.events.slice(from).filter(isJobsStatus), []);
	assert.deepEqual(pi.events.filter((e) => e.type === "message_end" && e.message.role === "custom"), []);
	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
});
