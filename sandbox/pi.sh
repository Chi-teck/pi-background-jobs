#!/usr/bin/env bash
# Runs pi in a sandbox, for trying the extension without touching your own pi. Start it from a folder
# that holds the sandbox's pi settings.json, auth.json and AGENTS.md; any may be missing. Arguments go to pi:
#   cd <folder> && <repo>/sandbox/pi.sh --provider faux --model faux-1
#
# pi runs under bubblewrap:
# - in its own PID namespace, so nothing inside can see or signal a process outside;
# - with /home replaced by an empty tmpfs, so your ~/.pi and dotfiles are out of reach; this
#   repository is mounted read-only and sandbox/state read-write, at the same paths as outside;
# - with HOME=sandbox/state/home, /tmp=sandbox/state/tmp, the working folder sandbox/state/work and a
#   cleared environment.
# When settings.json, auth.json and AGENTS.md in the current folder differ from the previous start's, the
# start copies them into the sandbox's ~/.pi/agent and installs this repository again with `pi install <repo>`.
# Every start links sandbox.ts, with the fake model and /sandbox-reload, into ~/.pi/agent/extensions.
# When pi exits, processes still running in the sandbox are listed on stderr; they end with the sandbox.
set -euo pipefail

sandbox=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(dirname "$sandbox")
state=$sandbox/state
agent=$state/home/.pi/agent

# Inside the sandbox: install the repository, run pi, report what is left.
if [ "${1-}" = __inside__ ]; then
  shift
  # Once per seed, so that a `pi remove` stays removed. pi fails to start with a package it cannot load.
  if [ ! -e "$agent/.repo-installed" ]; then
    pi install "$repo" >&2
    touch "$agent/.repo-installed"
  fi
  status=0
  pi "$@" || status=$?
  # Every process but this shell and ps. This shell is PID 1 (--as-pid-1): orphans become its
  # children, and when it exits, the kernel sends SIGKILL to every process left in the sandbox.
  all=$(ps -N -C ps -o pid=,ppid=,pgid=,args=)
  left=$(awk -v me=$$ '$1 != me' <<<"$all")
  if [ -n "$left" ]; then
    echo "sandbox: processes still running after pi exited (PID PPID PGID COMMAND):" >&2
    echo "$left" >&2
  fi
  exit $status
fi

mkdir -p "$agent/extensions" "$state/tmp" "$state/work"
ln -sfn "$sandbox/sandbox.ts" "$agent/extensions/sandbox.ts"

# Outside the sandbox, so that the folder may be anywhere, /home included.
found=()
for file in settings.json auth.json AGENTS.md; do
  if [ -f "$file" ]; then found+=("$file"); fi
done
seed=$(sha256sum "${found[@]}" </dev/null)
if [ "$seed" != "$(cat "$agent/.seed" 2>/dev/null)" ]; then
  rm -f "$agent/settings.json" "$agent/auth.json" "$agent/AGENTS.md" "$agent/.repo-installed"
  for file in "${found[@]}"; do
    install -m 600 "$file" "$agent/$file"
  done
  printf '%s\n' "$seed" >"$agent/.seed"
fi
if [ ${#found[@]} = 0 ]; then
  echo "sandbox: no settings.json, auth.json or AGENTS.md in $PWD; no model or key set up" >&2
else
  echo "sandbox: ${found[*]} from $PWD" >&2
fi

hidden=()
for dir in /run/user /run/dbus; do
  [ -d "$dir" ] && hidden+=(--tmpfs "$dir")
done

exec bwrap \
  --ro-bind / / \
  --dev /dev \
  --proc /proc \
  --tmpfs /home \
  "${hidden[@]}" \
  --ro-bind "$repo" "$repo" \
  --bind "$state" "$state" \
  --bind "$state/tmp" /tmp \
  --unshare-pid \
  --as-pid-1 \
  --unshare-ipc \
  --die-with-parent \
  --clearenv \
  --setenv HOME "$state/home" \
  --setenv USER "$(id -un)" \
  --setenv LOGNAME "$(id -un)" \
  --setenv PATH /usr/local/bin:/usr/bin \
  --setenv SHELL /bin/bash \
  --setenv LANG "${LANG:-C.UTF-8}" \
  --setenv TERM "${TERM:-xterm-256color}" \
  --setenv COLORTERM "${COLORTERM:-}" \
  --setenv PI_OFFLINE 1 \
  --chdir "$state/work" \
  /bin/bash "$sandbox/pi.sh" __inside__ "$@"
