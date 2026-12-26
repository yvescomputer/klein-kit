#!/bin/sh
# Fails when the macOS helper's sources call anything that reaches the user's
# seat without saying why. CI runs it; so can you:
#
#   sh apps/klein/native/klein-computer-mac/check-background.sh
#
# Never allowed, on any line: warping or detaching the pointer, posting to a
# system-wide event tap (the user's own input stream), AppleScript, and
# launching an app with activates = true. Klein's events go to one process
# (CGEventPostToPid) and its apps open behind the user's.
#
# Allowed only on a line that carries "klein-allow:" and a reason: activating
# or unhiding an app, raising a window or making it main (focus_window, keys
# for a window that is not the app's focused one, giving the user's focus
# back), and writing the pasteboard (paste, which restores it).

# Sources/KleinRemoteScreen is the exception, `--remote-screen`: a person
# driving the whole screen from another device. Its events do go to the
# system-wide tap, from one file only, and nothing the agents' helper runs may
# reach it.

cd "$(dirname "$0")" || exit 2
never='CGWarpMouseCursorPosition|CGDisplayMoveCursorToPoint|CGAssociateMouseAndMouseCursorPosition|cghidEventTap|cgSessionEventTap|cgAnnotatedSessionEventTap|kCGHIDEventTap|kCGSessionEventTap|\.post\(tap:|CGEventPost\(|NSAppleScript|osascript|activates = true'
found=$(grep -rnE "$never" Sources/KleinComputerMac Sources/klein-computer-mac)
if [ -n "$found" ]; then
  echo "The macOS helper must never move the user's pointer, use their input stream, run AppleScript or open apps in front:" >&2
  echo "$found" >&2
  exit 1
fi
explained='kAXRaiseAction|"AXRaise"|"AXMain"|"AXFrontmost"|\.activate\(|activateIgnoringOtherApps|\.unhide\(|makeKeyAndOrderFront|orderFrontRegardless|setActivationPolicy\(\.(regular|accessory)|NSPasteboard\.general\.(setString|setData|clearContents|writeObjects|setPropertyList|declareTypes|addTypes)|/usr/bin/open'
found=$(grep -rnE "$explained" Sources/KleinComputerMac Sources/klein-computer-mac | grep -v 'klein-allow:')
if [ -n "$found" ]; then
  echo "The macOS helper changes the user's focus, windows or clipboard here without a klein-allow: reason:" >&2
  echo "$found" >&2
  exit 1
fi
# Every launch must ask macOS not to activate the app.
if grep -rn 'OpenConfiguration()' Sources/KleinComputerMac >/dev/null && ! grep -rn 'activates = false' Sources/KleinComputerMac >/dev/null; then
  echo "NSWorkspace.OpenConfiguration without activates = false" >&2
  exit 1
fi
# Remote control posts from EventPoster.swift alone, and agents never get at it.
found=$(grep -rnE "$never" Sources/KleinRemoteScreen | grep -v '^Sources/KleinRemoteScreen/EventPoster.swift:'; grep -rnE 'KleinRemoteScreen|--remote-screen' Sources/KleinComputerMac Sources/KleinComputerCore | grep -v '//'; grep -rnE "$explained" Sources/KleinRemoteScreen)
if [ -n "$found" ]; then
  echo "Remote control reaches further than it should here:" >&2
  echo "$found" >&2
  exit 1
fi
echo "check-background: ok"
