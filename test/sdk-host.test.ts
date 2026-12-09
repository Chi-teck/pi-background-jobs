/*
 * Checks the extension in a program that hosts many sessions in one process through pi's SDK, such as a chat bot.
 * A session adds its exit handler with its first job, so sessions without jobs never make Node warn of a leak.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";

import backgroundJobs from "../background-jobs.ts";
import { createFakeProvider } from "./fake-model.ts";
import { toOutputPath } from "./helper.ts";

test("only a session with jobs adds an exit handler", { timeout: 60_000 }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-jobs-test-")));
  const outputDirs: string[] = [];
  const sessions: AgentSession[] = [];
  /**
   * Ends every open session, as a host does.
   */
  const closeSessions = async (): Promise<void> => {
    for (let session = sessions.pop(); session; session = sessions.pop()) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  };
  t.after(async () => {
    await closeSessions();
    for (const path of [dir, ...outputDirs]) {
      rmSync(path, { recursive: true, force: true });
    }
  });
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const faux = createFakeProvider();
  // Shared by every session, as in a host. In memory, as otherwise pi writes to the agent directory in the background,
  // even after a test that fails at once has deleted it.
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });

  /**
   * Opens a session with the extension, as a host does.
   */
  const openSession = async (): Promise<AgentSession> => {
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      extensionFactories: [
        (pi) => {
          pi.registerProvider(faux.provider);
        },
        backgroundJobs,
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      settingsManager: SettingsManager.inMemory(),
      sessionManager: SessionManager.inMemory(),
      modelRuntime,
      model: faux.getModel(),
    });
    await session.bindExtensions({});
    return session;
  };
  /**
   * Starts a job in `session`.
   */
  const startJob = async (session: AgentSession): Promise<void> => {
    await session.prompt(JSON.stringify({ tool: "job_start", args: { command: "sleep 600", label: "Sleep" } }));
    const result = session.messages.findLast((message) => message.role === "toolResult");
    assert.ok(result?.role === "toolResult");
    const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    assert.equal(result.isError, false, text);
    outputDirs.push(dirname(toOutputPath(text)));
  };

  // One more session than Node's default limit of 10 listeners.
  const listenerCount = process.listenerCount("exit");
  for (let i = 0; i < 11; i++) {
    sessions.push(await openSession());
  }
  assert.equal(process.listenerCount("exit"), listenerCount);

  // The first job adds the handler, a second one does not.
  const [jobSession] = sessions;
  assert.ok(jobSession);
  await startJob(jobSession);
  assert.equal(process.listenerCount("exit"), listenerCount + 1);
  await startJob(jobSession);
  assert.equal(process.listenerCount("exit"), listenerCount + 1);

  // The session's end removes it.
  await closeSessions();
  assert.equal(process.listenerCount("exit"), listenerCount);
});
