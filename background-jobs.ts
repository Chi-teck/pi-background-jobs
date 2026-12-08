/*
 * A pi extension that runs shell commands as background jobs, so that the agent can go on working while they run.
 *
 * The job_start tool runs a command in a process group of its own, with its output in a file; job_stop, job_list
 * and job_view act on the session's jobs. The agent gets a message when a job ends, and every job stops with the
 * session.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  formatSize,
  getShellConfig,
  isToolCallEventType,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

/**
 * A job of this session, from its start until the session ends.
 */
type Job = {
  id: number;
  label: string;
  command: string;
  /**
   * The process group ID: `child.pid` from the spawn, as the shell leads its own group.
   */
  pgid: number;
  outputPath: string;
  /**
   * The job's status: "running" until the first event that ends the job, such as "exited 1".
   */
  status: string;
  startedAtMs: number;
  endedAtMs?: number;
  /**
   * The shell's exit code; null when a signal ended it.
   */
  exitCode?: number | null;
  /**
   * Stops the job at its timeout.
   */
  timeoutTimer?: NodeJS.Timeout;
  /**
   * Checks the output file's size every 250 ms.
   */
  sizeTimer?: NodeJS.Timeout;
  /**
   * The job's one stop, shared by every request.
   */
  stopPromise?: Promise<void>;
  /**
   * When the stop sends SIGKILL; unset while it only waits for the group to go.
   */
  forceStopAtMs?: number;
  /**
   * Whether job_stop sent the job a signal: when its shell exits, the extension sends nothing more.
   */
  signalled: boolean;
  /**
   * Whether the group was seen gone, or counted as gone when a stop gave up: never signal it again.
   */
  gone?: boolean;
  /**
   * Whether the stop gave up: the group was still there 2 s after SIGKILL.
   */
  gaveUp?: boolean;
  /**
   * The number of job_stop calls waiting for the job to end: while one waits, the end sends no message.
   */
  waiterCount: number;
};

/**
 * The `details` of the end message. pi stores it in the session, so a later version must still read it.
 */
type EndDetails = {
  id: number;
  label: string;
  command: string;
  status: string;
  exitCode: number | null;
  durationMs: number;
  outputPath: string;
  /**
   * Whether job_stop sent the job a signal; missing in sessions from before it.
   */
  signalled?: boolean;
};

/**
 * What readOutput reads from an output file.
 */
type ReadOutputResult = {
  sizeBytes: number;
  lineCount: number;
  /**
   * The last whole lines, cleaned.
   */
  lines: string[];
  /**
   * Whether earlier lines were left out.
   */
  cut: boolean;
};

/**
 * The size of an output file at which its job stops, as in pi's exec: /tmp is often held in RAM.
 */
const OUTPUT_LIMIT_BYTES = 256 * 1024 * 1024;

/**
 * The variables pi's bash sets. A job inherits them when pi was started from another pi's bash.
 */
const PI_VARIABLES = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
] as const;

/**
 * The warning that starts the text of a job whose stop gave up.
 */
const GAVE_UP_WARNING =
  "Some of the job's processes may still be running: " +
  "its process group was still there 2 s after SIGKILL.";

/**
 * A tool result that shows `text` to the model.
 */
const toToolResult = (text: string): AgentToolResult<undefined> => ({
  content: [{ type: "text", text }],
  details: undefined,
});

/**
 * A duration as the tools show it, such as `45s`, `2m 5s` or `1h 3m`: rounded down, in two parts at most.
 */
const formatDuration = (durationMs: number): string => {
  const seconds = Math.floor(durationMs / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 60 * 60) {
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }
  return `${Math.floor(seconds / (60 * 60))}h ${Math.floor((seconds % (60 * 60)) / 60)}m`;
};

/**
 * Returns `text` as a terminal would show it: without ANSI escape sequences, each line cut to the text after its
 * last \r, and without other control characters but newlines.
 */
const toPlainText = (text: string): string =>
  text
    .replace(
      /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -\/]*[0-~]/gu,
      "",
    )
    .split("\n")
    .map((line) => line.split("\r").filter(Boolean).pop() ?? "")
    .join("\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");

/**
 * Reads a job's output file: its size, its number of lines, and its last whole lines that fit in `maxBytes`, at
 * most `maxLines` of them, cleaned. A last line without a newline counts too; a last line longer than `maxBytes`
 * leaves no lines to show. Throws when the file cannot be read.
 */
const readOutput = (path: string, maxBytes: number, maxLines: number): ReadOutputResult => {
  const fd = openSync(path, "r");
  try {
    // A running job's file grows: everything below stops at this size.
    const sizeBytes = fstatSync(fd).size;
    const tailStart = Math.max(0, sizeBytes - maxBytes);
    // Reading one byte more shows whether the first line is cut: if so, it is dropped.
    const extraBytes = tailStart > 0 ? 1 : 0;
    const tail = Buffer.alloc(sizeBytes - tailStart + extraBytes);
    let data = tail.subarray(0, readSync(fd, tail, 0, tail.length, tailStart - extraBytes));
    let lineCount = sizeBytes > 0 && data[data.length - 1] !== 10 ? 1 : 0;
    // A plain loop: indexOf is many times slower on short lines, such as the 134 million lines of `yes` at the limit.
    const buffer = Buffer.alloc(Math.min(sizeBytes, 1024 * 1024));
    let position = 0;
    let readBytes = 1;
    while (position < sizeBytes && readBytes > 0) {
      const chunkBytes = Math.min(buffer.length, sizeBytes - position);
      readBytes = readSync(fd, buffer, 0, chunkBytes, position);
      for (let i = 0; i < readBytes; i++) {
        if (buffer[i] === 10) {
          lineCount++;
        }
      }
      position += readBytes;
    }
    if (extraBytes > 0) {
      // Drop the cut first line, and with it the extra byte; nothing is left when it is the only line.
      const newlineIndex = data.indexOf(10);
      data = data.subarray(newlineIndex >= 0 ? newlineIndex + 1 : data.length);
    }
    // Without its last newline, so that a cut and an uncut result end alike.
    const text = toPlainText(data.toString()).replace(/\n$/u, "");
    const allLines = data.length ? text.split("\n") : [];
    const lines = allLines.slice(-maxLines);
    const cut = tailStart > 0 || lines.length < allLines.length;
    return { sizeBytes, lineCount, lines, cut };
  } finally {
    closeSync(fd);
  }
};

/**
 * A job's status as the tools show it: `stopping (exited SIGTERM)` while some of its processes are still running
 * after the event that ended it.
 */
const formatStatus = (job: Readonly<Job>): string =>
  job.endedAtMs || job.status === "running" ? job.status : `stopping (${job.status})`;

/**
 * A job's fields, one per line, then the end of its output as readOutput reads it. Never throws: the end message is
 * sent from the child's exit callback, where a throw would crash pi.
 */
const formatJob = (job: Readonly<Job>, maxBytes: number, maxLines: number): string => {
  const durationMs = (job.endedAtMs ?? Date.now()) - job.startedAtMs;
  const fields = [
    ...(job.gaveUp ? [GAVE_UP_WARNING] : []),
    `ID: ${job.id}`,
    `Label: ${job.label}`,
    `Command: ${job.command}`,
    `Status: ${formatStatus(job)}`,
    `Duration: ${formatDuration(durationMs)}`,
    `Output file: ${job.outputPath}`,
  ].join("\n");
  let output: ReadOutputResult;
  try {
    output = readOutput(job.outputPath, maxBytes, maxLines);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `${fields}\nCannot read the output file: ${reason}`;
  }
  const { sizeBytes, lineCount, lines, cut } = output;
  const lineWord = lineCount === 1 ? "line" : "lines";
  const text = `${fields} (${lineCount} ${lineWord}, ${formatSize(sizeBytes)})`;
  // No output, or a last line too long to show.
  if (!lines.length) {
    return text;
  }
  const heading = !cut
    ? "Output:"
    : lines.length === 1
      ? "Output (last line):"
      : `Output (last ${lines.length} lines):`;
  return `${text}\n${heading}\n${lines.join("\n")}`;
};

/**
 * The `code` of a system error, such as `ESRCH`; undefined for any other value.
 */
const toErrorCode = (error: unknown): string | undefined => {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
};

/**
 * Sends `signal` to a job's process group: every signal the extension sends goes through here. Returns whether the
 * group is still there. Never throws, as a throw in a timer or an exit callback would crash pi.
 */
const signalGroup = (job: Job, signal: NodeJS.Signals | 0): boolean => {
  // Once the group is gone, its ID may be reused; a group ID of 0 or 1 would reach pi's own group or every process.
  if (job.gone || job.pgid <= 1) {
    return false;
  }
  try {
    process.kill(-job.pgid, signal);
    return true;
  } catch (error) {
    // EPERM: the group is still there.
    if (toErrorCode(error) !== "ESRCH") {
      return true;
    }
    job.gone = true;
    return false;
  }
};

/**
 * Sets up the extension for one session: the job tools, the end message's renderer and the hooks.
 */
export default function (pi: ExtensionAPI): void {
  const jobs: Job[] = [];
  let outputDir: string | undefined;
  let ctx: ExtensionContext | undefined;
  // Once set, nothing calls pi or ctx: both throw after the session is replaced.
  let closing = false;

  /**
   * Shows the running jobs in pi's status line, or clears it when none runs.
   */
  const updateStatus = (): void => {
    const labels = jobs.filter((job) => !job.endedAtMs).map((job) => job.label);
    const text = labels.length
      ? `jobs: ${labels.length} running: ${labels.join(", ")}`
      : undefined;
    ctx?.ui.setStatus("background-jobs", text);
  };

  /**
   * The job with `id`. Throws, with a message for the model, when the session has no such job.
   */
  const getJob = (id: number): Job => {
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) {
      throw new Error(`No background job with ID ${id}. job_list lists this session's jobs.`);
    }
    return job;
  };

  /**
   * Runs once per job, when its stop is over: then tells the agent, unless the session is ending or a job_stop
   * waiting for the job shows its end.
   */
  const finish = (job: Job): void => {
    if (job.endedAtMs) {
      return;
    }
    job.endedAtMs = Date.now();
    clearTimeout(job.timeoutTimer);
    clearInterval(job.sizeTimer);
    if (closing) {
      return;
    }
    // Nothing awaits a stop that a job's exit, timeout or output limit starts: a throw would be an unhandled
    // rejection, which ends pi on Node.
    try {
      updateStatus();
    } catch (error) {
      console.error("background-jobs: cannot update the status line:", error);
    }
    if (job.waiterCount > 0) {
      return;
    }
    const { id, label, command, status, outputPath } = job;
    const durationMs = job.endedAtMs - job.startedAtMs;
    try {
      pi.sendMessage<EndDetails>(
        {
          customType: "background-job",
          content: `Background job ${id} ended.\n${formatJob(job, 4096, 20)}`,
          display: true,
          details: {
            id,
            label,
            command,
            status,
            exitCode: job.exitCode ?? null,
            durationMs,
            outputPath,
            signalled: job.signalled,
          },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
    } catch (error) {
      console.error(`background-jobs: cannot report the end of job ${id}:`, error);
    }
  };

  /**
   * Sets the job's status to `status` if the job is still running, then stops its process group: SIGTERM, then SIGKILL
   * after 5 s, sent again at each check for 2 s more, as macOS signals a group's members one by one. With
   * `waitOnly`, it sends nothing and waits until the group is gone. A later request joins the stop in progress;
   * one without `waitOnly` starts the SIGTERM if no request has. Runs the finish step at the end.
   */
  const stop = (job: Job, status?: string, waitOnly = false): Promise<void> => {
    // The first event sets the status.
    if (status && job.status === "running") {
      job.status = status;
    }
    if (!waitOnly && job.forceStopAtMs === undefined) {
      job.forceStopAtMs = Date.now() + 5000;
      signalGroup(job, "SIGTERM");
    }
    job.stopPromise ??= (async () => {
      const isForceStopTime = (afterMs: number): boolean =>
        job.forceStopAtMs !== undefined && Date.now() >= job.forceStopAtMs + afterMs;
      let alive = signalGroup(job, 0);
      while (alive && !isForceStopTime(2000)) {
        await sleep(100);
        alive = signalGroup(job, isForceStopTime(0) ? "SIGKILL" : 0);
      }
      if (alive) {
        // Gave up: nothing signals the group again.
        job.gone = job.gaveUp = true;
      }
      finish(job);
    })();
    return job.stopPromise;
  };

  /**
   * Sends SIGKILL to every job at once. For when pi exits without awaiting session_shutdown, as on a second SIGTERM
   * or a crash: an exit handler must be synchronous.
   */
  const forceStopAll = (): void => {
    for (const job of jobs) {
      signalGroup(job, "SIGKILL");
    }
  };

  pi.registerMessageRenderer<EndDetails>("background-job", (message, options, theme) => {
    if (!message.details) {
      // pi falls back to its default box.
      return undefined;
    }
    const { expanded, outputPad, keyText } = options;
    const { id, label, status, durationMs, signalled } = message.details;
    // A job ended by the signal that job_stop sent is not a failure.
    const isFailure = status.startsWith("exited ") && !signalled;
    const color = status === "exited 0" ? "success" : isFailure ? "error" : "warning";
    const duration = formatDuration(durationMs);
    const line = theme.fg(color, `Job ${id} (${label}) ${status} after ${duration}`);
    const hint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
    return new Text(line + (expanded ? `\n${message.content}` : hint), outputPad, 0);
  });

  pi.on("session_start", (_event, sessionCtx) => {
    ctx = sessionCtx;
    process.on("exit", forceStopAll);
  });
  // Every job stops with the session: a new extension instance could not see, stop or report them.
  pi.on("session_shutdown", async () => {
    closing = true;
    for (const job of jobs) {
      clearTimeout(job.timeoutTimer);
      clearInterval(job.sizeTimer);
    }
    await Promise.all(jobs.map((job) => stop(job))); // pi waits for this handler
    process.off("exit", forceStopAll); // Otherwise each /reload would add one
  });

  // A bash command ending in a single & leaves a process that nothing tracks or stops. Only the end of the whole
  // command counts, so `a && b`, `2>&1`, `cmd & wait`, `echo "a&b"` and `echo \&` pass. The user's own ! commands
  // go through user_bash, not tool_call.
  pi.on("tool_call", (event) => {
    if (isToolCallEventType("bash", event) && /(^|[^&\\])&\s*$/u.test(event.input.command)) {
      return {
        block: true,
        reason:
          "A trailing & leaves a process that nothing tracks or stops. Use job_start " +
          "for a command that keeps running, or remove the & to run it in the " +
          "foreground.",
      };
    }
  });

  pi.registerTool({
    name: "job_start",
    label: "job_start",
    description:
      "Start a shell command as a background job and return at once. It runs like bash, " +
      "with stdin from /dev/null; stdout and stderr go to an output file. You get a " +
      "message when it ends. Do not sleep or poll job_view to wait for it: go on with " +
      "other work, or end your turn if there is nothing else to do. A server never ends: " +
      "to see that it is ready, check job_view or send it a request. Running jobs are " +
      "stopped when the session ends.",
    promptSnippet:
      "Run a command as a background job (servers, watchers, long scripts and tests)",
    promptGuidelines: [
      "Use job_start for commands that run until stopped, such as development servers " +
        "and watchers, or that may take more than about a minute, such as long scripts, " +
        "builds and test runs. Use bash for shorter commands.",
      "Never leave a process running after a bash call (a trailing `&`, `nohup`, " +
        "`disown`): nothing tracks or stops it. Use job_start instead.",
      "Before starting a server with job_start, check job_list for one that is already " +
        "running.",
    ],
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run" }),
      label: Type.String({ description: "Short label for the job" }),
      timeout: Type.Optional(
        Type.Number({
          description:
            "Seconds until the job is stopped (optional, no default). " +
            "Leave it out for servers.",
        }),
      ),
    }),
    async execute(_toolCallId, { command, label, timeout }, _signal, _onUpdate, toolCtx) {
      if (closing) {
        throw new Error("The session is ending: no new job can start.");
      }
      // As pi's bash checks its timeout: setTimeout would fire at once for a zero, negative or too long delay.
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      if (timeout !== undefined && timeout * 1000 > 2_147_483_647) {
        throw new Error("Invalid timeout: maximum is 2147483.647 seconds");
      }

      // Read when a job starts: pi.getSettings() throws while the extension loads.
      const settings = pi.getSettings();
      // Expanded as pi expands it.
      const shellPath = settings.shellPath?.replace(/^~(?=\/|$)/u, homedir());
      const { shell, args } = getShellConfig(shellPath);
      const prefix = settings.shellCommandPrefix;
      const script = prefix ? `${prefix}\n${command}` : command;

      const env = { ...process.env };
      for (const name of PI_VARIABLES) {
        delete env[name];
      }
      env.PI_SESSION_ID = toolCtx.sessionManager.getSessionId();
      const sessionFile = toolCtx.sessionManager.getSessionFile();
      if (sessionFile) {
        env.PI_SESSION_FILE = sessionFile;
      }
      env.PYTHONUNBUFFERED = "1";

      outputDir ??= mkdtempSync(join(tmpdir(), "pi-jobs-")); // Mode 0700
      const id = jobs.length + 1;
      const outputPath = join(outputDir, `${id}.output`);

      const fd = openSync(outputPath, "w");
      let child: ChildProcess;
      try {
        child = spawn(shell, [...args, script], {
          cwd: toolCtx.cwd,
          env,
          detached: true,
          stdio: ["ignore", fd, fd],
        });
      } finally {
        closeSync(fd);
      }
      // A failed spawn emits "error" later; with no listener, pi crashes.
      child.once("error", () => {});
      if (!child.pid) {
        throw new Error(`Could not start ${shell} in ${toolCtx.cwd}`);
      }

      const job: Job = {
        id,
        label,
        command,
        pgid: child.pid,
        outputPath,
        status: "running",
        startedAtMs: Date.now(),
        signalled: false,
        waiterCount: 0,
      };
      jobs.push(job);
      child.once("exit", (code, signal) => {
        job.exitCode = code;
        // Stops what the command left in its group, then finishes. After job_stop's signal, only waits: the
        // agent decides whether to send another.
        void stop(job, `exited ${code ?? signal}`, job.signalled);
      });
      if (timeout !== undefined) {
        job.timeoutTimer = setTimeout(() => {
          void stop(job, "timed out");
        }, timeout * 1000);
      }
      job.sizeTimer = setInterval(() => {
        let sizeBytes = 0;
        try {
          // The user may have deleted the file.
          sizeBytes = statSync(outputPath, { throwIfNoEntry: false })?.size ?? 0;
        } catch {
          // Such as EACCES: a throw in a timer would crash pi.
        }
        if (sizeBytes >= OUTPUT_LIMIT_BYTES) {
          void stop(job, "output limit");
        }
      }, 250);
      updateStatus();

      return toToolResult(`Started job ${id} (PID ${child.pid}). Output file: ${outputPath}`);
    },
  });

  pi.registerTool({
    name: "job_stop",
    label: "job_stop",
    description:
      "Send a signal to a background job's process group, wait up to 2.5 s for the job to " +
      "end, and return the job as job_view shows it. SIGTERM, the default, asks the job to " +
      "shut down; SIGINT is like Ctrl+C, after which tools such as test runners report " +
      "where they were. No other signal follows on its own. A job still running or " +
      "stopping when this returns is either shutting down or ignoring the signal: you get " +
      "a message when it ends, but a job that ignores the signal ends only at SIGKILL. " +
      "Send SIGKILL only to a job that did not end after SIGTERM or SIGINT. Do not poll " +
      "job_view to wait for a job.",
    parameters: Type.Object({
      id: Type.Number({ description: "Job ID from job_start or job_list" }),
      // The schema of pi-ai's StringEnum, which providers that reject anyOf accept; TypeBox types it as unknown.
      signal: Type.Optional(
        Type.Unsafe<"SIGTERM" | "SIGINT" | "SIGKILL">({
          type: "string",
          enum: ["SIGTERM", "SIGINT", "SIGKILL"],
          description: "Signal to send (default SIGTERM)",
        }),
      ),
    }),
    /**
     * Ignores the abort signal: after Esc, pi still waits for the result, at most 2.5 s.
     */
    async execute(_toolCallId, { id, signal = "SIGTERM" }) {
      const job = getJob(id);
      if (!job.endedAtMs) {
        signalGroup(job, signal);
        job.signalled = true;
        job.waiterCount++;
        for (let waitedMs = 0; !job.endedAtMs && waitedMs < 2500; waitedMs += 500) {
          await sleep(500);
        }
        job.waiterCount--; // No await follows: an end from here on sends its message
      }
      return toToolResult(formatJob(job, 512, Infinity));
    },
  });

  pi.registerTool({
    name: "job_list",
    label: "job_list",
    description:
      "List this session's background jobs, running and ended, with status, run time, " +
      "output file and its size.",
    parameters: Type.Object({}),
    async execute() {
      if (!jobs.length) {
        return toToolResult("No background jobs.");
      }
      const blocks = jobs.map((job) => {
        const durationMs = (job.endedAtMs ?? Date.now()) - job.startedAtMs;
        const durationText = formatDuration(durationMs);
        let sizeText: string;
        try {
          // The user may have deleted the file.
          const stats = statSync(job.outputPath, { throwIfNoEntry: false });
          sizeText = stats ? formatSize(stats.size) : "deleted";
        } catch (error) {
          // Such as EACCES: list the rest.
          sizeText = `unreadable: ${toErrorCode(error)}`;
        }
        return (
          `Job ${job.id} (${formatStatus(job)}, ${durationText}): ${job.label}\n` +
          `Command: ${job.command}\n` +
          `Output file: ${job.outputPath} (${sizeText})`
        );
      });
      return toToolResult(blocks.join("\n\n"));
    },
  });

  pi.registerTool({
    name: "job_view",
    label: "job_view",
    description:
      "Show a background job's status, its output file with the file's line count and " +
      "size, and the last whole lines of its output that fit in 512 bytes. For more, read " +
      "the output file with read, whose offset can start near the end, or search it with " +
      "grep. Works for running and ended jobs. You get a message when a job ends: do not " +
      "call this to wait for it.",
    parameters: Type.Object({
      id: Type.Number({ description: "Job ID from job_start or job_list" }),
    }),
    async execute(_toolCallId, { id }) {
      return toToolResult(formatJob(getJob(id), 512, Infinity));
    },
  });
}
