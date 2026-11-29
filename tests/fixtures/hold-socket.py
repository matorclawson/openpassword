"""Holds a listening socket, as a service manager does, and runs one broker at a time on it.

    python3 hold-socket.py ADDRESS COMMAND [ARG...]     the port is appended to the command

Prints the port. Then, per input line: "start" runs the command with the socket as descriptor 3 and prints its first
line of output ("silent" if none comes); "stop" sends SIGTERM and prints the exit status ("hung" if it does not exit); "wait" only waits for the exit and prints it.
Neither waits longer than WAIT seconds.
"""
import os
import select
import signal
import socket
import sys
import time

WAIT = 30


def reap(pid):
    end = time.monotonic() + WAIT
    while time.monotonic() < end:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            return os.waitstatus_to_exitcode(status)
        time.sleep(0.02)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    return "hung"


def first_line(fd):
    end = time.monotonic() + WAIT
    data = b""
    while b"\n" not in data:
        left = end - time.monotonic()
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            return "silent"
        chunk = os.read(fd, 4096)
        if not chunk:
            break
        data += chunk
    return data.split(b"\n")[0].decode().strip()

listener = socket.socket()
listener.bind((sys.argv[1], 0))
listener.listen(128)
port = listener.getsockname()[1]
print(port, flush=True)
child = output = None
try:
    for line in sys.stdin:
        if line.strip() == "start":
            read, write = os.pipe()
            child = os.fork()
            if child == 0:
                os.close(read)
                os.dup2(write, 1)
                if write != 1:
                    os.close(write)
                os.dup2(listener.fileno(), 3)
                os.set_inheritable(3, True)
                os.environ["LISTEN_PID"] = str(os.getpid())
                os.environ["LISTEN_FDS"] = "1"
                os.execvp(sys.argv[2], sys.argv[2:] + [str(port)])
            os.close(write)
            output = read
            print(first_line(output), flush=True)
        elif line.strip() in ("stop", "wait"):
            if line.strip() == "stop":
                os.kill(child, signal.SIGTERM)
            status = reap(child)
            child = None
            os.close(output)
            print(status, flush=True)
finally:
    if child:
        os.kill(child, signal.SIGKILL)
        os.waitpid(child, 0)
