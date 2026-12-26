#!/usr/bin/env python3
"""A single-instance GApplication, like most GNOME apps: the first copy on a
session bus becomes primary and logs every activation it receives; a later
copy on the same bus hands its activation to the primary and exits. GUI tests
use it to check that an agent desktop's copy never reaches the user's."""
import json
import os
import sys

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio  # noqa: E402

app_id, log = sys.argv[1], sys.argv[2]
flags = getattr(Gio.ApplicationFlags, "DEFAULT_FLAGS", Gio.ApplicationFlags.FLAGS_NONE)
app = Gio.Application(application_id=app_id, flags=flags)


def activate(application):
    with open(log, "a") as out:
        out.write(json.dumps({"pid": os.getpid(), "activate": True}) + "\n")


def startup(application):
    # Only the primary starts up; it stays running until it is killed.
    application.hold()


app.connect("startup", startup)
app.connect("activate", activate)
sys.exit(app.run(None))
