# Development

```bash
npm install     # Pi's types, TypeScript and Pi's npm build, for the checks below
npm run check   # type-check
npm test        # end-to-end tests: each starts Pi in RPC mode with a fake model
```

The tests run the `pi` on your `PATH`, not the one `npm install` puts in `node_modules/.bin`. `PI_BIN` picks
another: `PI_BIN=$PWD/node_modules/.bin/pi npm test` tests Pi's npm build under Node. `bun test ./test` runs the
same tests with Bun's test runner. The tests start jobs and signal their process groups; on Linux,
`bwrap --dev-bind / / --proc /proc --unshare-pid --die-with-parent npm test` runs them in a PID namespace of their
own.

CI (`.github/workflows/ci.yml`) runs the type check and the tests on every push and pull request, with Pi's npm build
under Node, in bubblewrap. It runs them twice: with the Pi version `package.json` pins, which must pass, and with the
latest published Pi. A failure with the latest Pi shows in the run but does not fail it: it is an early warning that a
new Pi changed an API the extension uses.

## Trying the extension in a sandbox

`sandbox/pi.sh` starts Pi with this extension in a sandbox, apart from your own Pi, its settings and your files. It
needs Linux and bubblewrap (`bwrap`).

- Pi runs in a process namespace of its own, so a job or a stray signal cannot reach a process outside.
- `/home` is hidden, and the repository is mounted read-only. Pi's home, `/tmp` and working folder are in
  `sandbox/state`, which git ignores. Job output files are in `sandbox/state/tmp/pi-jobs-*`. Delete
  `sandbox/state` while Pi is not running to start afresh.
- The extension is installed from the repository with `pi install`, as the README tells users to. Pi loads it in
  place, so an edit takes effect after `/reload`. RPC mode has no `/reload`: send `/sandbox-reload` instead.
- When Pi exits, processes still running in the sandbox are listed on stderr under
  `sandbox: processes still running after pi exited`, and then stopped with SIGKILL.

### Starting it

The launcher takes Pi's `settings.json`, `auth.json` and `AGENTS.md` from the folder it is started from; any may be
missing. Arguments go to Pi. Without `settings.json` and `auth.json`, there is no model or key, which is enough for the
fake model:

```bash
sandbox/pi.sh --provider faux --model faux-1
```

The fake model needs no key and answers the same way every time. A prompt such as
`{"tool": "job_start", "args": {"command": "sleep 30", "label": "Wait"}}` makes it call that tool; any other
prompt gets a short text answer.

For a real model, keep the files in a folder of their own that git does not track, such as one outside the
repository, and start the launcher from there:

```bash
cd ~/pi-sandbox                        # holds settings.json, auth.json and AGENTS.md
~/src/pi-background-jobs/sandbox/pi.sh
```

At start, the launcher prints the folder the files came from, such as
`sandbox: settings.json auth.json AGENTS.md from /home/me/pi-sandbox`, or that it found none.

The files are Pi's own, in Pi's formats, so a trimmed copy of your Pi configuration works as is:

- `settings.json` chooses the model:

  ```json
  {
    "defaultProvider": "<provider>",
    "defaultModel": "<model>"
  }
  ```

- `auth.json` holds that provider's key:

  ```json
  {
    "<provider>": { "type": "api_key", "key": "<key>" }
  }
  ```

- `AGENTS.md` holds instructions for Pi in the sandbox, as `~/.pi/agent/AGENTS.md` does for your own Pi.

Do not start the launcher from your own Pi configuration folder, `~/.pi/agent`: its `settings.json` would install all
your Pi packages in the sandbox, and its `auth.json` holds all your keys.

- When the files differ from the previous start's, the launcher copies them into the sandbox's `~/.pi/agent` and
  installs the extension again. Until then, changes Pi makes there, such as a model chosen with `/model`, stay.
- The copies are readable only by you, whatever the originals' permissions.
- The sandbox starts with an empty environment, so keys in environment variables do not reach it.
- Paths under `/home` in `settings.json` do not work: `/home` is hidden.

### Limits

- The network is shared with the host, because a real model needs it. A server in the sandbox listens on the host's
  loopback, so its port can clash with one already in use.
- Files outside `/home` are visible read-only. The sandbox keeps your `/home` and processes safe from mistakes; it is
  not a defence against hostile code.
