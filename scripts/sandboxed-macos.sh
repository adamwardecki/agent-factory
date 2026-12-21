#!/bin/bash
# The macOS counterpart of sandboxed.sh, for the verify and setup jobs on a GitHub-hosted macOS runner: runs one of the repo's
# configured commands on the checked-out PR head with nothing of the job. Same contract, same arguments, same exit status:
#   sandboxed-macos.sh '<command>' [<directory>]
#   sandboxed-macos.sh --setup <script> [<directory>]
#   sandboxed-macos.sh --provision        (once per job, by the environment action, before any repository code)
#
# macOS has no namespaces, so the sandbox is two layers, and the platform check (docs/design.md, "macOS runners") showed that
# both are needed:
# - A user of its own, factory-sbx, with no sudo rights and nothing in the runner's groups. The runner's user can read the
#   environment of its own processes (KERN_PROCARGS2, which no Seatbelt rule stops), attach a debugger to them (SIP is off and
#   developer mode on), signal them and reach its launchd and GUI session; another user can do none of that, and its sudo asks
#   for a password it does not have.
# - A Seatbelt profile (sandbox-exec) on top: writes only to the workspace, the sandbox's home and its own per-user temp
#   directories; the runner's home (the runner temp directory, the tool cache's writable copy, git credentials, the runner's
#   own files) unreadable apart from the workspace and the tool cache; no setuid program (sudo, su) can start at all; no Apple
#   events, no LaunchServices, no process information about anything outside the sandbox.
# The command starts with a clean environment (PATH, HOME, TMPDIR, LANG, CI). The home is a directory of the user's own that
# lasts for the whole job, as on Linux. The network stays on. Every process of the user is killed when the command ends, so
# nothing it started outlives it (bubblewrap's --die-with-parent): a later call, and the checks made between two calls, see a
# workspace that nothing is changing.
#
# The directory is relative to the workspace, without `..`, and with no link in any component, checked on every call. --setup
# runs a script from the protected copy at $RUNNER_TEMP/factory-setup, which the profile makes readable to that call only, and
# which neither the user (the copy is the runner's, mode 0555) nor the profile lets it write.
# Bash 3.2 (/bin/bash on macOS): no associative arrays, and no "${a[@]}" of an empty array under set -u.
set -euo pipefail
SANDBOX_USER=factory-sbx
SANDBOX_ROOT=/private/var/factory-sandbox
SANDBOX_HOME=$SANDBOX_ROOT/home
usage() { echo "usage: sandboxed-macos.sh '<command>' [<directory>] | sandboxed-macos.sh --setup <script> [<directory>] | sandboxed-macos.sh --provision" >&2; exit 2; }
[[ $# -ge 1 && -n "$1" ]] || usage
[[ "$(uname -s)" == Darwin ]] || { echo "sandboxed-macos.sh: this is the macOS sandbox; on Linux use sandboxed.sh" >&2; exit 2; }

# Kills every process of the sandbox user and waits until none is left.
reap() {
  local i=0
  sudo -n /usr/bin/pkill -9 -U "$SANDBOX_USER" 2>/dev/null || true
  while /usr/bin/pgrep -U "$SANDBOX_USER" >/dev/null 2>&1; do
    i=$((i + 1))
    [[ $i -le 100 ]] || { echo "sandboxed-macos.sh: processes of $SANDBOX_USER survived a kill" >&2; return 1; }
    sudo -n /usr/bin/pkill -9 -U "$SANDBOX_USER" 2>/dev/null || true
    sleep 0.1
  done
}

# --provision: the user, its group and its home. Idempotent; needs the runner's passwordless sudo, which the sandboxed command
# never gets. The id is the first free one from 600, for the user and its own group alike.
if [[ "$1" == --provision ]]; then
  [[ $# -eq 1 ]] || usage
  if ! id "$SANDBOX_USER" >/dev/null 2>&1; then
    uid=600
    while dscl . -search /Users UniqueID "$uid" | grep -q . || dscl . -search /Groups PrimaryGroupID "$uid" | grep -q .; do uid=$((uid + 1)); done
    sudo -n dscl . -create "/Groups/$SANDBOX_USER" PrimaryGroupID "$uid"
    sudo -n dscl . -create "/Users/$SANDBOX_USER"
    sudo -n dscl . -create "/Users/$SANDBOX_USER" UniqueID "$uid"
    sudo -n dscl . -create "/Users/$SANDBOX_USER" PrimaryGroupID "$uid"
    sudo -n dscl . -create "/Users/$SANDBOX_USER" UserShell /bin/bash
    sudo -n dscl . -create "/Users/$SANDBOX_USER" NFSHomeDirectory "$SANDBOX_HOME"
    sudo -n dscl . -create "/Users/$SANDBOX_USER" IsHidden 1
    sudo -n dscl . -create "/Users/$SANDBOX_USER" Password '*'
  fi
  # Not in sudoers, and in no group of the runner's (admin, staff): it can read only what is readable to anyone.
  for g in admin staff wheel _developer; do
    if dseditgroup -o checkmember -m "$SANDBOX_USER" "$g" >/dev/null 2>&1; then echo "sandboxed-macos.sh: $SANDBOX_USER is in the group $g" >&2; exit 1; fi
  done
  sudo -n mkdir -p "$SANDBOX_HOME/tmp"
  sudo -n chown -R "$SANDBOX_USER:$SANDBOX_USER" "$SANDBOX_HOME"
  sudo -n chmod 700 "$SANDBOX_HOME"
  # The workspace belongs to the runner and the user writes it, so git would call it unsafe. The user's own setting, in its own home.
  printf '[safe]\n\tdirectory = *\n' | sudo -n -u "$SANDBOX_USER" tee "$SANDBOX_HOME/.gitconfig" >/dev/null
  # SwiftPM and Xcode sandbox a package manifest with sandbox-exec, which cannot start inside this sandbox. For xcodebuild these
  # user defaults turn that off; `swift build` and `swift test` need --disable-sandbox in the configured command.
  for key in IDEPackageSupportDisableManifestSandbox IDEPackageSupportDisablePluginExecutionSandbox; do
    sudo -n -u "$SANDBOX_USER" env -i HOME="$SANDBOX_HOME" /usr/bin/defaults write com.apple.dt.Xcode "$key" -bool YES
  done
  if sudo -n -u "$SANDBOX_USER" sudo -n true 2>/dev/null; then echo "sandboxed-macos.sh: $SANDBOX_USER can use sudo" >&2; exit 1; fi
  echo "sandboxed-macos.sh: $SANDBOX_USER ($(id -u "$SANDBOX_USER")) is ready"
  exit 0
fi

mode='command'
if [[ "$1" == --setup ]]; then
  mode=setup
  shift
  [[ $# -ge 1 && $# -le 2 ]] || usage
else
  [[ $# -le 2 ]] || usage
fi
: "${GITHUB_WORKSPACE:?}" "${RUNNER_TEMP:?}" "${HOME:?}"
id "$SANDBOX_USER" >/dev/null 2>&1 || { echo "sandboxed-macos.sh: the sandbox user $SANDBOX_USER does not exist: the environment action provisions it" >&2; exit 2; }

# Every component of <relative> below <base> exists and is a real directory or file: none is a symbolic link.
no_links() {
  local at="$1" part
  local -a parts
  IFS=/ read -ra parts <<< "$2"
  for part in "${parts[@]}"; do
    at="$at/$part"
    [[ ! -L "$at" ]] || { echo "sandboxed-macos.sh: a link is not allowed in the path: $2" >&2; return 1; }
  done
}

# A path under a base: relative, plain, and not able to climb or to look like an option.
plain() {
  case "$1" in
    '' | /* | -* | */ | *$'\n'* | . | .. | ./* | */./* | */. | ../* | */.. | */../*) return 1 ;;
  esac
}

real() { (cd -P -- "$1" 2>/dev/null && pwd -P); }

# Nothing of an earlier call may still be running while this one checks the directory.
reap

workdir="${2-.}"
case "$workdir" in
  '' | /* | -* | *$'\n'* | .. | ../* | */.. | */../*) echo "sandboxed-macos.sh: the directory must be relative to the workspace, without '..': $workdir" >&2; exit 2 ;;
esac
root=$(real "$GITHUB_WORKSPACE") || { echo "sandboxed-macos.sh: no workspace: $GITHUB_WORKSPACE" >&2; exit 2; }
chdir="$root"
if [[ "$workdir" != . ]]; then
  no_links "$root" "$workdir" || exit 2
  chdir=$(real "$root/$workdir") || { echo "sandboxed-macos.sh: no such directory in the workspace: $workdir" >&2; exit 2; }
  [[ "$chdir" == "$root" || "$chdir" == "$root"/* ]] || { echo "sandboxed-macos.sh: the directory leaves the workspace: $workdir" >&2; exit 2; }
fi

temp=$(real "$RUNNER_TEMP") || { echo "sandboxed-macos.sh: no runner temp directory: $RUNNER_TEMP" >&2; exit 2; }
home=$(real "$HOME") || { echo "sandboxed-macos.sh: no home: $HOME" >&2; exit 2; }
toolcache=$(real "${RUNNER_TOOL_CACHE:-$home/hostedtoolcache}" || true)
# Profile parameters are strings in a Scheme-like language: refuse a path that would need quoting rather than quote it.
for p in "$root" "$temp" "$home" "$toolcache"; do
  case "$p" in *'"'* | *\\* | *$'\n'*) echo "sandboxed-macos.sh: a path the sandbox cannot name: $p" >&2; exit 2 ;; esac
done

setup_rule=""
if [[ "$mode" == setup ]]; then
  plain "$1" || { echo "sandboxed-macos.sh: the setup script must be a plain relative path: $1" >&2; exit 2; }
  setup_root="$temp/factory-setup"
  [[ -d "$setup_root" && ! -L "$setup_root" ]] || { echo "sandboxed-macos.sh: the protected setup copy is missing: $setup_root" >&2; exit 2; }
  no_links "$setup_root" "$1" || exit 2
  [[ -f "$setup_root/$1" ]] || { echo "sandboxed-macos.sh: no such setup script in the protected copy: $1" >&2; exit 2; }
  setup_rule="(allow file-read* (subpath \"$setup_root\"))"
  run=(/bin/bash --noprofile --norc "$setup_root/$1")
else
  [[ -n "$1" ]] || usage
  run=(/bin/bash -c "$1")
fi

# The user reaches the workspace and the setup copy: `search` (no listing) on every directory above them that the runner owns, and
# read and write on the workspace itself, inherited by everything created in it. The runner's own user gets the same inherited
# entry, so that what the sandbox creates the job can still remove. The tree is granted once, by the first call of the job, before
# any repository process has run (reap above), without following a link (find -P); the files created later inherit the entry.
# On macOS list, add_file, search and add_subdirectory are the bits read, write, execute and append are on a file, so the inherited
# entry gives a new file the same access.
ace_file="read,write,append,execute,delete,readattr,writeattr,readextattr,writeextattr,readsecurity"
ace_dir="list,add_file,search,delete,add_subdirectory,delete_child,readattr,writeattr,readextattr,writeextattr,readsecurity,file_inherit,directory_inherit"
me=$(id -un)
# `ls -le` of one path is the way to read its access control list on macOS.
# shellcheck disable=SC2010
grant_search() {
  local p="$1"
  while [[ "$p" != / ]]; do
    p=$(dirname "$p")
    if [[ -O "$p" ]] && ! ls -led "$p" 2>/dev/null | grep -q "user:$SANDBOX_USER allow search"; then chmod +a "user:$SANDBOX_USER allow search" "$p"; fi
  done
}
grant_search "$root"
[[ "$mode" != setup ]] || grant_search "$setup_root/$1"
# shellcheck disable=SC2010
if ! ls -led "$root" | grep -q "user:$SANDBOX_USER allow list"; then
  for who in "$SANDBOX_USER" "$me"; do
    find -P "$root" -type d -exec chmod +a "user:$who allow $ace_dir" {} +
    find -P "$root" ! -type d ! -type l -exec chmod +a "user:$who allow $ace_file" {} +
  done
fi

# The workspace's ancestors are named for their metadata only, so that a path into it resolves.
ancestors=""
p="$root"
while [[ "$p" != / ]]; do
  p=$(dirname "$p")
  ancestors="$ancestors (literal \"$p\")"
done

# Seatbelt: the last rule that matches decides. Writes: the workspace, the home, the user's own per-user directories under
# /private/var/folders (whose permissions keep every other user's out) and devices. Not /private/tmp or /private/var/tmp: they are
# shared with the runner, so neither is readable or writable. Reads: everything except the runner's home and temp directory, then
# back the workspace (read and write) and the tool cache (read), and the runner temp directory denied again over all of them,
# apart from the setup copy for a setup script.
profile="(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath \"$root\") (subpath \"$SANDBOX_HOME\") (subpath \"/private/var/folders\") (subpath \"/dev\"))
(deny file-read* file-write* (subpath \"$home\") (subpath \"/private/tmp\") (subpath \"/private/var/tmp\"))
(allow file-read-metadata$ancestors)
(allow file-read* file-write* (subpath \"$root\"))
${toolcache:+(allow file-read* (subpath \"$toolcache\"))}
(deny file-read* file-write* (subpath \"$temp\"))
$setup_rule
(deny process-info* (target others))
(deny appleevent-send)
(deny lsopen)
(deny mach-lookup (global-name \"com.apple.coreservices.launchservicesd\"))"

# sudo starts the user's process with an empty environment (env -i before it, and env -i after it), so that neither sudo nor the
# command holds anything of the job. The command's status is passed on once every process of the user is gone.
status=0
(cd "$chdir" && exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n -u "$SANDBOX_USER" -- \
  /usr/bin/env -i PATH="$PATH" HOME="$SANDBOX_HOME" TMPDIR="$SANDBOX_HOME/tmp/" LANG=en_US.UTF-8 CI=true \
  /usr/bin/sandbox-exec -p "$profile" "${run[@]}") || status=$?
if ! reap; then [[ $status -ne 0 ]] || status=1; fi
exit "$status"
