# Background jobs for Pi

A [Pi](https://pi.dev) extension that runs commands, such as dev servers, watchers, long builds and test runs, as
background jobs. A job does not block the agent: while it runs, the agent keeps working and answering your messages,
and it is told when the job ends.

It gives the agent four tools, `job_start`, `job_list`, `job_view` and `job_stop`, sends the agent a message when a
job ends, shows the running jobs in Pi's status line, and blocks the agent's `bash` commands that end in
`&`. It is one TypeScript file, with no dependencies and no settings.

## Install

As a Pi package from GitHub:

```bash
pi install git:github.com/Chi-teck/pi-background-jobs
```

`pi update --extensions` updates it. A tag pins a version, such as
`pi install git:github.com/Chi-teck/pi-background-jobs@v1.0.0`; updates then keep that version.

Without a package: copy the one file, `background-jobs.ts`, to `~/.pi/agent/extensions/`.

Then start Pi, or run `/reload` in a running one. `pi remove` with the same source removes a package.

## Usage

Work with the agent as usual. Some commands run until stopped, such as a dev server or a watcher. Others take more than
about a minute, such as a long build or test run. The agent starts such a command as a background job and carries on
with your conversation. It reads the job's output when it needs to, and when the job ends, the agent is told and
reacts, even while you are away.

You can also ask it yourself: to run something in the background, to show what is running or what a job printed, or to
stop a job. There are no commands or shortcuts of your own. While the agent is busy, such a request waits until its
current tool calls finish.

The status line lists the running jobs. When a job ends, a one-line message appears in the conversation,
such as `Job 3 (Run unit tests) exited 1 after 2m 14s`; Ctrl+O expands it with the job's details and the last lines
of its output.

A job runs like the agent's `bash` commands, with the same shell, working directory and environment. It gets no input,
so a command that asks a question fails at once.

## Output files

Each job writes to `$TMPDIR/pi-jobs-XXXXXX/<id>.output` (`/tmp` when `TMPDIR` is not set). Each session, and each
`/reload`, gets a new private directory, and job ids start again at 1.

- The extension never deletes output files, so paths in the conversation keep working after the session. They go
  when the temporary directory is cleared, for example at reboot.
- You can delete the files of ended jobs at any time. A running job's deleted file still takes space until the job
  ends, and the output limit no longer sees it.
- Do not delete the `pi-jobs-*` directory itself while Pi runs: every later `job_start` of that session then fails
  with `ENOENT`, until `/reload` or a new session.
- A job is stopped when its output file reaches 256 MiB, with status `output limit`. On Linux, `/tmp` is often held
  in RAM: if memory is short, point `TMPDIR` to a directory on disk before starting Pi.

## Behaviour and limitations

- Jobs stop when the session ends, for every reason: quitting, `/reload`, and switching sessions with `/new`,
  `/resume`, `/fork`, `/clone` or `/import`. A dev server has to be started again after `/reload`. A command that
  should outlive Pi belongs in `tmux` or `systemd-run --user`.
- `job_stop` sends one signal to the job's process group: SIGTERM, or SIGINT or SIGKILL if the agent chooses. It
  waits up to 2.5 seconds for the job to end and shows the job as `job_view` does, so Esc while the agent runs it can
  take up to 2.5 seconds. The extension then sends the job nothing more, also when its command exits: a job still
  running gets the usual end message when it ends, and the agent decides whether to wait for it or send SIGKILL. A
  job whose command has exited while some of its processes still run shows as `stopping`, such as
  `stopping (exited SIGTERM)` when the shell has died but the server it ran is still shutting down.
- When the extension stops a job itself, at session end, at the job's timeout or output limit, or to stop what its
  command left behind when `job_stop` sent no signal, a job that ignores SIGTERM gets SIGKILL 5 seconds later. So
  quitting, `/reload` or switching sessions can take up to about 7 seconds.
- If the terminal is closed, Pi crashes, or Pi gets a second SIGTERM while it shuts down, jobs are killed
  with SIGKILL at once, without the 5 seconds they otherwise get to exit after SIGTERM.
- If Pi is killed with SIGKILL or SIGINT (Ctrl+C in `pi -p` or RPC mode), jobs keep running. In print mode
  (`pi -p`), jobs stop once Pi has answered.
- When a job's command exits, the processes it left in its process group are stopped too: a script ending in
  `cmd &` or `nohup cmd &` loses `cmd`. Run the server itself as the job.
- Processes that leave the job's process group are not stopped: `setsid`, daemons, `(set -m; cmd &)`, and `timeout`
  unless it is the command's last step; use the job's `timeout` or `timeout --foreground` instead. Containers run
  under the Docker daemon: stop them with `docker stop` or `docker compose down`.
- Programs other than Python may hold back output written to a file. Use the program's own flag, such as
  `grep --line-buffered`, or `stdbuf -oL`, which macOS lacks (Homebrew's coreutils has `gstdbuf`).
- A job that ignores SIGTERM can write for 5 more seconds after it reaches the output limit.
- A job's end message is lost if you press Esc while it waits for the agent's current tool calls. `job_list` still
  shows how the job ended.
- The agent's `bash` commands that end in `&` are blocked, and the agent is told to use `job_start`: nothing would
  track or stop such a process. Your own `!` commands are not blocked.
- A custom system prompt (`--system-prompt` or `SYSTEM.md`) leaves out the guidance on when to use
  `job_start`; the tool descriptions and the block on a trailing `&` still apply.
- Jobs ignore other extensions that change how Pi's `bash` tool runs commands, by replacing it or setting a
  `spawnHook`. With an extension that runs the agent's commands over SSH or in a sandbox, a job still runs on this
  machine, outside the sandbox.

## Platforms

Linux and macOS are supported, but it has been tested only on Linux. On macOS, `/bin/bash` is bash 3.2
(to use a newer bash, set `shellPath`), `stdbuf` is missing, and `$TMPDIR` is on disk, not in RAM.

Windows is not supported: the extension relies on process groups and POSIX signals, which Windows does not have.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md).
