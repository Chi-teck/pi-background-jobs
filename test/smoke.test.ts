import assert from "node:assert/strict";
import { test } from "node:test";
import { startPi } from "./helper.ts";

test("pi loads the extension, runs the fake model and bash, and quits", async (t) => {
	const pi = await startPi(t);

	const hello = await pi.prompt("hello");
	const reply = hello.find((e) => e.type === "message_end" && e.message.role === "assistant");
	assert.equal(reply?.message.content[0].text, "faux saw user: hello");

	const command = 'printf "%s\\n" "$HOME" "$TMPDIR" "$PWD"';
	const ok = await pi.tool("bash", { command });
	assert.deepEqual(pi.events.find((e) => e.type === "tool_execution_start")?.args, { command });
	assert.equal(ok.isError, false);
	assert.equal(ok.text, `${pi.dir}/home\n${pi.dir}/tmp\n${pi.dir}/work\n`);

	const failed = await pi.tool("bash", { command: "echo failing; exit 3" });
	assert.equal(failed.isError, true);
	assert.match(failed.text, /^failing\n[\s\S]*\b3\b/);

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});

test("pi reads settings from the test's agent directory", async (t) => {
	const pi = await startPi(t, { settings: { shellCommandPrefix: "export SMOKE=from-prefix" } });
	assert.equal((await pi.tool("bash", { command: "echo $SMOKE" })).text, "from-prefix\n");
	assert.equal(await pi.quit(), 0);
});
