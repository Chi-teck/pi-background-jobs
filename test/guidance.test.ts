/*
 * Checks what steers the model to job_start: the system prompt, the tools' descriptions, and the hook that makes
 * bash refuse a command with a trailing &.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { startPi, type Event } from "./helper.ts";

/**
 * The lines of the job tools in the system prompt's tool list, word for word.
 */
const TOOL_LINES = [
  "- job_start: Run a command as a background job (servers, watchers, long scripts and tests)",
  "- job_stop: Stop a background job",
  "- job_list: List this session's background jobs",
  "- job_view: Show a background job's status and the end of its output",
];

/**
 * The advice on when to start a job in job_start's description, word for word.
 */
const CHOOSING =
  "Use it instead of bash for commands that run until stopped, such as servers and watchers, " +
  "or that may take more than about a minute; never leave a process running after a bash call " +
  "(a trailing `&`, `nohup`, `disown`).";

/**
 * The reason the bash hook gives, word for word.
 */
const REASON =
  "A trailing & leaves a process that nothing tracks or stops. Use job_start for " +
  "a command that keeps running, or remove the & to run it in the foreground.";

/**
 * The advice on waiting for a job in job_start's description, word for word.
 */
const WAITING =
  "When it ends, you get a <job-notification> message with its status and the end of its " +
  "output: do not sleep or poll job_view to wait for it, but go on with other work or end " +
  "your turn. A server never ends: to see that it is ready, check job_view or send it a " +
  "request.";

/**
 * The advice on waiting and on SIGKILL in job_stop's description, word for word.
 */
const STOPPING =
  "If it is still running, you get a <job-notification> message when it ends. Send SIGKILL " +
  "only to a job that did not end after SIGTERM or SIGINT.";

test(
  "the system prompt points the model to job_start, and bash refuses a trailing &",
  { timeout: 30_000 },
  async (t) => {
    const pi = await startPi(t);

    // Only the end of the whole command counts.
    for (const command of ["npm run dev &", "nohup cmd >log 2>&1 &", "sleep 0.1 &\n"]) {
      const result = await pi.callTool("bash", { command });
      assert.deepEqual(result, { text: REASON, isError: true }, command);
    }
    const allowedCommands: [string, string][] = [
      ["true && echo b", "b\n"],
      ["echo x 2>&1", "x\n"],
      ["sleep 0.1 & wait", "(no output)"], // pi's bash text for an empty output
      ['echo "a&b"', "a&b\n"],
      ["echo \\&", "&\n"],
    ];
    for (const [command, text] of allowedCommands) {
      const result = await pi.callTool("bash", { command });
      assert.deepEqual(result, { text, isError: false }, command);
    }
    // The user's own ! commands, RPC bash here, do not go through tool_call. The output comes from the
    // foreground echo, so it does not depend on when the background part runs.
    const userResponse = await pi.send({ type: "bash", command: "echo ok; true &" });
    assert.equal(userResponse.success, true, userResponse.error);
    assert.equal(userResponse.data.output, "ok\n");

    // pi keeps the system prompt as system messages: the first one declares it, later ones replace
    // sections by name.
    const { data } = await pi.send({ type: "get_messages" });
    const sections: Record<string, string | null> = {};
    for (const message of data.messages) {
      if (message.role === "system") {
        Object.assign(sections, message.sections);
      }
    }
    const toSectionLines = (name: string): string[] => sections[name]?.split("\n") ?? [];
    const toolLines = toSectionLines("tools");
    for (const line of TOOL_LINES) {
      assert.ok(toolLines.includes(line), String(sections.tools));
    }

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);

test(
  "job_start's and job_stop's descriptions tell the model when to start a job and how to wait " +
    "for one, also with a custom system prompt",
  { timeout: 30_000 },
  async (t) => {
    const pi = await startPi(t, { args: ["--system-prompt", "Custom prompt."] });
    await pi.prompt("hello"); // pi declares the system prompt and the tools at the first run

    const { data } = await pi.send({ type: "get_messages" });
    const systemMessages: Event[] = data.messages.filter(
      (message: Readonly<Event>) => message.role === "system",
    );
    // The custom prompt replaces the default one, with the tools' snippets; the tools' descriptions
    // still reach the model.
    const promptJson = JSON.stringify(
      systemMessages.map(({ content, sections }) => ({ content, sections })),
    );
    const isCustom = promptJson.includes("Custom prompt.") && !promptJson.includes("job_start");
    assert.ok(isCustom, promptJson);
    const tools: Event[] = systemMessages.flatMap((message) => message.toolsAdded ?? []);
    const startDescription = tools.find((tool) => tool.name === "job_start")?.description;
    assert.ok(startDescription?.includes(CHOOSING), startDescription);
    assert.ok(startDescription?.includes(WAITING), startDescription);
    const stopDescription = tools.find((tool) => tool.name === "job_stop")?.description;
    assert.ok(stopDescription?.includes(STOPPING), stopDescription);

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);
