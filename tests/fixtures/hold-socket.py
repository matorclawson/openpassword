"""Holds a listening socket, as a service manager does, and runs one broker at a time on it.

    python3 hold-socket.py ADDRESS COMMAND [ARG...]     the port is appended to the command

Prints the port. Then, per input line: "start" runs the command with the socket as descriptor 3 and prints its first
line of output; "stop" sends SIGTERM and prints the exit status.
"""
import os
import signal
import socket
import sys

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
            output = os.fdopen(read)
            print(output.readline().strip(), flush=True)
        elif line.strip() == "stop":
            os.kill(child, signal.SIGTERM)
            status = os.waitpid(child, 0)[1]
            child = None
            output.close()
            print(os.waitstatus_to_exitcode(status), flush=True)
finally:
    if child:
        os.kill(child, signal.SIGKILL)
