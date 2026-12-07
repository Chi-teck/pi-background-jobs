import assert from "node:assert/strict";
import { test } from "node:test";
import { startPi } from "./helper.ts";

// job_start's prompt snippet and guidelines, and the reason the bash hook gives, word for word.
const SNIPPET = "Run a command as a background job (servers, watchers, long scripts and tests)";
const GUIDELINES = [
	"Use job_start for commands that run until stopped, such as dev servers and watchers, " +
		"or that may take more than about a minute, such as long scripts, builds and test runs. " +
		"Use bash for shorter commands.",
	"Never leave a process running after a bash call (a trailing `&`, `nohup`, `disown`): " +
		"nothing tracks or stops it. Use job_start instead.",
	"Before starting a server with job_start, check job_list for one that is already running.",
];
const REASON =
	"A trailing & leaves a process that nothing tracks or stops. Use job_start for " +
	"a command that keeps running, or remove the & to run it in the foreground.";

test("the system prompt points the model to job_start, and bash refuses a trailing &", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);

	// Only the end of the whole command counts.
	for (const command of ["npm run dev &", "nohup cmd >log 2>&1 &", "sleep 0.1 &\n"]) {
		assert.deepEqual(await pi.tool("bash", { command }), { text: REASON, isError: true }, command);
	}
	const allowed: [string, string][] = [
		["true && echo b", "b\n"],
		["echo x 2>&1", "x\n"],
		["sleep 0.1 & wait", "(no output)"], // pi's bash text for an empty output
		['echo "a&b"', "a&b\n"],
		["echo \\&", "&\n"],
	];
	for (const [command, text] of allowed) {
		assert.deepEqual(await pi.tool("bash", { command }), { text, isError: false }, command);
	}
	// The user's own ! commands, RPC bash here, do not go through tool_call. The output comes from the
	// foreground echo, so it does not depend on when the background part runs.
	const user = await pi.send({ type: "bash", command: "echo ok; true &" });
	assert.equal(user.success, true, user.error);
	assert.equal(user.data.output, "ok\n");

	// pi keeps the system prompt as system messages: the first one declares it, later ones replace sections by name.
	const { data } = await pi.send({ type: "get_messages" });
	const sections: Record<string, string | null> = {};
	for (const message of data.messages) if (message.role === "system") Object.assign(sections, message.sections);
	const lines = (name: string) => sections[name]?.split("\n") ?? [];
	assert.ok(lines("tools").includes(`- job_start: ${SNIPPET}`), String(sections.tools));
	for (const guideline of GUIDELINES) assert.ok(lines("rules").includes(`- ${guideline}`), String(sections.rules));

	assert.equal(await pi.quit(), 0);
	assert.equal(pi.stderr(), "");
	assert.deepEqual(pi.events.filter((e) => e.type === "extension_error"), []);
});
