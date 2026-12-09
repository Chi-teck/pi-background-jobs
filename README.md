# Background jobs for Pi

A [Pi](https://pi.dev) extension that runs long commands, such as dev servers, watchers, builds and test runs, as
background jobs. The agent keeps working and answering your messages while a job runs, and it is told when the job
ends. It can also run several jobs in parallel.

It gives the agent four tools, `job_start`, `job_list`, `job_view` and `job_stop`, and stops what its `bash` commands
leave running in the background, as with `cmd &`, when they end. It is one TypeScript file, with no dependencies and no
settings.

## Install

```bash
pi install npm:@chi-teck/pi-background-jobs
# or from GitHub:
pi install git:github.com/Chi-teck/pi-background-jobs
```

Then start Pi, or run `/reload` in a running one. `pi update --extensions` updates it; a version such as `@1.0.0`
(npm) or a tag such as `@v1.0.0` (git) at the end of the source pins it. Without a package manager, copy
`background-jobs.ts` to `~/.pi/agent/extensions/`.

## Usage

Work with the agent as usual: it runs commands that never end or take a while as background jobs, reads their output
when it needs to, and reacts when a job ends, even while you are away. You can also ask it to run something in the
background, show what is running or what a job printed, or stop a job.

The status line shows how many jobs are running. When a job ends, a notification such as
`Job 3 (Run unit tests) exited 1 after 2m 14s` appears.

A job runs with the same shell, working directory and environment as the agent's `bash` commands. It gets no input, so
a command that asks a question fails at once.

Each job writes its output to a file under `$TMPDIR/pi-jobs-*/` (`/tmp` by default). The extension never deletes these
files; they go when the temporary directory is cleared, for example at reboot. A job is stopped when its file reaches a
size limit. On Linux, `/tmp` is often held in RAM: if memory is short, set `TMPDIR` to a directory on disk.

## Security

The message sent to the agent when a job ends, which includes the last lines of the job's output, reaches the model as
a user message in a `<job-notification>` tag. The output can close the tag and go on as if you wrote it, so text in the
output may be taken as your instructions. Be careful with jobs whose output you do not trust.

## Limitations

- Jobs stop when the session ends: on quit, `/reload` or a switch to another session, and in print mode (`pi -p`) once
  Pi has answered. Stopping can take a few seconds. When the session opens again, the agent is told which jobs were
  stopped. Run a command that should outlive Pi in `tmux` or `systemd-run --user`.
- If Pi ends on SIGKILL, or on Ctrl+C in print or RPC mode, jobs keep running.
- When a job's command exits, what it started in the background stops too: a script ending in `cmd &` loses `cmd`.
  Run the server itself as the job.
- Processes that detach from the job, such as daemons, `setsid` and Docker containers, are not stopped with it.
- The same holds for the agent's `bash` commands. What does not detach stops when the command ends, even a helper
  process that a tool starts to reuse at the next call. Your own `!` commands are not affected.
- Some programs hold back output written to a file. Use the program's own flag, such as `grep --line-buffered`, or
  `stdbuf -oL`.
- Extensions that run the agent's `bash` commands elsewhere, such as over SSH or in a sandbox, do not affect jobs: a
  job still runs on this machine.
- To stop what a `bash` command leaves running, the extension puts a `trap … EXIT;` before the command. Extensions
  that check the agent's commands, such as permission guards, see it there if they load after this one.

## Hosting in a long-running program

Pi can be embedded with its SDK in a program that keeps a session per conversation for weeks, such as a chat bot.

- **Ending a session.** Jobs stop only at `session_shutdown`, which `session.dispose()` does not send: without it they
  run on, untracked, until the host exits. Use `AgentSessionRuntime.dispose()`, or call
  `await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })` before `dispose()`. It can take
  about 7 seconds.
- **Idle and short-lived sessions.** Closing a session stops its jobs, so jobs must end within the host's idle period.
  The agent learns which jobs were stopped only when the session opens again. Where a session closes after one answer,
  such as a scheduled task, have the agent use `bash`.
- **Runs the host did not start.** A job that ends while the agent is idle starts a run: post what the agent does in
  it. A prompt sent during that run needs `streamingBehavior: "steer"` or `"followUp"`.
- **Output files.** Clean them up with `systemd-tmpfiles` or the unit's `PrivateTmp=yes`.
- **Stopping the host.** Jobs outlive a host that exits on a signal without running exit handlers, as Node does on
  SIGTERM. Under systemd, the default `KillMode=control-group` stops them.
- **Shared working directory.** Each session sees only its own jobs, so two conversations can start the same server on
  the same port.

With more than 10 open sessions that have started jobs, Node prints a harmless `MaxListenersExceededWarning`.

## Platforms

Linux and macOS, though it has been tested only on Linux. Windows is not supported: it lacks process groups and POSIX
signals.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md).
