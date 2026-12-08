/*
 * Checks that every job stops with its session: when a new session replaces it, and when pi quits.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startPi } from "./helper.ts";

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
  "session end stops every job: a new session, then quitting",
  { timeout: 60_000 },
  async (t) => {
    const pi = await startPi(t);
    const startReady = async (label: string, command = TRAP): Promise<number> => {
      const { text, isError } = await pi.callTool("job_start", { command, label });
      assert.equal(isError, false, text);
      const path = toOutputPath(text);
      await waitUntil(() => readFileSync(path, "utf8") === "ready\n");
      return toPid(text);
    };

    // A new session waits for the stop, which takes SIGKILL.
    const firstPid = await startReady("Ignore SIGTERM");
    let startMs = Date.now();
    assert.equal((await pi.send({ type: "new_session" })).success, true);
    let elapsedMs = Date.now() - startMs;
    // The response also waits for the new session to load its extensions.
    assert.ok(elapsedMs >= 5000 && elapsedMs < 9000, `${elapsedMs} ms`);
    assertGone(firstPid);
    assert.deepEqual(await pi.callTool("job_list", {}), {
      text: "No background jobs.",
      isError: false,
    });

    // Quitting waits for it too, also for a job that job_stop left stopping: its shell has exited, and the
    // process the shell ran ignores SIGTERM.
    const wrappedCommand = `bash -c "${TRAP}"; echo never`;
    const secondPid = await startReady("Ignore SIGTERM behind a shell", wrappedCommand);
    const stopResult = await pi.callTool("job_stop", { id: 1 });
    assert.match(stopResult.text, /^Status: stopping \(exited SIGTERM\)$/mu);
    startMs = Date.now();
    assert.equal(await pi.quit(), 0);
    elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs >= 5000 && elapsedMs < 7000, `${elapsedMs} ms`);
    assertGone(secondPid);

    const customMessages = pi.events.filter(
      (event) => event.type === "message_end" && event.message.role === "custom",
    );
    assert.deepEqual(customMessages, []);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);
