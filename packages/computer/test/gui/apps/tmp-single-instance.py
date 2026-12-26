#!/usr/bin/env python3
"""A single-instance app locked by a unix socket in $TMPDIR, as Qt's
QLocalServer does it (QtSingleApplication, KDSingleApplication,
SingleApplication; sioyek): the first copy listens at $TMPDIR/<name> and logs
every message it receives; a later copy with the same $TMPDIR sends its
arguments there and exits. GUI tests use it to check that an agent desktop's
copy never reaches the user's."""
import json
import os
import socket
import sys

name, log, *args = sys.argv[1:]
path = os.path.join(os.environ.get("TMPDIR") or "/tmp", name)


def record(entry):
    with open(log, "a") as out:
        out.write(json.dumps({"pid": os.getpid(), **entry}) + "\n")


try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.connect(path)
        client.sendall(json.dumps(args).encode())
    sys.exit(0)
except (FileNotFoundError, ConnectionRefusedError):
    pass

try:
    os.unlink(path)
except FileNotFoundError:
    pass
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(path)
server.listen()
record({"primary": path})
while True:
    connection, _ = server.accept()
    with connection:
        data = b""
        while chunk := connection.recv(4096):
            data += chunk
    record({"received": json.loads(data or b"[]")})
