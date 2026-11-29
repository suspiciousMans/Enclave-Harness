#!/usr/bin/env python3
"""Drive the full-screen Enclave TUI in a pty with scripted keystrokes, for the demo recording.
Usage: python3 demo/tui-demo.py <enclave args...>"""
import fcntl, os, pty, select, struct, sys, termios, time

COLS, ROWS = 120, 34
STEPS = [
    (2.5, "/"),            # open the command and skill menu
    (1.5, "meet"),
    (1.2, "\t"),           # complete /meeting-actions
    (0.6, "read the notes folder, then call write_file to save action-items.md (do not ask first)"),
    (0.8, "\r"),
    ("approve", "y"),       # approve the file write when the modal shows
    ("idle", ""),           # wait for the run to finish
    (3.0, "/log"),
    (0.8, "\r"),
    (4.0, "/exit"),
    (0.8, "\r"),
]

pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))

screen = b""
def pump(seconds):
    global screen
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                return False
            if not data:
                return False
            screen = (screen + data)[-20000:]
            sys.stdout.buffer.write(data)
            sys.stdout.flush()
    return True

def type_text(s):
    for ch in s:
        os.write(fd, ch.encode())
        pump(0.04)

deadline = time.time() + 30 * 60
for wait, keys in STEPS:
    if wait == "approve":
        # Wait for the permit slip. Small CPU models sometimes ask in words instead of calling the tool;
        # if the run ends without a permit, nudge once and wait again. Never type "y" into the composer.
        nudged = 0
        start = time.time()
        while time.time() < deadline and b"PERMIT" not in screen[-6000:]:
            if not pump(0.5):
                break
            if time.time() - start > 5 and b"READY" in screen[-1500:]:
                if nudged >= 2:
                    keys = ""
                    break
                nudged += 1
                pump(1.5)
                type_text("yes, save it: call write_file now with path action-items.md" if nudged == 1 else "do not ask again, just call the write_file tool now")
                pump(0.4)
                os.write(fd, b"\r")
                start = time.time()
        pump(1.5)
    elif wait == "idle":
        pump(1.0)
        while time.time() < deadline and b"READY" not in screen[-3000:]:
            if not pump(0.5):
                break
    else:
        pump(wait)
    if keys:
        type_text(keys) if len(keys) > 1 and keys not in ("\r", "\t") else os.write(fd, keys.encode())
pump(2)
try:
    os.waitpid(pid, 0)
except ChildProcessError:
    pass
