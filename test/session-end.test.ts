import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { startPi } from "./helper.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pathOf = (text: string) => text.match(/Output file: (.+)/)![1];
// The pid in job_start's result, which is also the job's process group id.
const pidOf = (text: string) => {
	const pid = Number(text.match(/^Started job \d+ \(pid (\d+)\)/)?.[1]);
	assert.ok(pid > 1, text);
	return pid;
};
// Signal 0 tells whether a job's process group is still there, without signalling it.
const assertGone = (pid: number) => assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
// Polls until `check` holds, so that nothing depends on timing.
const until = async (check: () => boolean) => {
	for (const deadline = Date.now() + 10_000; !check(); await sleep(20)) {
		if (Date.now() > deadline) throw new Error("the condition did not hold after 10 s");
	}
};
const TRAP = "trap '' TERM; echo ready; sleep 600"; // ignores SIGTERM; prints "ready" once the trap is set

test("session end stops every job: a new session, then quitting", { timeout: 60_000 }, async (t) => {
	const pi = await startPi(t);
	const start = async (label: string, command = TRAP) => {
		const { text, isError } = await pi.tool("job_start", { command, label });
		assert.equal(isError, false, text);
		const path = pathOf(text);
		await until(() => readFileSync(path, "utf8") === "ready\n");
		return pidOf(text);
	};

	// A new session waits for the stop, which takes SIGKILL.
	const first = await start("Ignore SIGTERM");
	let from = Date.now();
	assert.equal((await pi.send({ type: "new_session" })).success, true);
	let ms = Date.now() - from;
	// The response also waits for the new session to load its extensions.
	assert.ok(ms >= 5000 && ms < 9000, `${ms} ms`);
	assertGone(first);
	assert.deepEqual(await pi.tool("job_list", {}), { text: "No background jobs.", isError: false });

	// Quitting waits for it too, also for a job that job_stop left stopping: its shell has exited, and the process
	// the shell ran ignores SIGTERM.
	const second = await start("Ignore SIGTERM behind a shell", `bash -c "${TRAP}"; echo never`);
	const stopped = await pi.tool("job_stop", { id: 1 });
	assert.match(stopped.text, /^Status: stopping \(exited SIGTERM\)$/m);
	from = Date.now();
	assert.equal(await pi.quit(), 0);
	ms = Date.now() - from;
	assert.ok(ms >= 5000 && ms < 7000, `${ms} ms`);
	assertGone(second);

	assert.deepEqual(pi.events.filter((e) => e.type === "message_end" && e.message.role === "custom"), []);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});
