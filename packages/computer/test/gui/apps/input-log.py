#!/usr/bin/env python3
"""Runs inside foot in an agent desktop: turns on SGR mouse reporting and
appends every mouse report and typed text to a JSON-lines log, so GUI tests
can check exactly what klein-input and wtype delivered."""
import json
import os
import re
import sys
import tty

log = open(sys.argv[1], "a", buffering=1)
cols, rows = os.get_terminal_size()
log.write(json.dumps({"size": [cols, rows]}) + "\n")
fd = sys.stdin.fileno()
tty.setraw(fd)
# 1000: clicks, 1002: motion while a button is held, 1006: SGR coordinates.
sys.stdout.write("\x1b[?1000h\x1b[?1002h\x1b[?1006h")
sys.stdout.flush()
log.write(json.dumps({"ready": True}) + "\n")

MOUSE = re.compile(rb"\x1b\[<(\d+);(\d+);(\d+)([Mm])")
pending = b""
while True:
    data = os.read(fd, 4096)
    if not data:
        break
    pending += data
    while pending:
        match = MOUSE.search(pending)
        if match:
            text, report, rest = pending[: match.start()], match, pending[match.end():]
        else:
            # Hold back a report that has not fully arrived yet.
            esc = pending.find(b"\x1b[<")
            text, report, rest = (pending[:esc], None, pending[esc:]) if esc >= 0 else (pending, None, b"")
        if text:
            try:
                log.write(json.dumps({"text": text.decode("utf-8")}) + "\n")
            except UnicodeDecodeError:
                break  # The rest of a multi-byte character is still on its way.
        if report:
            b, x, y = int(report[1]), int(report[2]), int(report[3])
            log.write(json.dumps({"button": b, "col": x, "row": y, "press": report[4] == b"M"}) + "\n")
        if not report and not text:
            break
        pending = rest
