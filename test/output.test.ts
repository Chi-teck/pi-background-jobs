import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { startPi } from "./helper.ts";

// pi's formatSize, for the sizes these tests meet: the test process does not load pi.
const size = (bytes: number) => (bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`);
const pathOf = (text: string) => text.match(/Output file: (.+)/)![1];
const noTimes = (text: string) => text.replace(/^Duration: \d+s$/m, "Duration: Ns");
// The fields that start job_view's result and follow the end message's first line, up to the output file's path.
const fields = (id: number, label: string, command: string, status: string) =>
	[`ID: ${id}`, `Label: ${label}`, `Command: ${command}`, `Status: ${status}`, "Duration: Ns"].join("\n");

// Polls until `check` holds, so that nothing depends on timing.
const until = async (check: () => boolean) => {
	for (const deadline = Date.now() + 10_000; !check(); await new Promise((r) => setTimeout(r, 20))) {
		if (Date.now() > deadline) throw new Error("the condition did not hold after 10 s");
	}
};

test("a job's end message and job_view show the end of its output, cleaned", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	const command = [
		'for i in $(seq 1 2500); do echo "line $i"; done',
		"printf '\\033[1;31mred\\033[0m text\\033[K\\n'",
		"printf 'progress 0%%\\rprogress 50%%\\rprogress 100%%\\n'",
		"exit 1",
	].join("\n");
	const started = await pi.tool("job_start", { command, label: "Print many lines" });
	const path = pathOf(started.text);

	const message = await pi.ended(1);
	assert.equal(message.role, "custom");
	assert.equal(message.customType, "background-job");
	assert.equal(message.display, true);
	const { durationMs, ...details } = message.details;
	assert.ok(Number.isInteger(durationMs) && durationMs >= 0 && durationMs <= 15_000, `durationMs ${durationMs}`);
	assert.deepEqual(details, {
		id: 1,
		label: "Print many lines",
		command,
		status: "exited 1",
		exitCode: 1,
		outputPath: path,
		signalled: false,
	});
	const lastLines = [
		...Array.from({ length: 18 }, (_, i) => `line ${2483 + i}`),
		"red text",
		"progress 100%",
	];
	const file = `Output file: ${path} (2502 lines, ${size(statSync(path).size)})`;
	assert.equal(
		noTimes(message.content),
		[
			"Background job 1 ended.",
			fields(1, "Print many lines", command, "exited 1"),
			file,
			"Output (last 20 lines):",
			...lastLines,
		].join("\n"),
	);
	// The file stays as the job wrote it.
	const raw = readFileSync(path, "utf8");
	assert.ok(raw.includes("\x1b[1;31m") && raw.includes("progress 0%\rprogress 50%\r"));

	// job_view returns the lines in the last 512 bytes, and the same text on every call. The last two lines take 23
	// and 39 bytes, so the 512 bytes start right after a newline, with 45 lines of 10 bytes.
	const view = await pi.tool("job_view", { id: 1 });
	assert.equal(view.isError, false);
	assert.equal(
		noTimes(view.text),
		[
			fields(1, "Print many lines", command, "exited 1"),
			file,
			"Output (last 47 lines):",
			...Array.from({ length: 45 }, (_, i) => `line ${2456 + i}`),
			"red text",
			"progress 100%",
		].join("\n"),
	);
	assert.deepEqual(await pi.tool("job_view", { id: 1 }), view);
	assert.ok((await pi.tool("job_list", {})).text.includes(`Output file: ${path} (${size(statSync(path).size)})`));

	// 605 bytes: the end message shows them all, job_view only the last line, which has no newline but counts.
	const twoCommand = "printf '%600s\\n' '' | tr ' ' x; printf done";
	const two = await pi.tool("job_start", { command: twoCommand, label: "Print a long line and a short one" });
	const twoFields = fields(2, "Print a long line and a short one", twoCommand, "exited 0");
	const twoFile = `Output file: ${pathOf(two.text)} (2 lines, 605B)`;
	const twoMessage = await pi.ended(2);
	const twoOutput = ["Output:", "x".repeat(600), "done"];
	assert.equal(noTimes(twoMessage.content), ["Background job 2 ended.", twoFields, twoFile, ...twoOutput].join("\n"));
	const twoView = noTimes((await pi.tool("job_view", { id: 2 })).text);
	assert.equal(twoView, [twoFields, twoFile, "Output (last line):", "done"].join("\n"));

	// A last line longer than the limit: neither shows any output, rather than the line's end.
	const longCommand = "printf '%6000s\\n' '' | tr ' ' x";
	const long = await pi.tool("job_start", { command: longCommand, label: "Print a long line" });
	const longFields = fields(3, "Print a long line", longCommand, "exited 0");
	const longFile = `Output file: ${pathOf(long.text)} (1 line, ${size(6001)})`;
	const longMessage = await pi.ended(3);
	assert.equal(noTimes(longMessage.content), ["Background job 3 ended.", longFields, longFile].join("\n"));
	assert.equal(noTimes((await pi.tool("job_view", { id: 3 })).text), [longFields, longFile].join("\n"));

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});

test("job_view shows a running job's output as it comes; a killed job, a deleted file, an unknown id", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	const gate = (name: string) => `until [ -e ${name} ]; do sleep 0.1; done`;
	const touch = (name: string) => writeFileSync(join(pi.dir, "work", name), "");
	const view = async (id: number) => {
		const { text, isError } = await pi.tool("job_view", { id });
		assert.equal(isError, false, text);
		return noTimes(text);
	};

	// A running job: each call returns the end of all it has written, the same text until it writes more.
	const stepsCommand = `printf 'first\\npar'; ${gate("go")}; printf 'tial\\nsecond\\n'; ${gate("stop")}`;
	const steps = await pi.tool("job_start", { command: stepsCommand, label: "Print in steps" });
	const path = pathOf(steps.text);
	const stepsFields = (status: string) => fields(1, "Print in steps", stepsCommand, status);
	await until(() => readFileSync(path, "utf8") === "first\npar");
	const partial = [stepsFields("running"), `Output file: ${path} (2 lines, 9B)`, "Output:", "first", "par"].join("\n");
	assert.equal(await view(1), partial);
	assert.equal(await view(1), partial);
	touch("go");
	await until(() => readFileSync(path, "utf8").endsWith("second\n"));
	const whole = [`Output file: ${path} (3 lines, 21B)`, "Output:", "first", "partial", "second"];
	assert.equal(await view(1), [stepsFields("running"), ...whole].join("\n"));
	assert.ok((await pi.tool("job_list", {})).text.includes(`Output file: ${path} (21B)`));
	touch("stop");
	const message = await pi.ended(1);
	assert.equal(message.details.status, "exited 0");
	assert.equal(message.details.exitCode, 0);
	assert.equal(noTimes(message.content), ["Background job 1 ended.", stepsFields("exited 0"), ...whole].join("\n"));

	assert.deepEqual(await pi.tool("job_view", { id: 99 }), {
		text: "No background job with id 99. job_list lists this session's jobs.",
		isError: true,
	});

	// A shell that a signal ends has no exit code.
	// No output: nothing follows the fields.
	const killed = await pi.tool("job_start", { command: "kill -KILL $$", label: "Kill its own shell" });
	const killedMessage = await pi.ended(2);
	assert.equal(killedMessage.details.status, "exited SIGKILL");
	assert.equal(killedMessage.details.exitCode, null);
	const killedView = [
		fields(2, "Kill its own shell", "kill -KILL $$", "exited SIGKILL"),
		`Output file: ${pathOf(killed.text)} (0 lines, 0B)`,
	].join("\n");
	assert.equal(noTimes(killedMessage.content), `Background job 2 ended.\n${killedView}`);
	assert.equal(await view(2), killedView);

	// The user deletes the output file before the job ends.
	// Both still show the fields, with no line count or size, then the read error.
	const lostCommand = `echo hello; ${gate("done")}`;
	const lost = await pi.tool("job_start", { command: lostCommand, label: "Lose its output file" });
	const lostPath = pathOf(lost.text);
	await until(() => readFileSync(lostPath, "utf8") === "hello\n");
	rmSync(lostPath);
	touch("done");
	const lostMessage = await pi.ended(3);
	assert.equal(lostMessage.details.status, "exited 0");
	const lostView = [fields(3, "Lose its output file", lostCommand, "exited 0"), `Output file: ${lostPath}`].join("\n");
	const [messageStart, messageReason] = noTimes(lostMessage.content).split("\nCannot read the output file: ");
	assert.equal(messageStart, `Background job 3 ended.\n${lostView}`);
	assert.match(messageReason, /^ENOENT/);
	const [viewStart, viewReason] = (await view(3)).split("\nCannot read the output file: ");
	assert.equal(viewStart, lostView);
	assert.match(viewReason, /^ENOENT/);
	assert.ok((await pi.tool("job_list", {})).text.includes(`Output file: ${lostPath} (deleted)`));
	// The user makes the output folder unsearchable: job_list still lists the jobs.
	chmodSync(dirname(lostPath), 0o600);
	const list = await pi.tool("job_list", {});
	chmodSync(dirname(lostPath), 0o700);
	assert.ok(list.text.includes(`Output file: ${lostPath} (unreadable: EACCES)`), list.text);
	// pi still answers.
	const reply = (await pi.prompt("hello")).find((e) => e.type === "message_end" && e.message.role === "assistant");
	assert.equal(reply?.message.content[0].text, "faux saw user: hello");

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});
