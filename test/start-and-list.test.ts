/*
 * Checks how job_start runs a command, as pi's bash does, and what job_list and the status line show; and that a
 * job that a new session stopped calls nothing on the old session.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startPi, type CallToolResult, type Event } from "./helper.ts";

/**
 * Whether `event` sets the extension's status line.
 */
const isJobsStatus = (event: Readonly<Event>): boolean =>
  event.type === "extension_ui_request" &&
  event.method === "setStatus" &&
  event.statusKey === "background-jobs";

/**
 * Whether `event` clears the extension's status line. A cleared status arrives without statusText: JSON drops
 * undefined.
 */
const isCleared = (event: Readonly<Event>): boolean =>
  isJobsStatus(event) && event.statusText === undefined;

/**
 * The path in the `Output file:` line of a tool's text.
 */
const toOutputPath = (text: string): string => {
  const path = /Output file: (.+)/u.exec(text)?.[1];
  assert.ok(path, text);
  return path;
};

test(
  "job_start runs a command as pi's bash does, and job_list lists the jobs",
  { timeout: 30_000 },
  async (t) => {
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

    assert.deepEqual(await pi.callTool("job_list", {}), {
      text: "No background jobs.",
      isError: false,
    });

    const envCommand = [
      'echo "prefix: $PREFIX"',
      'echo "shell: $0"',
      'echo "cwd: $(pwd)"',
      'read -r line; echo "stdin: $?"',
      'echo "pid: $$"',
      'echo "pgid:" $(ps -o pgid= -p $$)',
      'echo "session: $PI_SESSION_ID"',
      'echo "python: $PYTHONUNBUFFERED"',
      'echo "inherited: ${PI_SESSION_FILE-none} ${PI_PROVIDER-none} ' +
        '${PI_MODEL-none} ${PI_REASONING_LEVEL-none}"',
      'echo "to stdout"; echo "to stderr" >&2; echo "to stdout again"',
    ].join("\n");
    const start = async (command: string, label: string): Promise<CallToolResult> =>
      await pi.callTool("job_start", { command, label });
    const startResult = await start(envCommand, "Show the job's environment");
    assert.equal(startResult.isError, false);
    const [, pid, path] =
      startResult.text.match(/^Started job 1 \(PID (\d+)\)\. Output file: (.+)$/u) ?? [];
    assert.ok(path, startResult.text);
    assert.equal(dirname(dirname(path)), join(pi.dir, "tmp"));
    assert.match(basename(dirname(path)), /^pi-jobs-.{6}$/u);
    assert.equal(basename(path), "1.output");
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);

    await pi.waitFor(isCleared);
    await pi.waitForEnd(1);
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
    const fromIndex = pi.events.length;
    const exitCommand = "echo before-exit; sleep 2; exit 3";
    const killCommand = "echo before-kill; sleep 3; kill -KILL $$";
    const exitStart = await start(exitCommand, "Exit with code 3");
    const killStart = await start(killCommand, "Kill its own shell");
    const paths = [path, toOutputPath(exitStart.text), toOutputPath(killStart.text)];
    const runningList = (await pi.callTool("job_list", {})).text;
    assert.match(runningList, /Job 2 \(running, /u);
    assert.match(runningList, /Job 3 \(running, /u);

    await pi.waitFor(isCleared, fromIndex);
    await pi.waitForEnd(2);
    await pi.waitForEnd(3);
    const endedList = (await pi.callTool("job_list", {})).text;
    await sleep(1100);
    assert.equal(
      (await pi.callTool("job_list", {})).text,
      endedList,
      "the run times grow after the jobs have ended",
    );
    const formatFileSize = (file: string): string => {
      const bytes = statSync(file).size;
      assert.ok(bytes < 1024);
      return `${bytes}B`;
    };
    const formatBlock = (id: number, status: string, label: string, command: string): string => {
      const file = paths[id - 1] ?? assert.fail(`no output file for job ${id}`);
      return (
        `Job ${id} (${status}, Ns): ${label}\nCommand: ${command}\n` +
        `Output file: ${file} (${formatFileSize(file)})`
      );
    };
    assert.equal(
      endedList.replace(/, \d+s\): /gu, ", Ns): "),
      [
        formatBlock(1, "exited 0", "Show the job's environment", envCommand),
        formatBlock(2, "exited 3", "Exit with code 3", exitCommand),
        formatBlock(3, "exited SIGKILL", "Kill its own shell", killCommand),
      ].join("\n\n"),
    );
    assert.match(endedList, /Job 2 \(exited 3, 2s\)/u);
    assert.match(endedList, /Job 3 \(exited SIGKILL, 3s\)/u);

    // A spawn that throws at once: the command is over Linux's limit for one argument.
    const tooLongStart = await start(`echo ${"x".repeat(2 * 1024 * 1024)}`, "Too long");
    assert.equal(tooLongStart.isError, true);
    assert.match(tooLongStart.text, /E2BIG/u);
    // A spawn that leaves child.pid unset: the working directory is gone.
    rmSync(join(pi.dir, "work"), { recursive: true });
    const noCwdStart = await start("echo never", "No working directory");
    const shellPath = join(pi.dir, "home", "bin", "bash");
    assert.deepEqual(noCwdStart, {
      text: `Could not start ${shellPath} in ${join(pi.dir, "work")}`,
      isError: true,
    });
    const failedStartList = (await pi.callTool("job_list", {})).text;
    assert.equal(failedStartList, endedList, "a failed start added a job");

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
    for (const file of paths) {
      assert.ok(existsSync(file), `${file} was deleted`);
    }
    assert.deepEqual(
      pi.events.filter(isJobsStatus).map((event) => event.statusText),
      [
        "jobs: 1 running: Show the job's environment",
        undefined,
        "jobs: 1 running: Exit with code 3",
        "jobs: 2 running: Exit with code 3, Kill its own shell",
        "jobs: 1 running: Kill its own shell",
        undefined,
      ],
    );
  },
);

test(
  "a job stopped by a new session calls nothing on the old session",
  { timeout: 30_000 },
  async (t) => {
    const pi = await startPi(t);
    const startResult = await pi.callTool("job_start", {
      command: "sleep 1",
      label: "Outlive the session",
    });
    assert.equal(startResult.isError, false);
    assert.equal((await pi.send({ type: "new_session" })).success, true);
    const fromIndex = pi.events.length;

    // A job that outlived its session would end meanwhile; a call on the old, stale context would end pi.
    await sleep(2000);
    assert.deepEqual(await pi.callTool("job_list", {}), {
      text: "No background jobs.",
      isError: false,
    });
    assert.deepEqual(pi.events.slice(fromIndex).filter(isJobsStatus), []);
    const customMessages = pi.events.filter(
      (event) => event.type === "message_end" && event.message.role === "custom",
    );
    assert.deepEqual(customMessages, []);
    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
  },
);
