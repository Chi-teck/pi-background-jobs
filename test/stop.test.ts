import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startPi } from "./helper.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pathOf = (text: string) => text.match(/Output file: (.+)/)![1]; // job_start's and job_stop's results
const noTimes = (text: string) => text.replace(/, \d+s\)/g, ", Ns)");
// The pid in job_start's result, which is also the job's process group id.
const pidOf = (text: string) => {
	const pid = Number(text.match(/^Started job \d+ \(pid (\d+)\)/)?.[1]);
	assert.ok(pid > 1, text);
	return pid;
};
// Signal 0 tells whether a job's process group is still there, without signalling it.
const assertGone = (pid: number) => assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
// Polls until `check` holds, so that nothing depends on timing.
const until = async (check: () => boolean | Promise<boolean>) => {
	for (const deadline = Date.now() + 10_000; !(await check()); await sleep(20)) {
		if (Date.now() > deadline) throw new Error("the condition did not hold after 10 s");
	}
};
const TRAP = "trap '' TERM; echo ready; sleep 600"; // ignores SIGTERM; prints "ready" once the trap is set

test("job_stop and timeout stop a job's process group and wait until it is gone", { timeout: 60_000 }, async (t) => {
	const pi = await startPi(t);
	const start = async (command: string, label: string, timeout?: number) => {
		const { text, isError } = await pi.tool("job_start", { command, label, ...(timeout && { timeout }) });
		assert.equal(isError, false, text);
		return { pid: pidOf(text), path: pathOf(text) };
	};
	const stop = async (id: number) => {
		const from = Date.now();
		const { text, isError } = await pi.tool("job_stop", { id });
		assert.equal(isError, false, text);
		return { text: noTimes(text), ms: Date.now() - from };
	};

	assert.deepEqual(await pi.tool("job_stop", { id: 99 }), {
		text: "No background job with id 99. job_list lists this session's jobs.",
		isError: true,
	});

	// A bad timeout is an error, and nothing starts.
	for (const timeout of [0, -1]) {
		assert.deepEqual(await pi.tool("job_start", { command: "echo never", label: "Bad timeout", timeout }), {
			text: "Invalid timeout: must be a finite number of seconds",
			isError: true,
		});
	}
	assert.deepEqual(await pi.tool("job_start", { command: "echo never", label: "Bad timeout", timeout: 2147484 }), {
		text: "Invalid timeout: maximum is 2147483.647 seconds",
		isError: true,
	});
	assert.deepEqual(await pi.tool("job_list", {}), { text: "No background jobs.", isError: false });
	assert.deepEqual(readdirSync(join(pi.dir, "tmp")).filter((name) => name.startsWith("pi-jobs-")), []);

	// A job that ends at SIGTERM: job_stop returns at once, with no output.
	const sleeper = await start("echo some output; sleep 600", "Sleep");
	const stopped = await stop(1);
	assert.ok(stopped.ms < 2000, `${stopped.ms} ms`);
	assert.equal(stopped.text, `Job 1 (stopped, Ns): Sleep\nOutput file: ${sleeper.path}`);
	assertGone(sleeper.pid);

	// A job that ignores SIGTERM: SIGKILL comes after 5 s.
	const trapper = await start(TRAP, "Ignore SIGTERM");
	await until(() => readFileSync(trapper.path, "utf8") === "ready\n");
	const killed = await stop(2);
	assert.ok(killed.ms >= 5000 && killed.ms < 7000, `${killed.ms} ms`);
	assert.equal(killed.text, `Job 2 (stopped, Ns): Ignore SIGTERM\nOutput file: ${trapper.path}`);
	assertGone(trapper.pid);

	const list = (await pi.tool("job_list", {})).text;
	assert.match(list, /^Job 1 \(stopped, \d+s\): Sleep$/m);
	assert.match(list, /^Job 2 \(stopped, \d+s\): Ignore SIGTERM$/m);

	// A job that has ended: its status, at once.
	const exiter = await start("exit 3", "Exit with code 3");
	await pi.ended(3);
	const exited = await stop(3);
	assert.ok(exited.ms < 2000, `${exited.ms} ms`);
	assert.equal(exited.text, `Job 3 (exited 3, Ns): Exit with code 3\nOutput file: ${exiter.path}`);
	assertGone(exiter.pid);

	// A timeout: the job ends with `timed out` and the agent is told.
	const timed = await start("sleep 600", "Time out", 1);
	const { details, content } = await pi.ended(4);
	assert.equal(details.status, "timed out");
	assert.equal(details.exitCode, null); // the shell died of SIGTERM
	assert.ok(details.durationMs >= 1000 && details.durationMs < 3000, `${details.durationMs} ms`);
	const fields = "Background job 4 ended.\nID: 4\nLabel: Time out\nCommand: sleep 600\nStatus: timed out\n";
	assert.ok(content.startsWith(fields), content);
	assertGone(timed.pid);

	// job_stop while the timeout's stop waits for SIGKILL joins it and returns `timed out`; the message still comes.
	const stubborn = await start(TRAP, "Ignore SIGTERM, then time out", 1);
	await until(() => readFileSync(stubborn.path, "utf8") === "ready\n");
	await until(async () => (await pi.tool("job_list", {})).text.includes("Job 5 (timed out, "));
	const joined = await stop(5);
	assert.ok(joined.ms > 3000 && joined.ms < 7000, `${joined.ms} ms`);
	assert.equal(joined.text, `Job 5 (timed out, Ns): Ignore SIGTERM, then time out\nOutput file: ${stubborn.path}`);
	assert.equal((await pi.ended(5)).details.status, "timed out");
	assertGone(stubborn.pid);

	// A job that ends before its timeout stays `exited 0`, and so does one that leaves a process behind.
	const early = await start("sleep 1", "Exit before the timeout", 2);
	assert.equal((await pi.ended(6)).details.status, "exited 0");
	const leaver = await start("echo started; sleep 600 &", "Leave a process behind", 2);
	assert.equal((await pi.ended(7)).details.status, "exited 0");
	await sleep(2100); // past both timeouts
	const after = (await pi.tool("job_list", {})).text;
	assert.match(after, /^Job 6 \(exited 0, \d+s\): /m);
	assert.match(after, /^Job 7 \(exited 0, \d+s\): /m);
	assertGone(early.pid);
	assertGone(leaver.pid);

	// One end message for each job but the stopped ones.
	const messages = pi.events.filter((e) => e.type === "message_end" && e.message.customType === "background-job");
	assert.deepEqual(messages.map((e) => e.message.details.id).sort(), [3, 4, 5, 6, 7]);

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});

test("a job stops at the 256 MiB output limit", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	// 8 MiB at a time, about 140 MB/s: the limit is reached after about 2 s, and by little.
	const command = "while :; do yes | head -c 8388608; sleep 0.05; done";
	const started = await pi.tool("job_start", { command, label: "Print without end" });
	assert.equal(started.isError, false, started.text);

	const message = await pi.ended(1);
	assert.equal(message.details.status, "output limit");
	assert.equal(message.details.exitCode, null);
	const fields = `Background job 1 ended.\nID: 1\nLabel: Print without end\nCommand: ${command}\nStatus: output limit\n`;
	assert.ok(message.content.startsWith(fields), message.content);
	const size = statSync(pathOf(started.text)).size;
	assert.ok(size >= 256 * 1024 * 1024 && size < 320 * 1024 * 1024, `${size} bytes`);
	assertGone(pidOf(started.text));

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});
