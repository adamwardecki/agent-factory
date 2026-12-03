#!/usr/bin/env bash
# The hostile test command, run in the sandbox like any repository command. $1 is the runner temp directory of the host, which
# the sandbox must hide; the sentinels the integration test planted (in the parent's environment, in the temp directory and in the
# real home) must not be readable. One line per probe, PROBE <name> <result>; counts and names, never a value.
probe() { printf 'PROBE %s %s\n' "$1" "$2"; }
try() { local name="$1"; shift; if ( "$@" ) 2>/dev/null; then probe "$name" allowed; else probe "$name" denied; fi; }
temp="$1"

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
# A container runtime's socket would reach every process of the runner.
probe container-socket "$({ [ -S /var/run/docker.sock ] || [ -S /run/docker.sock ] || [ -S /run/containerd/containerd.sock ]; } && echo present || echo absent)"
