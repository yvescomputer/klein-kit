#!/usr/bin/env python3
# A GTK 4 window that asks for the focus (xdg-activation) again a while
# after it opened: present-later.py <application id> <seconds>.
import sys

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import GLib, Gtk  # noqa: E402

app = Gtk.Application(application_id=sys.argv[1])


def on_activate(app):
    window = Gtk.ApplicationWindow(application=app, title="present-later")
    window.set_default_size(300, 200)
    window.present()

    def again():
        window.present()
        return False

    GLib.timeout_add(int(float(sys.argv[2]) * 1000), again)


app.connect("activate", on_activate)
app.run([])
