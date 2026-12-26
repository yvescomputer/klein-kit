// A lock screen for the GUI tests, in a nested compositor only: unlocks when
// what $TEST_LOCK_PASSWORD says is typed and Return pressed, after thinking
// about it for $TEST_LOCK_MS as PAM does, and prints what it was given. Built like Omarchy's: ext-session-lock, one password field.
import QtQuick
import Quickshell
import Quickshell.Wayland

ShellRoot {
  WlSessionLock {
    id: session
    locked: true
    WlSessionLockSurface {
      color: "#203040"
      TextInput {
        id: field
        anchors.centerIn: parent
        width: 400
        color: "white"
        focus: true
        echoMode: TextInput.Password
        Component.onCompleted: { text = "left over"; forceActiveFocus() }
        Keys.onPressed: event => {
          if (event.key === Qt.Key_Escape) {
            field.text = ""
            event.accepted = true
          }
        }
        onAccepted: {
          console.log("TRIED " + JSON.stringify(field.text))
          if (field.text === Quickshell.env("TEST_LOCK_PASSWORD")) check.start()
          field.text = ""
        }
      }
    }
  }
  Timer {
    id: check
    interval: Number(Quickshell.env("TEST_LOCK_MS") || 1)
    onTriggered: { session.locked = false; quit.start() }
  }
  Timer { id: quit; interval: 200; onTriggered: Qt.quit() }
}
