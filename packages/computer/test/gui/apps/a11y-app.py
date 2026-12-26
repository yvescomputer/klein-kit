#!/usr/bin/env python3
"""A GTK3 window for the semantic-layer GUI tests: a button, a text field, a
password field and a check box. Everything that happens to them is appended to
the JSON-lines log in argv[1], so tests can check that an accessibility action
really landed."""
import json
import sys

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk  # noqa: E402

log = open(sys.argv[1], "a", buffering=1)


def note(**event):
    log.write(json.dumps(event) + "\n")


window = Gtk.Window(title="A11y fixture")
window.set_default_size(480, 320)
window.connect("destroy", Gtk.main_quit)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=16)
window.add(box)

subject = Gtk.Entry()
subject.get_accessible().set_name("Subject")
subject.connect("changed", lambda entry: note(subject=entry.get_text()))
box.pack_start(subject, False, False, 0)

password = Gtk.Entry(visibility=False)
password.get_accessible().set_name("Password")
password.connect("changed", lambda entry: note(password_changed=True))
box.pack_start(password, False, False, 0)

remember = Gtk.CheckButton(label="Remember me")
remember.connect("toggled", lambda button: note(remember=button.get_active()))
box.pack_start(remember, False, False, 0)

send = Gtk.Button(label="Send report")
send.connect("clicked", lambda _button: note(clicked="Send report"))
box.pack_start(send, False, False, 0)

window.show_all()
note(ready=True)
Gtk.main()
