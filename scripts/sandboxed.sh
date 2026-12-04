#!/usr/bin/env bash
# Runs one of the repo's configured commands on the checked-out PR head, for the verify job. The command is the
# branch's code (tests, package scripts), so it gets nothing of the job: a clean environment, an empty home, no
# runner temp directory (where the factory's own checkout and the job's files live), and its own PID namespace, so
# it can't read another process's environment. The filesystem is read-only apart from the workspace, /tmp and the
# home. The home is a fresh directory of its own that lasts for the whole job: install and test are separate calls,
# and what an install leaves there (pip --user, tool caches) has to be there for the test. The network stays on:
# installs need the registry.
# Usage: sandboxed.sh '<command>' [<directory>]
#        sandboxed.sh --setup <script> [<directory>]
# The directory is where the command runs: relative to the workspace, without a `..` component, and with no link in any
# component (one that stays inside the workspace is refused as well as one that leaves it: a command can replace a directory
# with a link between two calls, so what was checked once is checked again here, on every call). Without one, the command runs
# in the workspace itself.
# --setup runs a setup script (configuration version 2) instead of a command. The script is a path relative to the protected
# copy that the factory made from the default branch at $RUNNER_TEMP/factory-setup, never to the workspace: the copy is mounted
# read-only at that same path, after the workspace, and runs under `bash` from there. Nothing the branch writes can replace it.
# It is environment preparation, not a privileged hook: the script sees the workspace (the gated code) like any command does,
# with the same clean environment, and no credential.
set -euo pipefail
usage() { echo "usage: sandboxed.sh '<command>' [<directory>] | sandboxed.sh --setup <script> [<directory>]" >&2; exit 2; }
[[ $# -ge 1 && -n "$1" ]] || usage
mode=command
if [[ "$1" == --setup ]]; then
  mode=setup
  shift
  [[ $# -ge 1 && $# -le 2 ]] || usage
  script="$1"
  shift
  set -- "$script" "$@"
else
  [[ $# -le 2 ]] || usage
fi
: "${GITHUB_WORKSPACE:?}" "${RUNNER_TEMP:?}" "${HOME:?}"

# Every component of <relative> below <base> exists and is a real directory or file: none is a symbolic link.
no_links() {
  local at="$1" part
  local -a parts
  IFS=/ read -ra parts <<< "$2"
  for part in "${parts[@]}"; do
    at="$at/$part"
    [[ ! -L "$at" ]] || { echo "sandboxed.sh: a link is not allowed in the path: $2" >&2; return 1; }
  done
}

# A path under a base: relative, plain, and not able to climb or to look like an option.
plain() {
  case "$1" in
    '' | /* | -* | */ | *$'\n'* | . | .. | ./* | */./* | */. | ../* | */.. | */../*) return 1 ;;
  esac
}

workdir="${2-.}"
case "$workdir" in
  '' | /* | -* | *$'\n'* | .. | ../* | */.. | */../*) echo "sandboxed.sh: the directory must be relative to the workspace, without '..': $workdir" >&2; exit 2 ;;
esac
chdir="$GITHUB_WORKSPACE"
if [[ "$workdir" != . ]]; then
  chdir="$GITHUB_WORKSPACE/$workdir"
  root=$(cd -P -- "$GITHUB_WORKSPACE" && pwd -P)
  no_links "$GITHUB_WORKSPACE" "$workdir" || exit 2
  real=$(cd -P -- "$chdir" 2>/dev/null && pwd -P) || { echo "sandboxed.sh: no such directory in the workspace: $workdir" >&2; exit 2; }
  [[ "$real" == "$root" || "$real" == "$root"/* ]] || { echo "sandboxed.sh: the directory leaves the workspace: $workdir" >&2; exit 2; }
fi

mounts=()
if [[ "$mode" == setup ]]; then
  plain "$1" || { echo "sandboxed.sh: the setup script must be a plain relative path: $1" >&2; exit 2; }
  setup_root="$RUNNER_TEMP/factory-setup"
  [[ -d "$setup_root" && ! -L "$setup_root" ]] || { echo "sandboxed.sh: the protected setup copy is missing: $setup_root" >&2; exit 2; }
  no_links "$setup_root" "$1" || exit 2
  [[ -f "$setup_root/$1" ]] || { echo "sandboxed.sh: no such setup script in the protected copy: $1" >&2; exit 2; }
  mounts=(--ro-bind "$setup_root" "$setup_root")
  run=(bash --noprofile --norc "$setup_root/$1")
else
  [[ -n "$1" ]] || usage
  run=(bash -c "$1")
fi

SANDBOX_HOME="$RUNNER_TEMP/sandbox-home"
mkdir -p -m 700 "$SANDBOX_HOME"

# The container runtime's sockets are readable by the runner's user, and a command that can talk to one can start a container that
# mounts anything of the runner, its other processes' environments included. They stay in the sandbox as empty files (character devices), mounted last so that nothing mounted before can sit over them.
masks=()
masked=" "
# FACTORY_SANDBOX_EXTRA_MASKS (space-separated paths) only adds to the list: it is how the integration tests give the mask a socket
# of their own to hide when the machine has no container runtime. It can never take a path off it.
# shellcheck disable=SC2086
for sock in /var/run/docker.sock /run/docker.sock /run/containerd/containerd.sock /run/podman/podman.sock ${FACTORY_SANDBOX_EXTRA_MASKS:-}; do
  [[ -S "$sock" ]] || continue
  # /var/run is a link to /run on the hosted images: mask each socket once, by its real directory.
  real="$(cd -P -- "${sock%/*}" 2>/dev/null && pwd -P)/${sock##*/}"
  case "$masked" in *" $real "*) continue ;; esac
  masked="$masked$real "
  masks+=(--ro-bind /dev/null "$real")
done

# bwrap itself runs with an empty environment (env -i). Inside the new PID namespace, pid 1 is bwrap, and its
# /proc/1/environ is the environment it was started with: --clearenv only cleans the command it runs. Without env -i
# the command could read the whole step environment, token included, from /proc/1/environ.
# Order matters below: the home and temp directory go on first, and the workspace, which sits under the home
# on GitHub's runners, is bound back in after them. The setup copy is bound last of those, into the temp directory that
# was just hidden (a mount point inside a tmpfs can be made; one in the read-only root could not): read-only, so no write from
# inside reaches it, and outside the workspace, so no write from the branch's code reaches it either.
exec env -i PATH="$PATH" bwrap \
  --ro-bind / / \
  --dev /dev \
  --proc /proc \
  --tmpfs /tmp \
  --bind "$SANDBOX_HOME" "$HOME" \
  --tmpfs "$RUNNER_TEMP" \
  --bind "$GITHUB_WORKSPACE" "$GITHUB_WORKSPACE" \
  ${mounts[@]+"${mounts[@]}"} \
  ${masks[@]+"${masks[@]}"} \
  --unshare-pid --unshare-ipc --unshare-uts \
  --new-session --die-with-parent \
  --clearenv \
  --setenv PATH "$PATH" \
  --setenv HOME "$HOME" \
  --setenv LANG C.UTF-8 \
  --setenv CI true \
  --chdir "$chdir" \
  "${run[@]}"
