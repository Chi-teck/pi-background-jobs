/*
 * Checks the test setup itself: pi starts with the extension and the fake model, runs bash, reads the run's
 * settings and quits.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { startPi } from "./helper.ts";

test("pi loads the extension, runs the fake model and bash, and quits", async (t) => {
  const pi = await startPi(t);

  const helloEvents = await pi.prompt("hello");
  const reply = helloEvents.find(
    (event) => event.type === "message_end" && event.message.role === "assistant",
  );
  assert.equal(reply?.message.content[0].text, "faux saw user: hello");

  const command = 'printf "%s\\n" "$HOME" "$TMPDIR" "$PWD"';
  const okResult = await pi.callTool("bash", { command });
  const startEvent = pi.events.find((event) => event.type === "tool_execution_start");
  assert.deepEqual(startEvent?.args, { command });
  assert.equal(okResult.isError, false);
  assert.equal(okResult.text, `${pi.dir}/home\n${pi.dir}/tmp\n${pi.dir}/work\n`);

  const failResult = await pi.callTool("bash", { command: "echo failing; exit 3" });
  assert.equal(failResult.isError, true);
  assert.match(failResult.text, /^failing\n[\s\S]*\b3\b/u);

  assert.equal(await pi.quit(), 0);
  assert.equal(pi.stderr, "");
  assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
});

test("pi reads settings from the test's agent directory", async (t) => {
  const pi = await startPi(t, { settings: { shellCommandPrefix: "export SMOKE=from-prefix" } });
  assert.equal((await pi.callTool("bash", { command: "echo $SMOKE" })).text, "from-prefix\n");
  assert.equal(await pi.quit(), 0);
});
