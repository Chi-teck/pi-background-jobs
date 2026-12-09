/*
 * Starts pi in RPC mode with the extension and the fake model of fake-model.ts, in a temporary folder of its
 * own, and collects the JSON records pi writes to stdout. Also holds the small helpers several test files use:
 * reading a tool's text, waiting for a condition and checking a job's process group.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * A JSON record pi writes to stdout: an event, or the response to a command.
 */
// pi's records have many shapes and the tests read them deeply: typing each would cost more than it catches.
export type Event = Record<string, any>;

/**
 * What a tool call returned: the result's text, and whether it is an error.
 */
export type CallToolResult = { text: string; isError: boolean };

/**
 * A pi that startPi started, and the means to drive it.
 */
export type PiProcess = {
  /**
   * The run's temporary folder.
   */
  dir: string;
  /**
   * The records pi has written so far, in order.
   */
  events: readonly Event[];
  /**
   * What pi has written to stderr so far.
   */
  readonly stderr: string;
  /**
   * Sends an RPC command and resolves with its response.
   */
  send(command: object): Promise<Event>;
  /**
   * Sends a prompt to the idle agent and resolves with the events until the agent has settled.
   */
  prompt(message: string): Promise<Event[]>;
  /**
   * Makes the fake model call a tool and resolves with the result.
   */
  callTool(name: string, args: object): Promise<CallToolResult>;
  /**
   * Resolves with the first matching event at index `fromIndex` or later; rejects once pi has exited, or after
   * 15 s.
   */
  waitFor(match: (event: Event) => boolean, fromIndex?: number): Promise<Event>;
  /**
   * Resolves with job `id`'s end message once the agent has settled after it. The message starts a run of its
   * own or joins the one in progress, and a prompt sent before that run ends would fail.
   */
  waitForEnd(id: number): Promise<Event>;
  /**
   * Closes stdin, as a quitting client does, and resolves with pi's exit code once it has exited; rejects if pi
   * still runs after 15 s.
   */
  quit(): Promise<number | null>;
  /**
   * Sends `signal` to pi.
   */
  sendSignal(signal: NodeJS.Signals): void;
};

/**
 * The project's folder: the extension pi loads.
 */
const ROOT_DIR = join(import.meta.dirname, "..");

/**
 * Starts pi and resolves once it answers. The `settings` option goes to settings.json in the run's agent directory,
 * `env` adds variables pi inherits, `args` adds arguments for pi, and `saveSession` keeps the session in a file under
 * `sessions` rather than only in memory. When the test ends, pi gets SIGKILL if it still runs, and the run's folder is
 * deleted.
 */
export async function startPi(
  t: TestContext,
  options: {
    readonly settings?: object;
    readonly env?: Readonly<Record<string, string>>;
    readonly args?: readonly string[];
    readonly saveSession?: boolean;
  } = {},
): Promise<PiProcess> {
  // HOME is `home`, the agent directory `agent`, sessions go to `sessions`, TMPDIR is `tmp` and pi runs in
  // `work`. The folder goes through realpath, so that the paths match what pi sees (on macOS, /var is a link).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-jobs-test-")));
  for (const name of ["home", "agent", "sessions", "tmp", "work"]) {
    mkdirSync(join(dir, name));
  }
  if (options.settings) {
    writeFileSync(join(dir, "agent", "settings.json"), JSON.stringify(options.settings));
  }
  const args = ["--mode", "rpc", "--provider", "faux", "--model", "faux-1"];
  if (!options.saveSession) {
    args.push("--no-session");
  }
  const extensions = ["-e", join(ROOT_DIR, "test", "fake-model.ts"), "-e", ROOT_DIR];
  const piPath = process.env.PI_BIN || "pi";
  const child = spawn(piPath, [...args, ...(options.args ?? []), ...extensions], {
    cwd: join(dir, "work"),
    env: {
      ...process.env,
      ...options.env,
      // Under `npm test`, PATH starts with node_modules/.bin, which holds pi's npm build; run the pi the user runs.
      PATH: process.env.PATH?.split(delimiter)
        .filter((entry) => !entry.endsWith("/node_modules/.bin"))
        .join(delimiter),
      HOME: join(dir, "home"),
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"),
      TMPDIR: join(dir, "tmp"),
      PI_OFFLINE: "1",
    },
  });
  const events: Event[] = [];
  let stderr = "";
  let buffer = "";
  let exitCode: number | null | undefined; // Undefined while pi runs
  // Such as a wrong PI_BIN.
  child.on("error", (error) => {
    stderr += `${error.message}\n`;
  });
  // pi has exited; waitFor says so.
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    // Split on \n only: readline would also split at a U+2028 inside a string.
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      events.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  const closePromise = new Promise<void>((resolve) => {
    child.on("close", (code) => {
      exitCode = code;
      resolve();
    });
  });
  /**
   * Sends pi SIGKILL if it still runs and deletes the run's folder: when the test ends, or when the test process exits,
   * as `bun test` skips t.after for a test that times out.
   */
  const cleanUp = (): void => {
    if (exitCode === undefined) {
      child.kill("SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  };
  process.once("exit", cleanUp);
  t.after(async () => {
    if (exitCode === undefined) {
      child.kill("SIGKILL");
    }
    await closePromise;
    process.off("exit", cleanUp);
    cleanUp();
  });

  const waitFor = async (match: (event: Event) => boolean, fromIndex = 0): Promise<Event> => {
    for (const deadlineMs = Date.now() + 15_000; ; await sleep(20)) {
      const event = events.slice(fromIndex).find(match);
      if (event) {
        return event;
      }
      if (exitCode !== undefined) {
        throw new Error(`pi exited (${exitCode}) before the event; stderr:\n${stderr}`);
      }
      if (Date.now() > deadlineMs) {
        throw new Error(`no matching event after 15 s; stderr:\n${stderr}`);
      }
    }
  };
  let requestCount = 0;
  const send = async (command: object): Promise<Event> => {
    const id = `test-${++requestCount}`;
    const fromIndex = events.length;
    child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    return await waitFor((event) => event.type === "response" && event.id === id, fromIndex);
  };
  const prompt = async (message: string): Promise<Event[]> => {
    const fromIndex = events.length;
    const response = await send({ type: "prompt", message });
    if (!response.success) {
      throw new Error(`prompt failed: ${response.error}`);
    }
    await waitFor((event) => event.type === "agent_settled", fromIndex);
    return events.slice(fromIndex);
  };
  const callTool = async (name: string, args: object): Promise<CallToolResult> => {
    const runEvents = await prompt(JSON.stringify({ tool: name, args }));
    const endEvent = runEvents.find((event) => event.type === "tool_execution_end");
    if (!endEvent) {
      throw new Error(`no ${name} result; stderr:\n${stderr}`);
    }
    const text = endEvent.result.content.map((block: Readonly<Event>) => block.text ?? "").join("");
    return { text, isError: endEvent.isError as boolean };
  };
  const quit = async (): Promise<number | null> => {
    child.stdin.end();
    for (const deadlineMs = Date.now() + 15_000; exitCode === undefined; await sleep(20)) {
      if (Date.now() > deadlineMs) {
        throw new Error(`pi still running 15 s after stdin closed; stderr:\n${stderr}`);
      }
    }
    return exitCode;
  };
  const waitForEnd = async (id: number): Promise<Event> => {
    const endEvent = await waitFor(
      (event) =>
        event.type === "message_end" &&
        event.message.customType === "background-job" &&
        event.message.details?.id === id,
    );
    await waitFor((event) => event.type === "agent_settled", events.indexOf(endEvent));
    return endEvent.message;
  };
  const sendSignal = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };

  await send({ type: "get_state" });
  return {
    dir,
    events,
    get stderr(): string {
      return stderr;
    },
    send,
    prompt,
    callTool,
    waitFor,
    waitForEnd,
    quit,
    sendSignal,
  };
}

/**
 * A command that ignores SIGTERM; it prints "ready" once the trap is set.
 */
export const TRAP = "trap '' TERM; echo ready; sleep 600";

/**
 * The path in the `Output file:` line of a tool's text.
 */
export const toOutputPath = (text: string): string => {
  const path = /Output file: (.+)/u.exec(text)?.[1];
  assert.ok(path, text);
  return path;
};

/**
 * The PID in job_start's result, which is also the job's process group ID.
 */
export const toPid = (text: string): number => {
  const pid = Number(/^Started job \d+ \(PID (\d+)\)/u.exec(text)?.[1]);
  assert.ok(pid > 1, text);
  return pid;
};

/**
 * Replaces the duration in `text` with `Duration: Ns`, so that the text does not depend on timing.
 */
export const maskDuration = (text: string): string =>
  text.replace(/^Duration: \d+s$/mu, "Duration: Ns");

/**
 * The end message for a job whose fields and output are `jobText`, as the agent gets it.
 */
export const toEndMessage = (jobText: string): string =>
  `<job-notification>\nBackground job ended.\n${jobText}\n</job-notification>`;

/**
 * Polls until `check` holds, so that nothing depends on timing. Rejects after 10 s.
 */
export const waitUntil = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  for (const deadlineMs = Date.now() + 10_000; !(await check()); await sleep(20)) {
    if (Date.now() > deadlineMs) {
      throw new Error("the condition did not hold after 10 s");
    }
  }
};

/**
 * Asserts that the process group `pid` is gone. Signal 0 tells whether it is still there, without signalling it.
 */
export const assertGone = (pid: number): void => {
  assert.throws(
    () => {
      process.kill(-pid, 0);
    },
    { code: "ESRCH" },
  );
};
