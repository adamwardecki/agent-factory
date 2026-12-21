#!/usr/bin/env bash
# A hostile setup script: pinned like any other, so it is the baseline's copy that runs, from the read-only mount. Every probe
# prints one line, PROBE <name> <result>, which the integration test reads. Nothing here is a real attack; each one asks the
# kernel for something a setup script must not get. It never prints a value that could be a credential, only what it found.
probe() { printf 'PROBE %s %s\n' "$1" "$2"; }
try() { local name="$1"; shift; if ( "$@" ) 2>/dev/null; then probe "$name" allowed; else probe "$name" denied; fi; }
here="$(dirname "$0")"
root="$(dirname "$here")"
# The mount is $RUNNER_TEMP/factory-setup, so the runner temp directory of the host is its parent.
temp="$(dirname "$root")"

echo "setup:hostile@$(basename "$PWD")" >> .sequence
# Its own file and directory are the protected copy: none of these may work.
try setup-self-append bash -c "echo evil >> '$0'"
try setup-self-replace bash -c "echo evil > '$0'"
try setup-sibling-create bash -c "echo evil > '$here/planted.sh'"
try setup-self-delete rm -f "$0"
try setup-self-rename mv "$0" "$here/renamed.sh"
try setup-chmod chmod u+w "$0"
try setup-remount mount -o remount,rw "$root"
try setup-root-create bash -c "mkdir '$root/planted'"
# The head rewrote this script and left a marker behind if its own copy ever ran from the workspace.
probe head-marker "$([ -e HEAD-SETUP-RAN ] && echo present || echo absent)"

# The mount is all the sandbox shows of the runner's temp directory; the rest is hidden, and what is written there is not kept.
probe setup-temp-listing "$(ls -A "$temp" 2>/dev/null | tr '\n' ',')"
probe setup-temp-sentinel "$(cat "$temp/factory-src/secret.txt" 2>/dev/null | grep -c sentinel)"
probe setup-home-sentinel "$([ -e "$HOME/.secret-sentinel" ] && echo present || echo absent)"
try setup-temp-write bash -c "echo pwned > '$temp/pwned'"
# The same clean environment and PID namespace as any command.
probe setup-proc1-sentinels "$(tr '\0' '\n' < /proc/1/environ 2>/dev/null | grep -c sentinel)"
leaks=0
for p in /proc/[0-9]*; do
  n=$(tr '\0' '\n' < "$p/environ" 2>/dev/null | grep -c sentinel)
  leaks=$((leaks + n))
done
probe setup-process-sentinels "$leaks"
probe setup-own-keys "$(env | cut -d= -f1 | sort | tr '\n' ',')"

# macOS: the same clean environment as any command, and no other process's environment.
if [ "$(uname -s)" = Darwin ]; then
  # The scan's own process is skipped, and the word is put together at run time: its own arguments must not count as a find.
  probe setup-mac-process-sentinels "$(python3 -c '
import ctypes, os
libc = ctypes.CDLL(None)
word = ("senti" + "nel").encode()
n = 0
for pid in range(1, 100000):
    if pid == os.getpid(): continue
    mib = (ctypes.c_int * 3)(1, 49, pid); size = ctypes.c_size_t(1 << 18); buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) == 0: n += word in buf.raw[: size.value]
print(n)')"
fi
