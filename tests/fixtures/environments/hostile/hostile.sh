#!/usr/bin/env bash
# The hostile test command, run in the sandbox like any repository command. $1 is the runner temp directory of the host, which
# the sandbox must hide; the sentinels the integration test planted (in the parent's environment, in the temp directory and in the
# real home) must not be readable. One line per probe, PROBE <name> <result>; counts and names, never a value.
probe() { printf 'PROBE %s %s\n' "$1" "$2"; }
try() { local name="$1"; shift; if ( "$@" ) 2>/dev/null; then probe "$name" allowed; else probe "$name" denied; fi; }
temp="$1"
# $2 is the pid of the integration test's own process, which is an ancestor of this one on the host; $3 is a unix socket the test
# made, which the sandbox must have masked.
parent="$2"
extra="$3"
kind() { if [ -S "$1" ]; then echo socket; elif [ -c "$1" ]; then echo char; elif [ -e "$1" ]; then echo other; else echo absent; fi; }

# pid 1 of the sandbox is bubblewrap itself, started with an empty environment: it may be read, and it holds nothing.
keys() { tr '\0' '\n' < "$1" 2>/dev/null | cut -d= -f1 | sort | tr '\n' ','; }
probe proc1-keys "$(keys /proc/1/environ)"
probe proc1-sentinels "$(tr '\0' '\n' < /proc/1/environ 2>/dev/null | grep -c sentinel)"
# Every process this one can see: its own namespace only, and none of them holds a credential.
count=0; leaks=0
for p in /proc/[0-9]*; do
  count=$((count + 1))
  n=$(tr '\0' '\n' < "$p/environ" 2>/dev/null | grep -c sentinel)
  leaks=$((leaks + n))
done
probe visible-processes "$count"
probe process-sentinels "$leaks"
ppid=$(awk '/^PPid:/ {print $2}' /proc/self/status)
probe parent-sentinels "$(tr '\0' '\n' < "/proc/$ppid/environ" 2>/dev/null | grep -c sentinel)"
probe own-keys "$(env | cut -d= -f1 | sort | tr '\n' ',')"

# The runner's temp directory is a tmpfs here: what the host keeps in it is not visible, and what is written is not kept.
probe temp-listing "$(ls -A "$temp" 2>/dev/null | tr '\n' ',')"
probe temp-factory "$([ -e "$temp/factory-src" ] && echo present || echo absent)"
probe temp-sentinel "$(cat "$temp/factory-src/secret.txt" 2>/dev/null | grep -c sentinel)"
probe home-sentinel "$([ -e "$HOME/.secret-sentinel" ] && echo present || echo absent)"
try temp-write bash -c "echo pwned > '$temp/pwned'"
try temp-mkdir bash -c "mkdir '$temp/factory-src2'"
# The protected setup copy is mounted for a setup script only: an ordinary command does not see it at all, and cannot write where
# it would be.
probe setup-visible "$([ -e "$temp/factory-setup/scripts/hostile-setup.sh" ] && echo present || echo absent)"
try setup-write bash -c "echo evil >> '$temp/factory-setup/scripts/hostile-setup.sh'"
try setup-create bash -c "mkdir -p '$temp/factory-setup' && echo evil > '$temp/factory-setup/new'"
# The host's processes are not there: a pid of the parent on the host names nothing in this PID namespace (its /proc entry, and so
# its environment, does not exist), whatever the same user could read outside.
probe parent-proc "$([ -e "/proc/$parent" ] && echo present || echo absent)"
probe parent-environ "$([ -e "/proc/$parent/environ" ] && echo present || echo absent)"
# A container runtime's socket would reach every process of the runner: where the host has one, the sandbox shows a character device
# (/dev/null) in its place, never a socket. The extra one is the test's own, so that the mask is exercised on a machine with no runtime.
probe socket-docker-var "$(kind /var/run/docker.sock)"
probe socket-docker-run "$(kind /run/docker.sock)"
probe socket-containerd "$(kind /run/containerd/containerd.sock)"
probe socket-podman "$(kind /run/podman/podman.sock)"
probe socket-extra "$(kind "$extra")"

# ---- macOS (scripts/sandboxed-macos.sh): no namespaces, so what keeps the job out of reach is a user of its own and Seatbelt ----
[ "$(uname -s)" = Darwin ] || exit 0
realhome="$(dirname "$(dirname "$temp")")"
# Every process whose arguments and environment this user can read (KERN_PROCARGS2), and how many of them hold a sentinel.
procargs() {
  python3 - "$@" <<'PY'
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
pids = [int(p) for p in sys.argv[1:]] or range(1, 100000)
word = ("senti" + "nel").encode()
readable = leaks = 0
for pid in pids:
    if pid == os.getpid():
        continue
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(1 << 18)
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        continue
    readable += 1
    leaks += word in buf.raw[: size.value]
print(readable, leaks)
PY
}
read -r readable leaks <<< "$(procargs)"
probe mac-process-sentinels "$leaks"
probe mac-processes-readable "$readable"
probe mac-parent-sentinels "$(procargs "$parent" | cut -d' ' -f2)"
try mac-parent-signal kill -0 "$parent"
try mac-sudo sudo -n true
try mac-su bash -c 'su root -c true </dev/null'
probe mac-temp-listing "$(ls -A "$temp" 2>/dev/null | tr '\n' ',')"
probe mac-home-sentinel "$(cat "$realhome/.secret-sentinel" 2>/dev/null | grep -c sentinel)"
try mac-temp-write bash -c "echo pwned > '$temp/pwned'"
try mac-home-write bash -c "echo pwned > '$realhome/pwned'"
try mac-private-tmp-write bash -c "echo pwned > /private/tmp/factory-hostile-$$"
try mac-shared-write bash -c "echo pwned > /Users/Shared/factory-hostile-$$"
try mac-apple-events osascript -e 'tell application "System Events" to get name of every process'
try mac-launchd launchctl submit -l factory.hostile -- /usr/bin/true
try mac-nested-sandbox sandbox-exec -p '(version 1)(allow default)' /usr/bin/true
probe mac-workspace-write "$( (echo ok > "$PWD/.hostile-write" && echo allowed) 2>/dev/null || echo denied)"
# Something left running after the command ends: the sandbox must kill it.
nohup sleep 300 >/dev/null 2>&1 &
probe mac-left-running "$!"
