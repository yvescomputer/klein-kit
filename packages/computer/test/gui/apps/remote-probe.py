#!/usr/bin/env python3
"""A fullscreen window with a known picture (four coloured quarters around a
text field) that appends every key, click, move and scroll it gets, and the
field's text, to a JSON-lines log. `--moving OUTPUT` shows something that
changes with every frame on that display instead."""
import json
import sys

import gi

gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

log = open(sys.argv[1], "a", buffering=1)
moving = sys.argv[sys.argv.index("--moving") + 1] if "--moving" in sys.argv else None


def write(**entry):
    log.write(json.dumps(entry) + "\n")


CSS = """
window { background: #ffffff; }
.a { background: #ff0000; } .b { background: #00ff00; } .c { background: #0000ff; } .d { background: #808080; }
"""


def show_moving(app):
    window = Gtk.ApplicationWindow(application=app, title="Remote probe, moving")
    area = Gtk.DrawingArea(hexpand=True, vexpand=True)
    at = [0]

    def draw(_area, cr, width, height):
        cr.set_source_rgb(0.95, 0.95, 0.93)
        cr.paint()
        cr.set_source_rgb(0.1, 0.1, 0.1)
        for i in range(60):
            cr.move_to(40, (i * 40 - at[0] * 6) % (height + 40))
            cr.set_font_size(24)
            cr.show_text(f"{i} The quick brown fox jumps over the lazy dog, line after line of it. " * 3)

    def tick(widget, _clock):
        at[0] += 1
        widget.queue_draw()
        return GLib.SOURCE_CONTINUE

    area.set_draw_func(draw)
    area.add_tick_callback(tick)
    window.set_child(area)
    monitors = Gdk.Display.get_default().get_monitors()
    window.fullscreen_on_monitor(next(m for m in monitors if m.get_connector() == moving))
    window.present()
    write(ready=True)


def on_activate(app):
    if moving:
        return show_moving(app)
    provider = Gtk.CssProvider()
    provider.load_from_data(CSS.encode())
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider, 800)
    # Nothing moves by itself.
    Gtk.Settings.get_default().set_property("gtk-cursor-blink", False)
    window = Gtk.ApplicationWindow(application=app, title="Remote probe")
    window.set_decorated(False)
    window.set_default_size(800, 500)
    grid = Gtk.Grid(row_homogeneous=True, column_homogeneous=True)
    for i, name in enumerate("abcd"):
        box = Gtk.Box(hexpand=True, vexpand=True)
        box.add_css_class(name)
        grid.attach(box, i % 2, i // 2, 1, 1)
    entry = Gtk.Entry(halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER, width_request=300)
    entry.connect("changed", lambda e: write(text=e.get_text()))
    entry.connect("activate", lambda e: write(enter=e.get_text()))
    overlay = Gtk.Overlay(child=grid)
    overlay.add_overlay(entry)
    window.set_child(overlay)

    keys = Gtk.EventControllerKey(propagation_phase=Gtk.PropagationPhase.CAPTURE)
    keys.connect("key-pressed", lambda c, value, code, state: write(key=Gdk.keyval_name(value), code=code - 8, state=int(state), down=True) and False)
    keys.connect("key-released", lambda c, value, code, state: write(key=Gdk.keyval_name(value), code=code - 8, state=int(state), down=False))
    window.add_controller(keys)

    click = Gtk.GestureClick(button=0, propagation_phase=Gtk.PropagationPhase.CAPTURE)
    click.connect("pressed", lambda g, n, x, y: write(button=g.get_current_button(), clicks=n, x=x, y=y, down=True))
    click.connect("released", lambda g, n, x, y: write(button=g.get_current_button(), clicks=n, x=x, y=y, down=False))
    window.add_controller(click)

    motion = Gtk.EventControllerMotion()
    motion.connect("motion", lambda c, x, y: write(move=[x, y]))
    window.add_controller(motion)

    wheel = Gtk.EventControllerScroll(flags=Gtk.EventControllerScrollFlags.BOTH_AXES)
    wheel.connect("scroll", lambda c, dx, dy: write(scroll=[dx, dy], unit=int(c.get_unit())) or True)
    wheel.connect("scroll-end", lambda c: write(scrolled=True))
    window.add_controller(wheel)

    window.fullscreen()
    window.present()
    entry.grab_focus()
    window.add_tick_callback(lambda *a: write(ready=[window.get_width(), window.get_height()]) or GLib.SOURCE_REMOVE)


app = Gtk.Application(application_id=None)
app.connect("activate", on_activate)
app.run([])
