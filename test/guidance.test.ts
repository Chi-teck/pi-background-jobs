/*
 * Checks what steers the model to job_start: the system prompt, the tools' descriptions, and the hook that makes
 * bash refuse a command with a trailing &.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { startPi, type Event } from "./helper.ts";

/**
 * job_start's prompt snippet, word for word.
 */
const SNIPPET = "Run a command as a background job (servers, watchers, long scripts and tests)";

/**
 * job_start's prompt guidelines, word for word.
 */
const GUIDELINES = [
  "Use job_start for commands that run until stopped, such as development servers and watchers, " +
    "or that may take more than about a minute, such as long scripts, builds and test runs. " +
    "Use bash for shorter commands.",
  "Never leave a process running after a bash call (a trailing `&`, `nohup`, `disown`): " +
    "nothing tracks or stops it. Use job_start instead.",
  "Before starting a server with job_start, check job_list for one that is already running.",
];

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
  "You get a message when it ends. Do not sleep or poll job_view to wait for it: go on with " +
  "other work, or end your turn if there is nothing else to do. A server never ends: to see " +
  "that it is ready, check job_view or send it a request.";

/**
 * The advice on SIGKILL and on waiting in job_stop's description, word for word.
 */
const STOPPING =
  "No other signal follows on its own. A job still running or stopping when this returns is " +
  "either shutting down or ignoring the signal: you get a message when it ends, but a job that " +
  "ignores the signal ends only at SIGKILL. Send SIGKILL only to a job that did not end after " +
  "SIGTERM or SIGINT. Do not poll job_view to wait for a job.";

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
    assert.ok(toolLines.includes(`- job_start: ${SNIPPET}`), String(sections.tools));
    for (const guideline of GUIDELINES) {
      assert.ok(toSectionLines("rules").includes(`- ${guideline}`), String(sections.rules));
    }

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);

test(
  "job_start's and job_stop's descriptions tell the model how to wait for a job, " +
    "also with a custom system prompt",
  { timeout: 30_000 },
  async (t) => {
    const pi = await startPi(t, { args: ["--system-prompt", "Custom prompt."] });
    await pi.prompt("hello"); // pi declares the system prompt and the tools at the first run

    const { data } = await pi.send({ type: "get_messages" });
    const systemMessages: Event[] = data.messages.filter(
      (message: Readonly<Event>) => message.role === "system",
    );
    // The custom prompt replaces the default one, with the tools' snippets and guidelines; the tools'
    // descriptions still reach the model.
    const promptJson = JSON.stringify(
      systemMessages.map(({ content, sections }) => ({ content, sections })),
    );
    const isCustom = promptJson.includes("Custom prompt.") && !promptJson.includes("job_start");
    assert.ok(isCustom, promptJson);
    const tools: Event[] = systemMessages.flatMap((message) => message.toolsAdded ?? []);
    const startDescription = tools.find((tool) => tool.name === "job_start")?.description;
    assert.ok(startDescription?.includes(WAITING), startDescription);
    const stopDescription = tools.find((tool) => tool.name === "job_stop")?.description;
    assert.ok(stopDescription?.includes(STOPPING), stopDescription);

    assert.equal(await pi.quit(), 0);
    assert.equal(pi.stderr, "");
    assert.deepEqual(pi.events.filter((event) => event.type === "extension_error"), []);
  },
);
