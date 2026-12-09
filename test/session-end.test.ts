/*
 * Checks that every job stops with its session: when a new session replaces it, and when pi quits. Also checks that
 * jobs stop when pi exits without waiting for the session's end, and that the agent is told which jobs stopped when
 * the session opens again, with failed calls in the session changing neither that nor the job IDs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { assertGone, startPi, toOutputPath, toPid, TRAP, waitUntil, type Event } from "./helper.ts";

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
    assert.ok(elapsedMs >= 5_000 && elapsedMs < 9_000, `${elapsedMs} ms`);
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
    assert.ok(elapsedMs >= 5_000 && elapsedMs < 7_000, `${elapsedMs} ms`);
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

test("a reopened session tells the agent once which jobs its end stopped", { timeout: 60_000 }, async (t) => {
  const pi = await startPi(t, { saveSession: true });
  const start = async (command: string, label: string): Promise<string> => {
    const { text, isError } = await pi.callTool("job_start", { command, label });
    assert.equal(isError, false, text);
    return text;
  };
  // The agent sees job 1 end in its end message, and job 2 in job_stop's result; job 3 runs until the session ends.
  await start("true", "End on its own");
  await pi.waitForEnd(1);
  await start("sleep 600", "End while job_stop waits");
  assert.match((await pi.callTool("job_stop", { id: 2 })).text, /^Status: exited SIGTERM$/mu);
  await start("sleep 600", "Run until the end");
  // Pi stores failed calls with empty details, which name no job. The failed job_start comes last, so that no later
  // entry hides it.
  assert.equal((await pi.callTool("job_stop", { id: 9 })).isError, true);
  assert.equal((await pi.callTool("job_start", { command: "true" })).isError, true);

  const sessionPath = (await pi.send({ type: "get_state" })).data.sessionFile;
  /**
   * Ends the session and opens it again, as a host that closes idle sessions does. Resolves with the events of the
   * reopening.
   */
  const reopen = async (): Promise<Event[]> => {
    assert.equal((await pi.send({ type: "new_session" })).success, true);
    const fromIndex = pi.events.length;
    assert.equal((await pi.send({ type: "switch_session", sessionPath })).success, true);
    return pi.events.slice(fromIndex);
  };
  const isNotice = (event: Readonly<Event>): boolean =>
    event.type === "message_end" && event.message.customType === "background-jobs-stopped";
  const isNotification = (event: Readonly<Event>): boolean => event.method === "notify";

  const firstEvents = await reopen();
  const notices = firstEvents.filter(isNotice);
  assert.equal(notices.length, 1);
  assert.equal(
    notices[0]?.message.content,
    "<job-notification>\nBackground jobs stopped when the session ended, unless they had ended before: 3. " +
      "Their output files may be gone.\n</job-notification>",
  );
  assert.equal(notices[0]?.message.display, false);
  const notifications = firstEvents.filter(isNotification);
  assert.deepEqual(
    notifications.map(({ message, notifyType }) => ({ message, notifyType })),
    [{ message: "Background jobs stopped when the session ended: 3", notifyType: "warning" }],
  );

  // The notice is in the context the next prompt sends to the model, just before it.
  await pi.prompt("Next prompt");
  const { messages } = (await pi.send({ type: "get_messages" })).data;
  const promptIndex = messages.findLastIndex((message: Readonly<Event>) => message.role === "user");
  assert.equal(messages[promptIndex - 1]?.customType, "background-jobs-stopped");

  // A new job goes on from the highest ID; it ends before the session does.
  assert.match(await start("true", "Start after reopening"), /^Started job 4 /u);
  await pi.waitForEnd(4);

  // Reopened again: job 3 has been reported, and job 4 ended in the session.
  const secondEvents = await reopen();
  assert.deepEqual(secondEvents.filter(isNotice), []);
  assert.deepEqual(secondEvents.filter(isNotification), []);
  assert.equal(pi.stderr, "");
  assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
});

test("failed job_start and job_stop calls change neither job IDs nor the notice", { timeout: 60_000 }, async (t) => {
  const pi = await startPi(t, { saveSession: true });
  // Pi gives every failed call empty details: a call its schema rejects, and one whose tool throws.
  assert.equal((await pi.callTool("job_stop", { id: 9 })).isError, true);
  assert.equal((await pi.callTool("job_start", { command: "true" })).isError, true);
  assert.equal((await pi.callTool("job_start", { command: "true", label: "Zero timeout", timeout: 0 })).isError, true);
  const { text, isError } = await pi.callTool("job_start", { command: "sleep 600", label: "Run until the end" });
  assert.equal(isError, false, text);
  assert.match(text, /^Started job 1 /u);

  const sessionPath = (await pi.send({ type: "get_state" })).data.sessionFile;
  assert.equal((await pi.send({ type: "new_session" })).success, true);
  const fromIndex = pi.events.length;
  assert.equal((await pi.send({ type: "switch_session", sessionPath })).success, true);
  const notices = pi.events
    .slice(fromIndex)
    .filter((event) => event.type === "message_end" && event.message.customType === "background-jobs-stopped");
  assert.deepEqual(
    notices.map((event) => event.message.content),
    [
      "<job-notification>\nBackground jobs stopped when the session ended, unless they had ended before: 1. " +
        "Their output files may be gone.\n</job-notification>",
    ],
  );

  const restarted = await pi.callTool("job_start", { command: "true", label: "Start after reopening" });
  assert.match(restarted.text, /^Started job 2 /u);
  await pi.waitForEnd(2);
  assert.equal(pi.stderr, "");
  assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
});
