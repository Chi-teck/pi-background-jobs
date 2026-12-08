/*
 * Checks how jobs stop: job_stop with each signal, a timeout and the output limit; how long job_stop waits, and
 * the status and end message each way of stopping gives.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startPi } from "./helper.ts";

/**
 * A job that a test started: what it gave job_start, and what job_start returned.
 */
type StartedJob = { id: number; label: string; command: string; pid: number; path: string };

/**
 * What job_stop returned, with its duration as Ns, and how long the call took.
 */
type StopResult = { text: string; elapsedMs: number };

/**
 * A command that ignores SIGTERM; it prints "ready" once the trap is set.
 */
const TRAP = "trap '' TERM; echo ready; sleep 600";

/**
 * The path in the `Output file:` line of a tool's text.
 */
const toOutputPath = (text: string): string => {
  const path = /Output file: (.+)/u.exec(text)?.[1];
  assert.ok(path, text);
  return path;
};

/**
 * The PID in job_start's result, which is also the job's process group ID.
 */
const toPid = (text: string): number => {
  const pid = Number(/^Started job \d+ \(PID (\d+)\)/u.exec(text)?.[1]);
  assert.ok(pid > 1, text);
  return pid;
};

/**
 * Replaces the duration in `text` with `Duration: Ns`, so that the text does not depend on timing.
 */
const maskDuration = (text: string): string => text.replace(/^Duration: \d+s$/mu, "Duration: Ns");

/**
 * The text job_view shows for `job`, with its duration as Ns: the fields, then its whole output, whose lines all
 * end with a newline.
 */
const formatView = (
  job: Readonly<StartedJob>,
  status: string,
  output: readonly string[],
): string => {
  const sizeBytes = output.reduce((bytes, line) => bytes + line.length + 1, 0);
  const lineText = `${output.length} ${output.length === 1 ? "line" : "lines"}`;
  return [
    `ID: ${job.id}`,
    `Label: ${job.label}`,
    `Command: ${job.command}`,
    `Status: ${status}`,
    "Duration: Ns",
    `Output file: ${job.path} (${lineText}, ${sizeBytes}B)`,
    ...(output.length ? ["Output:", ...output] : []),
  ].join("\n");
};

/**
 * Asserts that `elapsedMs` is at least `minMs` and less than `maxMs`.
 */
const assertElapsed = (elapsedMs: number, minMs: number, maxMs: number): void => {
  assert.ok(elapsedMs >= minMs && elapsedMs < maxMs, `${elapsedMs} ms`);
};

/**
 * Asserts that the process group `pid` is gone. Signal 0 tells whether it is still there, without signalling it.
 */
const assertGone = (pid: number): void => {
  assert.throws(
    () => {
      process.kill(-pid, 0);
    },
    { code: "ESRCH" },
  );
};

/**
 * Asserts that the process group `pid` is still there.
 */
const assertThere = (pid: number): void => {
  assert.doesNotThrow(() => {
    process.kill(-pid, 0);
  });
};

/**
 * Polls until `check` holds, so that nothing depends on timing. Rejects after 10 s.
 */
const waitUntil = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  for (const deadlineMs = Date.now() + 10_000; !(await check()); await sleep(20)) {
    if (Date.now() > deadlineMs) {
      throw new Error("the condition did not hold after 10 s");
    }
  }
};

test(
  "job_stop sends the signal chosen, waits up to 2.5 s and shows the job; a timeout stops a job",
  { timeout: 60_000 },
  async (t) => {
    const pi = await startPi(t);
    const start = async (
      command: string,
      label: string,
      timeout?: number,
    ): Promise<StartedJob> => {
      const args = { command, label, ...(timeout && { timeout }) };
      const { text, isError } = await pi.callTool("job_start", args);
      assert.equal(isError, false, text);
      const id = Number(/^Started job (\d+) /u.exec(text)?.[1]);
      return { id, label, command, pid: toPid(text), path: toOutputPath(text) };
    };
    const startReady = async (
      command: string,
      label: string,
      timeout?: number,
    ): Promise<StartedJob> => {
      const job = await start(command, label, timeout);
      await waitUntil(() => readFileSync(job.path, "utf8") === "ready\n");
      return job;
    };
    const stop = async (id: number, signal?: string): Promise<StopResult> => {
      const startMs = Date.now();
      const args = { id, ...(signal && { signal }) };
      const { text, isError } = await pi.callTool("job_stop", args);
      assert.equal(isError, false, text);
      return { text: maskDuration(text), elapsedMs: Date.now() - startMs };
    };
    const view = async (id: number): Promise<string> => {
      const { text } = await pi.callTool("job_view", { id });
      return maskDuration(text);
    };

    assert.deepEqual(await pi.callTool("job_stop", { id: 99 }), {
      text: "No background job with ID 99. job_list lists this session's jobs.",
      isError: true,
    });

    // A bad timeout is an error, and nothing starts.
    for (const timeout of [0, -1]) {
      const args = { command: "echo never", label: "Bad timeout", timeout };
      assert.deepEqual(await pi.callTool("job_start", args), {
        text: "Invalid timeout: must be a finite number of seconds",
        isError: true,
      });
    }
    const tooLongArgs = { command: "echo never", label: "Bad timeout", timeout: 2_147_484 };
    assert.deepEqual(await pi.callTool("job_start", tooLongArgs), {
      text: "Invalid timeout: maximum is 2147483.647 seconds",
      isError: true,
    });
    assert.deepEqual(await pi.callTool("job_list", {}), {
      text: "No background jobs.",
      isError: false,
    });
    const tmpNames = readdirSync(join(pi.dir, "tmp"));
    assert.deepEqual(tmpNames.filter((name) => name.startsWith("pi-jobs-")), []);

    // A signal other than the three is an error, and nothing is sent.
    const sleeper = await start("echo some output; sleep 600", "Sleep");
    const hangUp = await pi.callTool("job_stop", { id: 1, signal: "SIGHUP" });
    assert.equal(hangUp.isError, true);
    // pi checks the arguments against the schema.
    const schemaError = '- signal: expected one of ["SIGTERM","SIGINT","SIGKILL"]';
    assert.ok(hangUp.text.includes(schemaError), hangUp.text);
    assert.match(await view(1), /^Status: running$/mu);

    // A job that ends at SIGTERM, the default: job_stop returns at once and shows it as job_view does.
    const sleeperStop = await stop(1);
    assertElapsed(sleeperStop.elapsedMs, 0, 1500);
    const sleeperView = formatView(sleeper, "exited SIGTERM", ["some output"]);
    assert.equal(sleeperStop.text, sleeperView);
    assert.equal(await view(1), sleeperView);
    assertGone(sleeper.pid);

    // SIGINT: the job's handler reports where it was.
    const interruptCommand = "trap 'echo interrupted; exit 130' INT; echo ready; sleep 600";
    const interruptJob = await startReady(interruptCommand, "Interrupt");
    const interruptStop = await stop(2, "SIGINT");
    assertElapsed(interruptStop.elapsedMs, 0, 1500);
    const interruptView = formatView(interruptJob, "exited 130", ["ready", "interrupted"]);
    assert.equal(interruptStop.text, interruptView);
    assertGone(interruptJob.pid);

    // A job that takes longer than 2.5 s to shut down, one that ignores SIGTERM, and one whose shell dies
    // at once while the process it runs takes longer than 5 s to shut down: job_stop returns after 2.5 s
    // with the job still running or stopping, and nothing more is sent.
    // With `& wait`, bash prints no `Terminated` notice for the background sleep.
    const slowCommand = "trap 'sleep 4; echo saved; exit 0' TERM; echo ready; sleep 600 & wait";
    const slowJob = await startReady(slowCommand, "Shut down slowly");
    const trapper = await startReady(TRAP, "Ignore SIGTERM");
    const wrappedCommand =
      `bash -c 'trap "sleep 6; echo saved; exit 0" TERM; echo ready; sleep 600 & wait'; ` +
      "echo never";
    const wrappedJob = await startReady(wrappedCommand, "Shut down slowly behind a shell");
    const trapperStartMs = Date.now();
    const trapperStop = await stop(4);
    assertElapsed(trapperStop.elapsedMs, 2500, 3500);
    assert.equal(trapperStop.text, formatView(trapper, "running", ["ready"]));
    const wrappedStop = await stop(5);
    assertElapsed(wrappedStop.elapsedMs, 2500, 3500);
    // The shell has exited; the process it ran has not.
    const stoppingStatus = "stopping (exited SIGTERM)";
    assert.equal(wrappedStop.text, formatView(wrappedJob, stoppingStatus, ["ready"]));
    const stoppingList = (await pi.callTool("job_list", {})).text;
    assert.match(stoppingList, /^Job 5 \(stopping \(exited SIGTERM\), \d+s\): /mu);
    const slowStop = await stop(3);
    assertElapsed(slowStop.elapsedMs, 2500, 3500);
    assert.equal(slowStop.text, formatView(slowJob, "running", ["ready"]));
    // The job that was still running gets the end message: a clean shutdown is `exited 0`.
    const slowEnd = await pi.waitForEnd(3);
    assert.equal(slowEnd.details.status, "exited 0");
    assert.equal(slowEnd.details.signalled, true);
    const slowView = formatView(slowJob, "exited 0", ["ready", "saved"]);
    assert.equal(maskDuration(slowEnd.content), `Background job 3 ended.\n${slowView}`);
    assertGone(slowJob.pid);
    // No SIGKILL comes on its own, even after the 5 s that other stops wait; the agent sends it.
    await sleep(Math.max(0, trapperStartMs + 5500 - Date.now()));
    assert.match(await view(4), /^Status: running$/mu);
    assertThere(trapper.pid);
    const killStop = await stop(4, "SIGKILL");
    assertElapsed(killStop.elapsedMs, 0, 1500);
    assert.equal(killStop.text, formatView(trapper, "exited SIGKILL", ["ready"]));
    assertGone(trapper.pid);
    // The process behind the shell gets 6 s to save, more than the 5 s after which other stops send SIGKILL.
    const wrappedEnd = await pi.waitForEnd(5);
    const wrappedView = formatView(wrappedJob, "exited SIGTERM", ["ready", "saved"]);
    assert.equal(maskDuration(wrappedEnd.content), `Background job 5 ended.\n${wrappedView}`);
    assertGone(wrappedJob.pid);

    // A job that has ended: its data, at once.
    const exiter = await start("exit 3", "Exit with code 3");
    assert.equal((await pi.waitForEnd(6)).details.signalled, false);
    const exiterStop = await stop(6, "SIGKILL");
    assertElapsed(exiterStop.elapsedMs, 0, 1500);
    assert.equal(exiterStop.text, formatView(exiter, "exited 3", []));
    assertGone(exiter.pid);

    // A timeout: the job ends with `timed out` and the agent is told.
    const timedJob = await start("sleep 600", "Time out", 1);
    const { details, content } = await pi.waitForEnd(7);
    assert.equal(details.status, "timed out");
    assert.equal(details.exitCode, null); // The shell died of SIGTERM
    assertElapsed(details.durationMs, 1000, 3000);
    const timedFields =
      "Background job 7 ended.\nID: 7\nLabel: Time out\n" +
      "Command: sleep 600\nStatus: timed out\n";
    assert.ok(content.startsWith(timedFields), content);
    assertGone(timedJob.pid);

    // A job_stop call while the timeout's stop waits to send SIGKILL: its own signal goes at once, and the
    // call shows the end.
    const stubbornJob = await startReady(TRAP, "Ignore SIGTERM, then time out", 1);
    await waitUntil(async () => {
      const listText = (await pi.callTool("job_list", {})).text;
      return listText.includes("Job 8 (stopping (timed out), ");
    });
    const joinedStop = await stop(8, "SIGKILL");
    assertElapsed(joinedStop.elapsedMs, 0, 1500);
    assert.equal(joinedStop.text, formatView(stubbornJob, "timed out", ["ready"]));
    assertGone(stubbornJob.pid);

    // A job that ends before its timeout stays `exited 0`, and so does one that leaves a process behind.
    const earlyJob = await start("sleep 1", "Exit before the timeout", 2);
    assert.equal((await pi.waitForEnd(9)).details.status, "exited 0");
    const leaver = await start("echo started; sleep 600 &", "Leave a process behind", 2);
    assert.equal((await pi.waitForEnd(10)).details.status, "exited 0");
    await sleep(2100); // Past both timeouts
    const lastList = (await pi.callTool("job_list", {})).text;
    assert.match(lastList, /^Job 9 \(exited 0, \d+s\): /mu);
    assert.match(lastList, /^Job 10 \(exited 0, \d+s\): /mu);
    assertGone(earlyJob.pid);
    assertGone(leaver.pid);

    // The statuses say how the jobs ended.
    const endStatuses: [number, string][] = [
      [1, "exited SIGTERM"],
      [2, "exited 130"],
      [4, "exited SIGKILL"],
      [8, "timed out"],
    ];
    for (const [id, status] of endStatuses) {
      assert.match(lastList, new RegExp(`^Job ${id} \\(${status}, \\d+s\\): `, "mu"));
    }
    // One end message for each job but those whose end job_stop showed.
    const endMessages = pi.events.filter(
      (event) =>
        event.type === "message_end" && event.message.customType === "background-job",
    );
    const endIds = endMessages.map((event) => event.message.details.id).sort((a, b) => a - b);
    assert.deepEqual(endIds, [3, 5, 6, 7, 9, 10]);

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);

test("a job stops at the 256 MiB output limit", { timeout: 30_000 }, async (t) => {
  const pi = await startPi(t);
  // 8 MiB at a time, about 140 MB/s: the output reaches the limit after about 2 s and passes it by little.
  const command = "while :; do yes | head -c 8388608; sleep 0.05; done";
  const startResult = await pi.callTool("job_start", { command, label: "Print without end" });
  assert.equal(startResult.isError, false, startResult.text);

  const message = await pi.waitForEnd(1);
  assert.equal(message.details.status, "output limit");
  assert.equal(message.details.exitCode, null);
  const fields =
    "Background job 1 ended.\nID: 1\nLabel: Print without end\n" +
    `Command: ${command}\nStatus: output limit\n`;
  assert.ok(message.content.startsWith(fields), message.content);
  const sizeBytes = statSync(toOutputPath(startResult.text)).size;
  const mibBytes = 1024 * 1024;
  assert.ok(sizeBytes >= 256 * mibBytes && sizeBytes < 320 * mibBytes, `${sizeBytes} bytes`);
  assertGone(toPid(startResult.text));

  assert.equal(await pi.quit(), 0);
  assert.equal(pi.stderr, "");
  assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
});
