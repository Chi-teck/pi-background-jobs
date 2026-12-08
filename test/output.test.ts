/*
 * Checks how the end message and job_view show a job's output: its last lines, cleaned, with the output file's
 * line count and size; for running and ended jobs, and for an output file that is gone or cannot be read.
 */
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startPi } from "./helper.ts";

/**
 * The text between a job's fields and the reason its output file cannot be read.
 */
const READ_ERROR_PREFIX = "\nCannot read the output file: ";

/**
 * A size as pi's formatSize shows it, for the sizes these tests meet: the test process does not load pi.
 */
const formatSize = (bytes: number): string =>
  bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;

/**
 * The path in the `Output file:` line of a tool's text.
 */
const toOutputPath = (text: string): string => {
  const path = /Output file: (.+)/u.exec(text)?.[1];
  assert.ok(path, text);
  return path;
};

/**
 * Replaces the duration in `text` with `Duration: Ns`, so that the text does not depend on timing.
 */
const maskDuration = (text: string): string => text.replace(/^Duration: \d+s$/mu, "Duration: Ns");

/**
 * The fields that start job_view's result and follow the end message's first line, up to the output file's path.
 */
const formatFields = (id: number, label: string, command: string, status: string): string =>
  [
    `ID: ${id}`,
    `Label: ${label}`,
    `Command: ${command}`,
    `Status: ${status}`,
    "Duration: Ns",
  ].join("\n");

/**
 * Polls until `check` holds, so that nothing depends on timing. Rejects after 10 s.
 */
const waitUntil = async (check: () => boolean): Promise<void> => {
  for (const deadlineMs = Date.now() + 10_000; !check(); await sleep(20)) {
    if (Date.now() > deadlineMs) {
      throw new Error("the condition did not hold after 10 s");
    }
  }
};

test(
  "a job's end message and job_view show the end of its output, cleaned",
  { timeout: 30_000 },
  async (t) => {
    const pi = await startPi(t);
    const command = [
      'for i in $(seq 1 2500); do echo "line $i"; done',
      "printf '\\033[1;31mred\\033[0m text\\033[K\\n'",
      "printf 'progress 0%%\\rprogress 50%%\\rprogress 100%%\\n'",
      "exit 1",
    ].join("\n");
    const startResult = await pi.callTool("job_start", { command, label: "Print many lines" });
    const path = toOutputPath(startResult.text);

    const message = await pi.waitForEnd(1);
    assert.equal(message.role, "custom");
    assert.equal(message.customType, "background-job");
    assert.equal(message.display, true);
    const { durationMs, ...details } = message.details;
    assert.ok(
      Number.isInteger(durationMs) && durationMs >= 0 && durationMs <= 15_000,
      `durationMs ${durationMs}`,
    );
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
    const fileLine = `Output file: ${path} (2502 lines, ${formatSize(statSync(path).size)})`;
    assert.equal(
      maskDuration(message.content),
      [
        "Background job 1 ended.",
        formatFields(1, "Print many lines", command, "exited 1"),
        fileLine,
        "Output (last 20 lines):",
        ...lastLines,
      ].join("\n"),
    );
    // The file stays as the job wrote it.
    const rawOutput = readFileSync(path, "utf8");
    assert.ok(rawOutput.includes("\x1b[1;31m"));
    assert.ok(rawOutput.includes("progress 0%\rprogress 50%\r"));

    // Each job_view call returns the lines in the last 512 bytes, the same text every time. The last two lines
    // take 23 and 39 bytes, so the 512 bytes start right after a newline, with 45 lines of 10 bytes.
    const view = await pi.callTool("job_view", { id: 1 });
    assert.equal(view.isError, false);
    assert.equal(
      maskDuration(view.text),
      [
        formatFields(1, "Print many lines", command, "exited 1"),
        fileLine,
        "Output (last 47 lines):",
        ...Array.from({ length: 45 }, (_, i) => `line ${2456 + i}`),
        "red text",
        "progress 100%",
      ].join("\n"),
    );
    assert.deepEqual(await pi.callTool("job_view", { id: 1 }), view);
    const listText = (await pi.callTool("job_list", {})).text;
    assert.ok(listText.includes(`Output file: ${path} (${formatSize(statSync(path).size)})`));

    // 605 bytes: the end message shows them all, job_view only the last line, which has no newline but counts.
    const twoCommand = "printf '%600s\\n' '' | tr ' ' x; printf done";
    const twoLabel = "Print a long line and a short one";
    const twoStart = await pi.callTool("job_start", { command: twoCommand, label: twoLabel });
    const twoFields = formatFields(2, twoLabel, twoCommand, "exited 0");
    const twoFileLine = `Output file: ${toOutputPath(twoStart.text)} (2 lines, 605B)`;
    const twoMessage = await pi.waitForEnd(2);
    const twoOutput = ["Output:", "x".repeat(600), "done"];
    assert.equal(
      maskDuration(twoMessage.content),
      ["Background job 2 ended.", twoFields, twoFileLine, ...twoOutput].join("\n"),
    );
    const twoView = maskDuration((await pi.callTool("job_view", { id: 2 })).text);
    assert.equal(twoView, [twoFields, twoFileLine, "Output (last line):", "done"].join("\n"));

    // A last line longer than the limit: neither shows any output, rather than the line's end.
    const longCommand = "printf '%6000s\\n' '' | tr ' ' x";
    const longLabel = "Print a long line";
    const longStart = await pi.callTool("job_start", {
      command: longCommand,
      label: longLabel,
    });
    const longPath = toOutputPath(longStart.text);
    const longText = [
      formatFields(3, longLabel, longCommand, "exited 0"),
      `Output file: ${longPath} (1 line, ${formatSize(6001)})`,
    ].join("\n");
    const longMessage = await pi.waitForEnd(3);
    assert.equal(maskDuration(longMessage.content), `Background job 3 ended.\n${longText}`);
    assert.equal(maskDuration((await pi.callTool("job_view", { id: 3 })).text), longText);

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);

test(
  "job_view shows a running job's output as it comes; " +
    "a killed job, a deleted file, an unknown ID",
  { timeout: 30_000 },
  async (t) => {
    const pi = await startPi(t);
    const toWaitLoop = (name: string): string => `until [ -e ${name} ]; do sleep 0.1; done`;
    const touch = (name: string): void => {
      writeFileSync(join(pi.dir, "work", name), "");
    };
    const view = async (id: number): Promise<string> => {
      const { text, isError } = await pi.callTool("job_view", { id });
      assert.equal(isError, false, text);
      return maskDuration(text);
    };

    // A running job: each call returns the end of all it has written, the same text until it writes more.
    const stepsCommand = [
      "printf 'first\\npar'",
      toWaitLoop("go"),
      "printf 'tial\\nsecond\\n'",
      toWaitLoop("stop"),
    ].join("; ");
    const stepsStart = await pi.callTool("job_start", {
      command: stepsCommand,
      label: "Print in steps",
    });
    const path = toOutputPath(stepsStart.text);
    const formatStepsFields = (status: string): string =>
      formatFields(1, "Print in steps", stepsCommand, status);
    await waitUntil(() => readFileSync(path, "utf8") === "first\npar");
    const partialView = [
      formatStepsFields("running"),
      `Output file: ${path} (2 lines, 9B)`,
      "Output:",
      "first",
      "par",
    ].join("\n");
    assert.equal(await view(1), partialView);
    assert.equal(await view(1), partialView);
    touch("go");
    await waitUntil(() => readFileSync(path, "utf8").endsWith("second\n"));
    const wholeOutput = [
      `Output file: ${path} (3 lines, 21B)`,
      "Output:",
      "first",
      "partial",
      "second",
    ];
    assert.equal(await view(1), [formatStepsFields("running"), ...wholeOutput].join("\n"));
    const listText = (await pi.callTool("job_list", {})).text;
    assert.ok(listText.includes(`Output file: ${path} (21B)`));
    touch("stop");
    const message = await pi.waitForEnd(1);
    assert.equal(message.details.status, "exited 0");
    assert.equal(message.details.exitCode, 0);
    assert.equal(
      maskDuration(message.content),
      ["Background job 1 ended.", formatStepsFields("exited 0"), ...wholeOutput].join("\n"),
    );

    assert.deepEqual(await pi.callTool("job_view", { id: 99 }), {
      text: "No background job with ID 99. job_list lists this session's jobs.",
      isError: true,
    });

    // A shell that a signal ends has no exit code.
    // No output: nothing follows the fields.
    const killedStart = await pi.callTool("job_start", {
      command: "kill -KILL $$",
      label: "Kill its own shell",
    });
    const killedMessage = await pi.waitForEnd(2);
    assert.equal(killedMessage.details.status, "exited SIGKILL");
    assert.equal(killedMessage.details.exitCode, null);
    const killedView = [
      formatFields(2, "Kill its own shell", "kill -KILL $$", "exited SIGKILL"),
      `Output file: ${toOutputPath(killedStart.text)} (0 lines, 0B)`,
    ].join("\n");
    assert.equal(maskDuration(killedMessage.content), `Background job 2 ended.\n${killedView}`);
    assert.equal(await view(2), killedView);

    // The user deletes the output file before the job ends.
    // Both still show the fields, with no line count or size, then the read error.
    const lostCommand = `echo hello; ${toWaitLoop("done")}`;
    const lostStart = await pi.callTool("job_start", {
      command: lostCommand,
      label: "Lose its output file",
    });
    const lostPath = toOutputPath(lostStart.text);
    await waitUntil(() => readFileSync(lostPath, "utf8") === "hello\n");
    rmSync(lostPath);
    touch("done");
    const lostMessage = await pi.waitForEnd(3);
    assert.equal(lostMessage.details.status, "exited 0");
    const lostView = [
      formatFields(3, "Lose its output file", lostCommand, "exited 0"),
      `Output file: ${lostPath}`,
    ].join("\n");
    const lostContent = maskDuration(lostMessage.content);
    const [messageStart, messageReason] = lostContent.split(READ_ERROR_PREFIX);
    assert.equal(messageStart, `Background job 3 ended.\n${lostView}`);
    assert.match(messageReason ?? "", /^ENOENT/u);
    const [viewStart, viewReason] = (await view(3)).split(READ_ERROR_PREFIX);
    assert.equal(viewStart, lostView);
    assert.match(viewReason ?? "", /^ENOENT/u);
    const lostList = (await pi.callTool("job_list", {})).text;
    assert.ok(lostList.includes(`Output file: ${lostPath} (deleted)`));
    // The user makes the output folder unsearchable: job_list still lists the jobs.
    chmodSync(dirname(lostPath), 0o600);
    const list = await pi.callTool("job_list", {});
    chmodSync(dirname(lostPath), 0o700);
    assert.ok(list.text.includes(`Output file: ${lostPath} (unreadable: EACCES)`), list.text);
    // pi still answers.
    const helloEvents = await pi.prompt("hello");
    const reply = helloEvents.find(
      (event) => event.type === "message_end" && event.message.role === "assistant",
    );
    assert.equal(reply?.message.content[0].text, "faux saw user: hello");

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);
