import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { startPi } from "./helper.ts";

// pi's formatSize, for the sizes these tests meet: the test process does not load pi.
const size = (bytes: number) => (bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`);
const pathOf = (text: string) => text.match(/Output file: (.+)\n/)![1];
const noTimes = (text: string) => text.replace(/, \d+s\)/g, ", Ns)").replace(/after \d+s\./g, "after Ns.");

// Polls until `check` holds, so that nothing depends on timing.
const until = async (check: () => boolean) => {
	for (const deadline = Date.now() + 10_000; !check(); await new Promise((r) => setTimeout(r, 20))) {
		if (Date.now() > deadline) throw new Error("the condition did not hold after 10 s");
	}
};

test("a job's end message and job_output show the end of its output, cleaned", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	const command = [
		'for i in $(seq 1 2500); do echo "line $i"; done',
		"printf '\\033[1;31mred\\033[0m text\\033[K\\n'",
		"printf 'progress 0%%\\rprogress 50%%\\rprogress 100%%\\n'",
		"exit 1",
	].join("\n");
	const started = await pi.tool("job_start", { command, description: "Print many lines" });
	const path = pathOf(started.text);

	const message = await pi.ended(1);
	assert.equal(message.role, "custom");
	assert.equal(message.customType, "background-job");
	assert.equal(message.display, true);
	const { durationMs, ...details } = message.details;
	assert.ok(Number.isInteger(durationMs) && durationMs >= 0 && durationMs <= 15_000, `durationMs ${durationMs}`);
	assert.deepEqual(details, {
		id: 1,
		description: "Print many lines",
		command,
		status: "exited 1",
		exitCode: 1,
		outputPath: path,
	});
	const lastLines = [
		...Array.from({ length: 18 }, (_, i) => `line ${2483 + i}`),
		"red text",
		"progress 100%",
	];
	assert.equal(
		noTimes(message.content),
		[
			"Background job 1 ended: exited 1 after Ns.",
			"Description: Print many lines",
			`Command: ${command}`,
			`Output file: ${path} (${size(statSync(path).size)})`,
			"Last 20 lines of output:",
			...lastLines,
		].join("\n"),
	);
	// The file stays as the job wrote it.
	const file = readFileSync(path, "utf8");
	assert.ok(file.includes("\x1b[1;31m") && file.includes("progress 0%\rprogress 50%\r"));

	// The message moved no read position: job_output returns the last 2000 lines.
	const output = await pi.tool("job_output", { id: 1 });
	assert.equal(output.isError, false);
	assert.equal(
		noTimes(output.text),
		[
			`Job 1 (exited 1, Ns): ${size(statSync(path).size)} new output`,
			...Array.from({ length: 1998 }, (_, i) => `line ${503 + i}`),
			"red text",
			"progress 100%",
			"",
			`[Showing the last 2000 lines. Output file: ${path}]`,
		].join("\n"),
	);
	assert.ok((await pi.tool("job_list", {})).text.includes(`Output file: ${path} (0B unread)`));
	assert.equal(noTimes((await pi.tool("job_output", { id: 1 })).text), "Job 1 (exited 1, Ns): no new output");

	// A last line longer than the message reads: it shows the line's end rather than nothing.
	const long = await pi.tool("job_start", { command: "printf '%6000s\\n' '' | tr ' ' x", description: "Print a long line" });
	const longMessage = await pi.ended(2);
	const longEnd = `\nOutput file: ${pathOf(long.text)} (${size(6001)})\nLast 1 lines of output:\n${"x".repeat(4095)}`;
	assert.ok(longMessage.content.endsWith(longEnd), longMessage.content);

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});

test("job_output reads a running job's output as it comes; a killed job, a deleted file, an unknown id", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	const gate = (name: string) => `until [ -e ${name} ]; do sleep 0.1; done`;
	const touch = (name: string) => writeFileSync(join(pi.dir, "work", name), "");
	const output = async (id: number) => {
		const { text, isError } = await pi.tool("job_output", { id });
		assert.equal(isError, false, text);
		return noTimes(text);
	};

	// A running job: the first call returns what it has written, the next only what came after.
	const steps = await pi.tool("job_start", {
		command: `printf 'first\\npar'; ${gate("go")}; printf 'tial\\nsecond\\n'; ${gate("stop")}`,
		description: "Print in steps",
	});
	const path = pathOf(steps.text);
	await until(() => readFileSync(path, "utf8") === "first\npar");
	assert.equal(await output(1), "Job 1 (running, Ns): 9B new output\nfirst\npar");
	touch("go");
	await until(() => readFileSync(path, "utf8").endsWith("second\n"));
	// The read position was inside a line: the result starts with the rest of it.
	assert.equal(await output(1), "Job 1 (running, Ns): 12B new output\ntial\nsecond");
	assert.ok((await pi.tool("job_list", {})).text.includes(`Output file: ${path} (0B unread)`));
	assert.equal(await output(1), "Job 1 (running, Ns): no new output");
	touch("stop");
	const message = await pi.ended(1);
	assert.equal(message.details.status, "exited 0");
	assert.equal(message.details.exitCode, 0);
	assert.ok(message.content.endsWith(`\nOutput file: ${path} (21B)\nOutput:\nfirst\npartial\nsecond`), message.content);

	assert.deepEqual(await pi.tool("job_output", { id: 99 }), {
		text: "No background job with id 99. job_list lists this session's jobs.",
		isError: true,
	});

	// A shell that a signal ends has no exit code.
	const killed = await pi.tool("job_start", { command: "kill -KILL $$", description: "Kill its own shell" });
	const killedMessage = await pi.ended(2);
	assert.equal(killedMessage.details.status, "exited SIGKILL");
	assert.equal(killedMessage.details.exitCode, null);
	assert.ok(killedMessage.content.startsWith("Background job 2 ended: exited SIGKILL after "), killedMessage.content);
	assert.ok(killedMessage.content.endsWith(`\nOutput file: ${pathOf(killed.text)} (0B)\nNo output.`), killedMessage.content);

	// The user deletes the output file before the job ends.
	const lost = await pi.tool("job_start", { command: `echo hello; ${gate("done")}`, description: "Lose its output file" });
	const lostPath = pathOf(lost.text);
	await until(() => readFileSync(lostPath, "utf8") === "hello\n");
	rmSync(lostPath);
	touch("done");
	const lostMessage = await pi.ended(3);
	assert.equal(lostMessage.details.status, "exited 0");
	assert.ok(lostMessage.content.includes(`\nOutput file: ${lostPath}\n`), lostMessage.content);
	assert.match(lostMessage.content, /\nCannot read the output file: .*ENOENT/);
	const unreadable = await pi.tool("job_output", { id: 3 });
	assert.equal(unreadable.isError, true);
	assert.match(unreadable.text, /ENOENT/);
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
