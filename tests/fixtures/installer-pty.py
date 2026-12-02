#!/usr/bin/env python3
"""Runs a command on a real pseudo-terminal and plays a scripted conversation with it.

Python standard library only (pty, os, select): the installer's prompts, Ctrl-C and end-of-input are terminal behavior,
and only a terminal exercises them. The scenario is a JSON file:

  argv, cwd, env      the command, where to run it, and its whole environment (nothing is inherited)
  timeout             seconds before the child is killed; the harness never waits longer than this
  steps               in order: wait until `expect` (a regular expression, matched against what the terminal has shown
                      since the previous step, with escape sequences removed) appears, record the files named in
                      `snapshot`, then type `send`

It prints one JSON object on stdout: exitCode (negative: killed by that signal), timedOut, failedStep (the index of the
`expect` that never appeared, or null), output (everything the terminal showed) and snapshots (one per step that asked).
"""
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ESCAPES = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Z0-9]|\x1b[=>]")


def shown(raw):
    return ESCAPES.sub("", raw.decode("utf-8", "replace")).replace("\r\n", "\n")


def snapshot(paths):
    files = {}
    for path in paths:
        try:
            with open(path, encoding="utf-8") as handle:
                files[path] = handle.read()
        except FileNotFoundError:
            files[path] = None
    return files


def main():
    with open(sys.argv[1], encoding="utf-8") as handle:
        scenario = json.load(handle)
    deadline = time.monotonic() + float(scenario.get("timeout", 30))
    pid, fd = pty.fork()
    if pid == 0:  # the child: its controlling terminal is the other end of the pty
        try:
            os.chdir(scenario["cwd"])
            os.execvpe(scenario["argv"][0], scenario["argv"], scenario["env"])
        except OSError as err:
            os.write(2, ("cannot start %s: %s\n" % (scenario["argv"][0], err)).encode())
            os._exit(127)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 100, 0, 0))

    raw = b""
    seen = 0  # how much of the shown text earlier steps have used
    steps = scenario.get("steps", [])
    step = 0
    snapshots = []
    failed = None
    status = None
    eof = False
    timed_out = False

    def read(wait):
        nonlocal raw, eof
        if eof:
            time.sleep(wait)
            return
        ready, _, _ = select.select([fd], [], [], wait)
        if not ready:
            return
        try:
            chunk = os.read(fd, 65536)
        except OSError as err:
            if err.errno != errno.EIO:  # EIO is how a pty reports that the child closed its end
                raise
            chunk = b""
        if chunk:
            raw += chunk
        else:
            eof = True

    def reap():
        nonlocal status
        if status is None:
            done, code = os.waitpid(pid, os.WNOHANG)
            if done:
                status = code

    while True:
        reap()
        if time.monotonic() > deadline:
            timed_out = True
            break
        if step < len(steps):
            found = re.search(steps[step]["expect"], shown(raw)[seen:])
            if found:
                seen += found.end()
                if steps[step].get("snapshot"):
                    snapshots.append({"step": step, "files": snapshot(steps[step]["snapshot"])})
                time.sleep(float(steps[step].get("delay", 0.05)))
                if "send" in steps[step]:
                    os.write(fd, steps[step]["send"].encode())
                step += 1
                continue
            if eof or status is not None:
                # Nothing more will come, but what it said last may not have been read yet.
                read(0.05)
                if not re.search(steps[step]["expect"], shown(raw)[seen:]):
                    failed = step
                    break
                continue
        elif eof:
            break
        read(0.05)

    if status is None:
        # Still running (timed out, or a step never matched): the child and anything it started are killed.
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            os.kill(pid, signal.SIGKILL)
        _, status = os.waitpid(pid, 0)
    try:
        os.close(fd)
    except OSError:
        pass
    json.dump(
        {
            "exitCode": os.waitstatus_to_exitcode(status),
            "timedOut": timed_out,
            "failedStep": failed,
            "output": shown(raw),
            "snapshots": snapshots,
        },
        sys.stdout,
    )


if __name__ == "__main__":
    main()
