/*
 * A pi extension that runs shell commands as background jobs, so that the agent can go on working while they run.
 *
 * The job_start tool runs a command in a process group of its own, with its output in a file; job_stop, job_list
 * and job_view act on the session's jobs. The agent gets a message when a job ends, and every job stops with the
 * session: when the session opens again, the agent is told which jobs this stopped.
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
   * Checks the output file's size at a short interval.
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
   * The signal job_stop sent the job last. When its shell exits after SIGTERM or SIGKILL, the extension sends nothing
   * more; after SIGINT, it stops the rest of the group as after any exit.
   */
  stopSignal?: NodeJS.Signals;
  /**
   * Whether the group was seen gone, or counted as gone when a stop gave up: never signal it again.
   */
  gone?: boolean;
  /**
   * Whether the stop gave up: the group was still there after the last SIGKILL.
   */
  gaveUp?: boolean;
  /**
   * The number of job_stop calls waiting for the job to end: while one waits, the end sends no message.
   */
  waiterCount: number;
};

/**
 * The `details` of the end message, which pi stores in the session.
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
   * Whether job_stop sent the job a signal.
   */
  signalled: boolean;
};

/**
 * The `details` of job_start's result, and of job_stop's when it shows the job's end, which pi stores in the session.
 */
type JobDetails = {
  id: number;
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
const OUTPUT_LIMIT_BYTES = 256 * 1_024 * 1_024;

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
 * Prepended to each agent bash command. On exit, the shell sends SIGTERM to its process group, ignoring it itself, so
 * what the command left in the background stops with the call. pi makes the shell a group leader; otherwise the signal
 * reaches nothing. The note comes only for the shell's own running jobs, and not at all where `jobs` has no `-r`.
 */
const EXIT_TRAP =
  `trap 'if [ -n "$(jobs -pr 2>/dev/null)" ]; then echo "Stopped the background processes this command ` +
  `left running. Use job_start for a command that keeps running." >&2; fi; ` +
  `trap "" TERM; kill -TERM -- -$$ 2>/dev/null' EXIT`;

/**
 * A tool result that shows `text` to the model, with `details` for the session.
 */
const toToolResult = (text: string, details?: JobDetails): AgentToolResult<JobDetails | undefined> => ({
  content: [{ type: "text", text }],
  details,
});

/**
 * A duration as the tools show it, such as `45s`, `2m 5s` or `1h 3m`: rounded down, in two parts at most.
 */
const formatDuration = (durationMs: number): string => {
  const seconds = Math.floor(durationMs / 1_000);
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
    // A plain loop: indexOf is many times slower on short lines, such as `yes` printing up to the output limit.
    const buffer = Buffer.alloc(Math.min(sizeBytes, 1_024 * 1_024));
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
 * A job's label on one line. The label is the agent's free text: a line break in it would break the line or the
 * field it is shown in.
 */
const formatLabel = (label: string): string => label.replace(/\r\n?|\n/gu, " ");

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
    `Label: ${formatLabel(job.label)}`,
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
 * Sets up the extension for one session: the job tools and the hooks.
 */
export default function (pi: ExtensionAPI): void {
  const jobs: Job[] = [];
  // The highest job ID the session used before this instance started: IDs go on from it.
  let previousMaxId = 0;
  let outputDir: string | undefined;
  let ctx: ExtensionContext | undefined;
  // Once set, nothing calls pi or ctx: both throw after the session is replaced.
  let closing = false;

  /**
   * Shows the number of running jobs in pi's status line, or clears it when none runs.
   */
  const updateStatus = (): void => {
    const count = jobs.filter((job) => !job.endedAtMs).length;
    ctx?.ui.setStatus("background-jobs", count ? `jobs: ${count} running` : undefined);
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
    const jobText = formatJob(job, 4_096, 20);
    try {
      pi.sendMessage<EndDetails>(
        {
          customType: "background-job",
          // In a tag, as pi wraps its summaries in <summary>; the job tools' descriptions name it.
          content: `<job-notification>\nBackground job ended.\n${jobText}\n</job-notification>`,
          display: false,
          details: {
            id,
            label,
            command,
            status,
            exitCode: job.exitCode ?? null,
            durationMs,
            outputPath,
            signalled: job.stopSignal !== undefined,
          },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
      // A job ended by the signal that job_stop sent is not a failure.
      const isFailure = status.startsWith("exited ") && !job.stopSignal;
      const type = status === "exited 0" ? "info" : isFailure ? "error" : "warning";
      ctx?.ui.notify(`Job ${id} (${formatLabel(label)}) ${status} after ${formatDuration(durationMs)}`, type);
    } catch (error) {
      console.error(`background-jobs: cannot report the end of job ${id}:`, error);
    }
  };

  /**
   * Sets the job's status to `status` if the job is still running, then stops its process group: SIGTERM, then after
   * a grace period SIGKILL, sent again at each check for a short while, as macOS signals a group's members one by
   * one. With `waitOnly`, it sends nothing and waits until the group is gone. A later request joins the stop in
   * progress; one without `waitOnly` starts the SIGTERM if no request has. Runs the finish step at the end.
   */
  const stop = (job: Job, status?: string, waitOnly = false): Promise<void> => {
    // The first event sets the status.
    if (status && job.status === "running") {
      job.status = status;
    }
    if (!waitOnly && job.forceStopAtMs === undefined) {
      job.forceStopAtMs = Date.now() + 5_000;
      signalGroup(job, "SIGTERM");
    }
    job.stopPromise ??= (async () => {
      const isForceStopTime = (afterMs: number): boolean =>
        job.forceStopAtMs !== undefined && Date.now() >= job.forceStopAtMs + afterMs;
      let alive = signalGroup(job, 0);
      while (alive && !isForceStopTime(2_000)) {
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

  pi.on("session_start", (_event, sessionCtx) => {
    ctx = sessionCtx;
    // The jobs in the branch whose end the agent did not see: the session's last end stopped them. Nothing is written
    // while the session closes, so this also covers pi being killed.
    const stoppedIds = new Set<number>();
    for (const entry of sessionCtx.sessionManager.getBranch()) {
      // Pi stores a failed call with empty details, which name no job.
      if (
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        !entry.message.isError &&
        entry.message.details
      ) {
        const { id } = entry.message.details as JobDetails;
        if (entry.message.toolName === "job_start") {
          stoppedIds.add(id);
          previousMaxId = Math.max(previousMaxId, id);
        } else if (entry.message.toolName === "job_stop") {
          stoppedIds.delete(id);
        }
      } else if (entry.type === "custom_message" && entry.customType === "background-job") {
        stoppedIds.delete((entry.details as EndDetails).id);
      } else if (entry.type === "custom_message" && entry.customType === "background-jobs-stopped") {
        stoppedIds.clear(); // The agent was told of every job before it
      }
    }
    if (stoppedIds.size) {
      const ids = [...stoppedIds].join(", ");
      pi.sendMessage({
        customType: "background-jobs-stopped",
        content:
          "<job-notification>\nBackground jobs stopped when the session ended, unless they had ended before: " +
          `${ids}. Their output files may be gone.\n</job-notification>`,
        display: false,
      });
      sessionCtx.ui.notify(`Background jobs stopped when the session ended: ${ids}`, "warning");
    }
  });
  // Every job stops with the session: a new extension instance could not see, stop or report them.
  pi.on("session_shutdown", async () => {
    closing = true;
    for (const job of jobs) {
      clearTimeout(job.timeoutTimer);
      clearInterval(job.sizeTimer);
    }
    await Promise.all(jobs.map((job) => stop(job))); // pi waits for this handler
    process.off("exit", forceStopAll); // Otherwise each /reload would leave one
  });

  // What an agent's bash command leaves in the background stops when the call ends: see EXIT_TRAP. The hook gets a
  // copy of the arguments, so the model's history keeps the command as it was. The user's own ! commands go through
  // user_bash, not tool_call.
  pi.on("tool_call", (event) => {
    if (isToolCallEventType("bash", event)) {
      event.input.command = `${EXIT_TRAP}; ${event.input.command}`;
    }
  });

  pi.registerTool({
    name: "job_start",
    label: "job_start",
    description:
      "Run a shell command in the background and return at once. Use it instead of bash " +
      "for commands that run until stopped, such as servers and watchers, or that may " +
      "take more than about a minute, and to run several commands in parallel; never " +
      "leave a process running after a bash call (a trailing `&`, `nohup`, `disown`). " +
      "The command runs like bash, with stdin from /dev/null and its output in a file. " +
      "When it ends, you get a <job-notification> message with its status and the end " +
      "of its output: do not sleep or poll job_view to wait for it, but go on with other " +
      "work or end your turn. A server never ends: to see that it is ready, check " +
      "job_view or send it a request. Jobs stop when the session ends.",
    promptSnippet:
      "Run a command as a background job (servers, watchers, long scripts and tests), or several in parallel",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run" }),
      label: Type.String({ description: "Short label for the job" }),
      timeout: Type.Optional(
        Type.Number({ description: "Seconds until the job is stopped. Leave it out for servers." }),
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
      if (timeout !== undefined && timeout * 1_000 > 2_147_483_647) {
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
      const id = previousMaxId + jobs.length + 1;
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
        waiterCount: 0,
      };
      // Added with the first job, not at session_start: a host with many sessions in one process would otherwise
      // get Node's warning of a leak at the 11th session.
      if (!jobs.length) {
        process.on("exit", forceStopAll);
      }
      jobs.push(job);
      child.once("exit", (code, signal) => {
        job.exitCode = code;
        // Stops what the command left in its group, then finishes. After job_stop's SIGTERM or SIGKILL, only
        // waits: the rest of the group got it too, and the agent decides whether to send another. SIGINT
        // misses the shell's background processes, which start with it ignored.
        const waitOnly = job.stopSignal === "SIGTERM" || job.stopSignal === "SIGKILL";
        void stop(job, `exited ${code ?? signal}`, waitOnly);
      });
      if (timeout !== undefined) {
        job.timeoutTimer = setTimeout(() => {
          void stop(job, "timed out");
        }, timeout * 1_000);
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

      return toToolResult(`Started job ${id} (PID ${child.pid}). Output file: ${outputPath}`, { id });
    },
  });

  pi.registerTool({
    name: "job_stop",
    label: "job_stop",
    description:
      "Send a signal to a job's process group and wait briefly for the job to end. If it " +
      "is still running, you get a <job-notification> message when it ends. Send SIGKILL " +
      "only to a job that did not end after SIGTERM or SIGINT.",
    promptSnippet: "Stop a background job",
    parameters: Type.Object({
      id: Type.Number({ description: "Job ID" }),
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
     * Ignores the abort signal: after Esc, pi still waits for the result, which comes after the short wait below.
     */
    async execute(_toolCallId, { id, signal = "SIGTERM" }) {
      const job = getJob(id);
      if (!job.endedAtMs) {
        signalGroup(job, signal);
        job.stopSignal = signal;
        job.waiterCount++;
        for (let waitedMs = 0; !job.endedAtMs && waitedMs < 2_500; waitedMs += 500) {
          await sleep(500);
        }
        job.waiterCount--; // No await follows: an end from here on sends its message
      }
      return toToolResult(formatJob(job, 512, Infinity), job.endedAtMs ? { id } : undefined);
    },
  });

  pi.registerTool({
    name: "job_list",
    label: "job_list",
    description: "List this session's background jobs, running and ended.",
    promptSnippet: "List this session's background jobs",
    parameters: Type.Object({}),
    async execute() {
      if (!jobs.length) {
        return toToolResult("No background jobs.");
      }
      const rows = jobs.map((job) => {
        // A | in the label would break the table.
        const label = formatLabel(job.label).replace(/\|/gu, "\\|");
        return `| ${job.id} | ${label} | ${formatStatus(job)} |`;
      });
      const header = "| ID | Label | Status |\n|----|-------|--------|";
      return toToolResult([header, ...rows].join("\n"));
    },
  });

  pi.registerTool({
    name: "job_view",
    label: "job_view",
    description:
      "Show a job's status and the last few lines of its output. Read or grep the output " +
      "file for more. Do not poll job_view to wait for a job: you get a <job-notification> " +
      "message when it ends.",
    promptSnippet: "Show a background job's status and the end of its output",
    parameters: Type.Object({
      id: Type.Number({ description: "Job ID" }),
    }),
    async execute(_toolCallId, { id }) {
      return toToolResult(formatJob(getJob(id), 512, Infinity));
    },
  });
}
