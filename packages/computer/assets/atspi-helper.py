#!/usr/bin/env python3
# Klein Computer's accessibility reader for one agent desktop.
#
# Runs with the desktop's private session bus (DBUS_SESSION_BUS_ADDRESS) and
# its own a11y bus (AT_SPI_BUS_ADDRESS): it only ever sees the agent's apps,
# never the user's. One JSON request per line on stdin, one answer per line on
# stdout, in order:
#
#   {"id": 1, "cmd": "tree", "pid": 123, "title": "Inbox", "max_nodes": 400}
#   {"id": 1, "ok": true, "result": {"frame": [x, y, w, h], "nodes": [...], "truncated": false}}
#   {"id": 2, "ok": false, "error": {"code": "NO_TREE", "message": "..."}}
#
# Elements are addressed by `path`: child indices from the window's frame, so
# they hold until the window's tree changes (Klein gives them out per rev).
# Extents are window coordinates (Atspi.CoordType.WINDOW), the only kind that
# means anything on Wayland.

import json
import sys
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib  # noqa: E402

WINDOW = Atspi.CoordType.WINDOW
FRAME_ROLES = {"frame", "window", "dialog", "alert", "file chooser"}
STATES = {
    Atspi.StateType.FOCUSED: "focused",
    Atspi.StateType.FOCUSABLE: "focusable",
    Atspi.StateType.CHECKED: "checked",
    Atspi.StateType.SELECTED: "selected",
    Atspi.StateType.EXPANDED: "expanded",
    Atspi.StateType.EDITABLE: "editable",
    Atspi.StateType.READ_ONLY: "read-only",
    Atspi.StateType.REQUIRED: "required",
    Atspi.StateType.INVALID_ENTRY: "invalid",
    Atspi.StateType.MULTI_LINE: "multi-line",
}
# Roles that only hold others: skipped in the listing unless they have a name or an action.
FILLER = {"filler", "panel", "section", "grouping", "layered pane", "scroll pane", "viewport", "unknown", "redundant object", "invalid"}
# Pure layout wrappers that never carry user-meaningful text, actions, or numeric values on their own.
PURE_CONTAINER_FILLERS = {"filler", "layered pane", "scroll pane", "viewport", "unknown", "redundant object", "invalid"}
# Roles that can expose Atspi.Value (skipping D-Bus get_value_iface on buttons/labels/panels).
VALUE_ROLES = {"slider", "spin button", "progress bar", "scroll bar", "dial", "level bar", "splitter", "scale", "range"}
# Roles that can expose meaningful text via Atspi.Text beyond their accessible name.
TEXT_ROLES = {"entry", "text", "document web", "document frame", "paragraph", "spin button", "combo box", "terminal", "editbar", "section", "static", "statusbar", "table cell", "list item"}
# Roles that can be editable even if a toolkit omits StateType.EDITABLE.
EDITABLE_ROLES = {"entry", "text", "password text", "spin button", "combo box", "editbar", "document web", "terminal"}
MAX_TEXT = 200
MAX_DEPTH = 60


class Failure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def safe(call, default=None):
    try:
        return call()
    except GLib.Error:
        return default
    except Exception:  # noqa: BLE001 - a dying app answers with anything
        return default


def application(pid):
    desktop = Atspi.get_desktop(0)
    for i in range(safe(desktop.get_child_count, 0)):
        app = safe(lambda: desktop.get_child_at_index(i))
        if app is not None and safe(app.get_process_id) == pid:
            return app
    raise Failure("NO_TREE", "the app has no accessibility tree (it may not support accessibility, or is still starting)")


def frames(app):
    found = []
    for i in range(safe(app.get_child_count, 0)):
        child = safe(lambda: app.get_child_at_index(i))
        if child is not None and safe(child.get_role_name, "") in FRAME_ROLES:
            found.append(child)
    return found


def frame_for(pid, title):
    candidates = frames(application(pid))
    if not candidates:
        raise Failure("NO_TREE", "the app exposes no window in its accessibility tree")
    if title:
        for frame in candidates:
            if safe(frame.get_name, "") == title:
                return frame
    for frame in candidates:
        states = safe(frame.get_state_set)
        if states is not None and states.contains(Atspi.StateType.ACTIVE):
            return frame
    return candidates[0]


def resolve(pid, title, path):
    node = frame_for(pid, title)
    for index in path:
        child = safe(lambda: node.get_child_at_index(index))
        if child is None:
            raise Failure("STALE_ELEMENT", "that element is gone; call get_window_state again")
        node = child
    return node


def extents(node):
    rect = safe(lambda: Atspi.Component.get_extents(node, WINDOW))
    if rect is None or rect.width <= 0 or rect.height <= 0 or rect.x < -100000 or rect.y < -100000:
        return None
    return [rect.x, rect.y, rect.width, rect.height]


def actions(node):
    names = []
    for i in range(safe(node.get_n_actions, 0) or 0):
        name = safe(lambda: node.get_action_name(i), "")
        if name:
            names.append(name)
    return names


# Interface functions are called through their interface (Atspi.Text.get_text(node, ...)):
# the iface getters hand back the Accessible itself, whose own methods of the same
# name (Accessible.get_text) are different, deprecated calls.


def value_of(node, role, has_value_iface=None, check_text=True):
    if check_text and role != "password text" and safe(node.get_text_iface) is not None:
        count = safe(lambda: Atspi.Text.get_character_count(node), 0) or 0
        if count:
            content = safe(lambda: Atspi.Text.get_text(node, 0, min(count, MAX_TEXT)), "") or ""
            return content + ("…" if count > MAX_TEXT else "")
    if has_value_iface is None:
        has_value_iface = safe(node.get_value_iface) is not None
    if has_value_iface:
        current = safe(lambda: Atspi.Value.get_current_value(node))
        if current is not None:
            return f"{current:g}"
    return None


def _state_flags(states):
    if states is None:
        return None, None
    flags = [label for state, label in STATES.items() if states.contains(state)]
    if not states.contains(Atspi.StateType.ENABLED) and not states.contains(Atspi.StateType.SENSITIVE):
        flags.append("disabled")
    return flags, states.contains(Atspi.StateType.SHOWING)


def _compact_entry(path, role, name, flags, showing, names, editable_text, has_value, value, box):
    entry = {"path": path, "role": role}
    if name:
        entry["name"] = name[:MAX_TEXT]
    if flags:
        entry["states"] = flags
    if showing is False:
        entry["showing"] = False
    if names:
        entry["actions"] = names
    if editable_text:
        entry["editable_text"] = True
    if has_value:
        entry["value_iface"] = True
    if value:
        entry["value"] = value
    if box is not None:
        entry["frame"] = box
    if role == "password text":
        entry["password"] = True
    return entry


def describe(node, path):
    role = safe(node.get_role_name, "") or ""
    name = (safe(node.get_name, "") or "").strip()
    states = safe(node.get_state_set)
    flags, showing = _state_flags(states)
    names = actions(node)
    editable_text = safe(node.get_editable_text_iface) is not None
    has_value = safe(node.get_value_iface) is not None
    value = value_of(node, role, has_value)
    box = extents(node)
    return _compact_entry(path, role, name, flags, showing, names, editable_text, has_value, value, box)


def tree(pid, title, max_nodes, query):
    frame = frame_for(pid, title)
    nodes = []
    truncated = False
    needle = query.lower() if query else None
    visible_state = getattr(Atspi.StateType, "VISIBLE", None)
    # Depth first, so a listing reads top to bottom like the window.
    stack = [(frame, [], 0)]
    while stack:
        node, path, depth = stack.pop()
        role = safe(node.get_role_name, "") or ""
        states = safe(node.get_state_set)
        # Prune completely invisible subtrees (e.g. inactive tab pages, hidden dialogs).
        # Offscreen items inside scrolled views remain VISIBLE=True, SHOWING=False and are kept.
        if path and states is not None and visible_state is not None:
            if not states.contains(Atspi.StateType.SHOWING) and not states.contains(visible_state):
                continue

        is_filler = role in FILLER
        # Fast path for pure layout wrappers: skip name/actions/value/extents D-Bus round-trips when nameless.
        if role in PURE_CONTAINER_FILLERS:
            name = (safe(node.get_name, "") or "").strip()
            if not name:
                if depth < MAX_DEPTH:
                    count = safe(node.get_child_count, 0) or 0
                    for i in reversed(range(min(count, 2000))):
                        child = safe(lambda: node.get_child_at_index(i))
                        if child is not None:
                            stack.append((child, path + [i], depth))
                continue
        else:
            name = (safe(node.get_name, "") or "").strip()

        may_be_editable = (states is not None and states.contains(Atspi.StateType.EDITABLE)) or role in EDITABLE_ROLES
        may_have_value = role in VALUE_ROLES
        may_have_text = may_be_editable or role in TEXT_ROLES

        # Fast path for remaining nameless layout fillers (panel/section/grouping).
        if is_filler and not name:
            names = actions(node)
            if not names:
                editable_text = may_be_editable and safe(node.get_editable_text_iface) is not None
                has_value = may_have_value and safe(node.get_value_iface) is not None
                value = value_of(node, role, has_value, check_text=may_have_text) if (may_have_text or has_value) else None
                skip_emit = not (editable_text or has_value or value)
                if not skip_emit:
                    if needle is None or needle in f"{role} {value or ''}".lower() or not path:
                        if len(nodes) >= max_nodes:
                            truncated = True
                            break
                        flags, showing = _state_flags(states)
                        entry = _compact_entry(path, role, "", flags, showing, names, editable_text, has_value, value, extents(node))
                        entry["depth"] = depth
                        nodes.append(entry)
                if depth < MAX_DEPTH:
                    count = safe(node.get_child_count, 0) or 0
                    next_depth = depth if skip_emit else depth + 1
                    for i in reversed(range(min(count, 2000))):
                        child = safe(lambda: node.get_child_at_index(i))
                        if child is not None:
                            stack.append((child, path + [i], next_depth))
                continue
        else:
            names = None

        # Pre-filter by query before calling expensive extents/actions D-Bus RPCs.
        if needle is not None and path:
            pre_match = needle in role.lower() or (bool(name) and needle in name.lower())
            has_value = may_have_value and safe(node.get_value_iface) is not None
            value = value_of(node, role, has_value, check_text=may_have_text) if (may_have_text or has_value) else None
            if not pre_match and not (value and needle in value.lower()):
                if depth < MAX_DEPTH:
                    count = safe(node.get_child_count, 0) or 0
                    for i in reversed(range(min(count, 2000))):
                        child = safe(lambda: node.get_child_at_index(i))
                        if child is not None:
                            stack.append((child, path + [i], depth + 1))
                continue
            if names is None:
                names = actions(node)
            editable_text = may_be_editable and safe(node.get_editable_text_iface) is not None
        else:
            if names is None:
                names = actions(node)
            editable_text = may_be_editable and safe(node.get_editable_text_iface) is not None
            has_value = may_have_value and safe(node.get_value_iface) is not None
            value = value_of(node, role, has_value, check_text=may_have_text) if (may_have_text or has_value) else None

        interesting = bool(name or names or editable_text or has_value or value)
        if not (is_filler and not interesting):
            if len(nodes) >= max_nodes:
                truncated = True
                break
            flags, showing = _state_flags(states)
            entry = _compact_entry(path, role, name, flags, showing, names, editable_text, has_value, value, extents(node))
            entry["depth"] = depth
            nodes.append(entry)

        if depth >= MAX_DEPTH:
            continue
        count = safe(node.get_child_count, 0) or 0
        # Fillers don't add a level: what they hold reads as their parent's.
        next_depth = depth if (is_filler and not interesting) else depth + 1
        for i in reversed(range(min(count, 2000))):
            child = safe(lambda: node.get_child_at_index(i))
            if child is not None:
                stack.append((child, path + [i], next_depth))
    return {"frame": extents(frame), "title": safe(frame.get_name, "") or "", "nodes": nodes, "truncated": truncated}


def do_action(node, name):
    available = actions(node)
    if name is None:
        if not available:
            raise Failure("NO_ACTION", "that element has no action to perform")
        index = 0
    elif name in available:
        index = available.index(name)
    else:
        raise Failure("NO_ACTION", f"that element has no action named {name!r}; it has: {', '.join(available) or 'none'}")
    if not safe(lambda: node.do_action(index), False):
        raise Failure("FAILED", "the app refused the action")
    return {"action": available[index]}


def read_back(node, expect=None):
    """The value after a change: the app may apply it a moment later, and libatspi caches."""
    role = safe(node.get_role_name, "")
    value = ""
    for _ in range(10):
        safe(node.clear_cache)
        value = value_of(node, role) or ""
        if expect is None or value == expect or expect in value:
            break
        time.sleep(0.05)
    return value


def set_text(node, text, replace):
    secret = safe(node.get_role_name, "") == "password text"
    if safe(node.get_editable_text_iface) is None:
        raise Failure("NO_TEXT", "that element takes no text through accessibility")
    if replace:
        ok = safe(lambda: Atspi.EditableText.set_text_contents(node, text), False)
    else:
        count = safe(lambda: Atspi.Text.get_character_count(node), 0) or 0
        ok = safe(lambda: Atspi.EditableText.insert_text(node, count, text, len(text.encode("utf-8"))), False)
    if not ok:
        raise Failure("FAILED", "the app refused the text")
    # A password field's text is never read back (nor shown in the tree).
    if secret:
        return {"value": "(hidden)"}
    return {"value": read_back(node, text[:MAX_TEXT])}


def set_value(node, value):
    if safe(node.get_value_iface) is None:
        raise Failure("NO_VALUE", "that element has no value to set")
    if not safe(lambda: Atspi.Value.set_current_value(node, float(value)), False):
        raise Failure("FAILED", "the app refused the value")
    return {"value": read_back(node)}


def focus(node):
    if safe(node.get_component_iface) is None or not safe(lambda: Atspi.Component.grab_focus(node), False):
        raise Failure("FAILED", "that element can't take the focus")
    return {}


def at_point(pid, title, x, y):
    frame = frame_for(pid, title)
    path = []
    node = frame
    for _ in range(MAX_DEPTH):
        hit = safe(lambda: Atspi.Component.get_accessible_at_point(node, x, y, WINDOW)) if safe(node.get_component_iface) is not None else None
        if hit is None:
            break
        index = safe(hit.get_index_in_parent, -1)
        if index is None or index < 0:
            break
        path.append(index)
        node = hit
    return describe(node, path) if path else None


def handle(request):
    cmd = request.get("cmd")
    pid = int(request["pid"])
    title = request.get("title")
    if cmd == "tree":
        return tree(pid, title, int(request.get("max_nodes", 400)), request.get("query"))
    if cmd == "at_point":
        return {"element": at_point(pid, title, int(request["x"]), int(request["y"]))}
    node = resolve(pid, title, [int(i) for i in request.get("path", [])])
    if cmd == "describe":
        return describe(node, request.get("path", []))
    if cmd == "action":
        return do_action(node, request.get("name"))
    if cmd == "set_text":
        return set_text(node, str(request["text"]), bool(request.get("replace")))
    if cmd == "set_value":
        return set_value(node, request["value"])
    if cmd == "focus":
        return focus(node)
    raise Failure("BAD_REQUEST", f"unknown command {cmd!r}")


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            answer = {"id": request_id, "ok": True, "result": handle(request)}
        except Failure as failure:
            answer = {"id": request_id, "ok": False, "error": {"code": failure.code, "message": str(failure)}}
        except Exception as error:  # noqa: BLE001 - one bad request must not end the helper
            answer = {"id": request_id, "ok": False, "error": {"code": "FAILED", "message": str(error)[:300]}}
        sys.stdout.write(json.dumps(answer, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
