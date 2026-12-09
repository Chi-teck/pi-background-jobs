/*
 * Checks that every job stops with its session: when a new session replaces it, and when pi quits. Also checks that
 * jobs stop when pi exits without waiting for the session's end.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { assertGone, startPi, toOutputPath, toPid, TRAP, waitUntil } from "./helper.ts";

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

test("pi exiting without waiting for the session's end stops every job", { timeout: 30_000 }, async (t) => {
  const pi = await startPi(t);
  // Prints "term" at SIGTERM and runs on.
  const command = "trap 'echo term' TERM; echo ready; while :; do sleep 0.1; done";
  const { text, isError } = await pi.callTool("job_start", { command, label: "Outlive SIGTERM" });
  assert.equal(isError, false, text);
  const path = toOutputPath(text);
  await waitUntil(() => readFileSync(path, "utf8") === "ready\n");

  // The first SIGTERM starts the session's end, which sends the job SIGTERM; a second one makes pi exit at once.
  pi.sendSignal("SIGTERM");
  await waitUntil(() => readFileSync(path, "utf8").endsWith("\nterm\n")); // After bash's "Terminated" line
  pi.sendSignal("SIGTERM");
  assert.equal(await pi.quit(), 143);
  // Its processes are gone once reaped, a moment after SIGKILL.
  const pid = toPid(text);
  await waitUntil(() => {
    try {
      assertGone(pid);
      return true;
    } catch {
      return false;
    }
  });
});
