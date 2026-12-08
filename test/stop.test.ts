import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startPi } from "./helper.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pathOf = (text: string) => text.match(/Output file: (.+)/)![1]; // job_start's result
const noTimes = (text: string) => text.replace(/^Duration: \d+s$/m, "Duration: Ns");
// job_view's text for a job, with its duration as Ns: the fields, then its whole output, which each line ends.
const viewText = (id: number, label: string, command: string, status: string, path: string, output: string[]) => {
	const size = output.reduce((bytes, line) => bytes + line.length + 1, 0);
	const lines = `${output.length} ${output.length === 1 ? "line" : "lines"}`;
	const fields = [`ID: ${id}`, `Label: ${label}`, `Command: ${command}`, `Status: ${status}`, "Duration: Ns"];
	const file = `Output file: ${path} (${lines}, ${size}B)`;
	return [...fields, file, ...(output.length ? ["Output:", ...output] : [])].join("\n");
};
// The pid in job_start's result, which is also the job's process group id.
const pidOf = (text: string) => {
	const pid = Number(text.match(/^Started job \d+ \(pid (\d+)\)/)?.[1]);
	assert.ok(pid > 1, text);
	return pid;
};
// Signal 0 tells whether a job's process group is still there, without signalling it.
const assertGone = (pid: number) => assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
const assertThere = (pid: number) => assert.doesNotThrow(() => process.kill(-pid, 0));
// Polls until `check` holds, so that nothing depends on timing.
const until = async (check: () => boolean | Promise<boolean>) => {
	for (const deadline = Date.now() + 10_000; !(await check()); await sleep(20)) {
		if (Date.now() > deadline) throw new Error("the condition did not hold after 10 s");
	}
};
const TRAP = "trap '' TERM; echo ready; sleep 600"; // ignores SIGTERM; prints "ready" once the trap is set

test("job_stop sends the signal chosen, waits up to 2.5 s and shows the job; timeout stops a job", { timeout: 60_000 }, async (t) => {
	const pi = await startPi(t);
	const start = async (command: string, label: string, timeout?: number) => {
		const { text, isError } = await pi.tool("job_start", { command, label, ...(timeout && { timeout }) });
		assert.equal(isError, false, text);
		return { pid: pidOf(text), path: pathOf(text) };
	};
	const startReady = async (command: string, label: string, timeout?: number) => {
		const job = await start(command, label, timeout);
		await until(() => readFileSync(job.path, "utf8") === "ready\n");
		return job;
	};
	const stop = async (id: number, signal?: string) => {
		const from = Date.now();
		const { text, isError } = await pi.tool("job_stop", { id, ...(signal && { signal }) });
		assert.equal(isError, false, text);
		return { text: noTimes(text), ms: Date.now() - from };
	};
	const view = async (id: number) => noTimes((await pi.tool("job_view", { id })).text);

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

	// A signal other than the three is an error, and nothing is sent.
	const sleeperCommand = "echo some output; sleep 600";
	const sleeper = await start(sleeperCommand, "Sleep");
	const hangUp = await pi.tool("job_stop", { id: 1, signal: "SIGHUP" });
	assert.equal(hangUp.isError, true);
	// pi checks the arguments against the schema.
	assert.ok(hangUp.text.includes('- signal: expected one of ["SIGTERM","SIGINT","SIGKILL"]'), hangUp.text);
	assert.match(await view(1), /^Status: running$/m);

	// A job that ends at SIGTERM, the default: job_stop returns at once and shows it as job_view does.
	const stopped = await stop(1);
	assert.ok(stopped.ms < 1500, `${stopped.ms} ms`);
	const sleeperView = viewText(1, "Sleep", sleeperCommand, "exited SIGTERM", sleeper.path, ["some output"]);
	assert.equal(stopped.text, sleeperView);
	assert.equal(await view(1), sleeperView);
	assertGone(sleeper.pid);

	// SIGINT: the job's handler reports where it was.
	const interruptCommand = "trap 'echo interrupted; exit 130' INT; echo ready; sleep 600";
	const interrupted = await startReady(interruptCommand, "Interrupt");
	const interruptStop = await stop(2, "SIGINT");
	assert.ok(interruptStop.ms < 1500, `${interruptStop.ms} ms`);
	const interruptOutput = ["ready", "interrupted"];
	const interruptView = viewText(2, "Interrupt", interruptCommand, "exited 130", interrupted.path, interruptOutput);
	assert.equal(interruptStop.text, interruptView);
	assertGone(interrupted.pid);

	// A job that takes longer than 2.5 s to shut down, one that ignores SIGTERM, and one whose shell dies at once
	// while the process it runs takes longer than 5 s to shut down: job_stop returns after 2.5 s with the job still
	// running or stopping, and nothing more is sent.
	// `& wait`: bash prints no `Terminated` notice for a background sleep.
	const slowCommand = "trap 'sleep 4; echo saved; exit 0' TERM; echo ready; sleep 600 & wait";
	const slow = await startReady(slowCommand, "Shut down slowly");
	const trapper = await startReady(TRAP, "Ignore SIGTERM");
	const wrappedCommand =
		`bash -c 'trap "sleep 6; echo saved; exit 0" TERM; echo ready; sleep 600 & wait'; echo never`;
	const wrapped = await startReady(wrappedCommand, "Shut down slowly behind a shell");
	const trapperFrom = Date.now();
	const ignored = await stop(4);
	assert.ok(ignored.ms >= 2500 && ignored.ms < 3500, `${ignored.ms} ms`);
	assert.equal(ignored.text, viewText(4, "Ignore SIGTERM", TRAP, "running", trapper.path, ["ready"]));
	const wrappedStop = await stop(5);
	assert.ok(wrappedStop.ms >= 2500 && wrappedStop.ms < 3500, `${wrappedStop.ms} ms`);
	const wrappedLabel = "Shut down slowly behind a shell";
	const stopping = "stopping (exited SIGTERM)"; // the shell has exited, the process it ran has not
	assert.equal(wrappedStop.text, viewText(5, wrappedLabel, wrappedCommand, stopping, wrapped.path, ["ready"]));
	assert.match((await pi.tool("job_list", {})).text, /^Job 5 \(stopping \(exited SIGTERM\), \d+s\): /m);
	const slowStop = await stop(3);
	assert.ok(slowStop.ms >= 2500 && slowStop.ms < 3500, `${slowStop.ms} ms`);
	assert.equal(slowStop.text, viewText(3, "Shut down slowly", slowCommand, "running", slow.path, ["ready"]));
	// The job that was still running gets the end message: a clean shutdown is `exited 0`.
	const slowEnd = await pi.ended(3);
	assert.equal(slowEnd.details.status, "exited 0");
	assert.equal(slowEnd.details.signalled, true);
	const slowView = viewText(3, "Shut down slowly", slowCommand, "exited 0", slow.path, ["ready", "saved"]);
	assert.equal(noTimes(slowEnd.content), `Background job 3 ended.\n${slowView}`);
	assertGone(slow.pid);
	// No SIGKILL comes on its own, also after the 5 s other stops wait; the agent sends it.
	await sleep(Math.max(0, trapperFrom + 5500 - Date.now()));
	assert.match(await view(4), /^Status: running$/m);
	assertThere(trapper.pid);
	const killed = await stop(4, "SIGKILL");
	assert.ok(killed.ms < 1500, `${killed.ms} ms`);
	assert.equal(killed.text, viewText(4, "Ignore SIGTERM", TRAP, "exited SIGKILL", trapper.path, ["ready"]));
	assertGone(trapper.pid);
	// The process behind the shell gets 6 s to save, more than the 5 s after which other stops send SIGKILL.
	const wrappedEnd = await pi.ended(5);
	const wrappedView = viewText(5, wrappedLabel, wrappedCommand, "exited SIGTERM", wrapped.path, ["ready", "saved"]);
	assert.equal(noTimes(wrappedEnd.content), `Background job 5 ended.\n${wrappedView}`);
	assertGone(wrapped.pid);

	// A job that has ended: its data, at once.
	const exiter = await start("exit 3", "Exit with code 3");
	assert.equal((await pi.ended(6)).details.signalled, false);
	const exited = await stop(6, "SIGKILL");
	assert.ok(exited.ms < 1500, `${exited.ms} ms`);
	assert.equal(exited.text, viewText(6, "Exit with code 3", "exit 3", "exited 3", exiter.path, []));
	assertGone(exiter.pid);

	// A timeout: the job ends with `timed out` and the agent is told.
	const timed = await start("sleep 600", "Time out", 1);
	const { details, content } = await pi.ended(7);
	assert.equal(details.status, "timed out");
	assert.equal(details.exitCode, null); // the shell died of SIGTERM
	assert.ok(details.durationMs >= 1000 && details.durationMs < 3000, `${details.durationMs} ms`);
	const fields = "Background job 7 ended.\nID: 7\nLabel: Time out\nCommand: sleep 600\nStatus: timed out\n";
	assert.ok(content.startsWith(fields), content);
	assertGone(timed.pid);

	// job_stop while the timeout's stop waits to send SIGKILL: its own signal goes at once, and it shows the end.
	const stubborn = await startReady(TRAP, "Ignore SIGTERM, then time out", 1);
	await until(async () => (await pi.tool("job_list", {})).text.includes("Job 8 (stopping (timed out), "));
	const joined = await stop(8, "SIGKILL");
	assert.ok(joined.ms < 1500, `${joined.ms} ms`);
	const stubbornView = viewText(8, "Ignore SIGTERM, then time out", TRAP, "timed out", stubborn.path, ["ready"]);
	assert.equal(joined.text, stubbornView);
	assertGone(stubborn.pid);

	// A job that ends before its timeout stays `exited 0`, and so does one that leaves a process behind.
	const early = await start("sleep 1", "Exit before the timeout", 2);
	assert.equal((await pi.ended(9)).details.status, "exited 0");
	const leaver = await start("echo started; sleep 600 &", "Leave a process behind", 2);
	assert.equal((await pi.ended(10)).details.status, "exited 0");
	await sleep(2100); // past both timeouts
	const after = (await pi.tool("job_list", {})).text;
	assert.match(after, /^Job 9 \(exited 0, \d+s\): /m);
	assert.match(after, /^Job 10 \(exited 0, \d+s\): /m);
	assertGone(early.pid);
	assertGone(leaver.pid);

	// The statuses say how the jobs ended.
	for (const [id, status] of [[1, "exited SIGTERM"], [2, "exited 130"], [4, "exited SIGKILL"], [8, "timed out"]]) {
		assert.match(after, new RegExp(`^Job ${id} \\(${status}, \\d+s\\): `, "m"));
	}
	// One end message for each job but those whose end job_stop showed.
	const messages = pi.events.filter((e) => e.type === "message_end" && e.message.customType === "background-job");
	assert.deepEqual(messages.map((e) => e.message.details.id).sort((a, b) => a - b), [3, 5, 6, 7, 9, 10]);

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
