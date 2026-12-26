// Accessibility (AXUIElement) access. AX calls go to one element of one app
// over IPC: they never move the pointer, never post events and never change
// the frontmost app. Attribute names are written out as strings ("AXRole")
// rather than the kAX* constants, which Swift imports inconsistently.

import ApplicationServices
import CoreGraphics
import Foundation
import KleinComputerCore

/// `_AXUIElementGetWindow`: the CGWindowID behind an AX window. Private but
/// stable since 10.4, and the only exact way to tie an AX window to the
/// window ScreenCaptureKit and CGWindowList know (AltTab and yabai use it too).
@_silgen_name("_AXUIElementGetWindow") @discardableResult
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowId: inout CGWindowID) -> AXError

enum Attr {
    static let role = "AXRole"
    static let subrole = "AXSubrole"
    static let title = "AXTitle"
    static let description = "AXDescription"
    static let value = "AXValue"
    static let placeholder = "AXPlaceholderValue"
    static let identifier = "AXIdentifier"
    static let enabled = "AXEnabled"
    static let focused = "AXFocused"
    static let selected = "AXSelected"
    static let expanded = "AXExpanded"
    static let position = "AXPosition"
    static let size = "AXSize"
    static let children = "AXChildren"
    static let parent = "AXParent"
    static let window = "AXWindow"
    static let windows = "AXWindows"
    static let minimized = "AXMinimized"
    static let focusedElement = "AXFocusedUIElement"
    static let focusedWindow = "AXFocusedWindow"
    static let selectedText = "AXSelectedText"
    static let selectedTextRange = "AXSelectedTextRange"
    static let numberOfCharacters = "AXNumberOfCharacters"
    static let verticalScrollBar = "AXVerticalScrollBar"
    static let horizontalScrollBar = "AXHorizontalScrollBar"
    static let closeButton = "AXCloseButton"
    static let manualAccessibility = "AXManualAccessibility"
}

enum AX {
    /// How long one AX call may wait for an app before giving up (kAXErrorCannotComplete).
    static let messagingTimeout: Float = 2.0

    /// Sets `messagingTimeout` for every element in this process. A timeout set
    /// on one element applies to that element alone: windows, children,
    /// parents and focused elements copied out of an app element fall back to
    /// the global timeout, which is about 6 s unless set on the system-wide
    /// element. One busy app could otherwise hold the helper's only worker for
    /// 6 s per call, across hundreds of calls in a tree walk.
    static func setGlobalTimeout() {
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), messagingTimeout)
    }

    static func app(_ pid: pid_t) -> AXUIElement {
        let element = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(element, messagingTimeout)
        return element
    }

    /// `element` with its own, shorter timeout (for listings that touch every app).
    @discardableResult
    static func limited(_ element: AXUIElement, _ seconds: Float) -> AXUIElement {
        AXUIElementSetMessagingTimeout(element, seconds)
        return element
    }

    static func raw(_ element: AXUIElement, _ attribute: String) -> (AXError, CFTypeRef?) {
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        return (error, value)
    }

    static func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        let (error, value) = raw(element, attribute)
        return error == .success ? value : nil
    }

    static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        value(element, attribute).flatMap(text)
    }

    static func bool(_ element: AXUIElement, _ attribute: String) -> Bool? {
        boolValue(value(element, attribute))
    }

    static func boolValue(_ value: CFTypeRef?) -> Bool? {
        guard let value else { return nil }
        if CFGetTypeID(value) == CFBooleanGetTypeID() { return CFBooleanGetValue((value as! CFBoolean)) }
        if CFGetTypeID(value) == CFNumberGetTypeID() { return (value as! NSNumber).boolValue }
        return nil
    }

    static func element(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let value = value(element, attribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    static func elements(_ element: AXUIElement, _ attribute: String) -> [AXUIElement] {
        elementList(value(element, attribute))
    }

    static func elementList(_ value: CFTypeRef?) -> [AXUIElement] {
        guard let value, CFGetTypeID(value) == CFArrayGetTypeID() else { return [] }
        let array = value as! CFArray
        var out: [AXUIElement] = []
        for index in 0..<CFArrayGetCount(array) {
            guard let item = CFArrayGetValueAtIndex(array, index) else { continue }
            let object = Unmanaged<AnyObject>.fromOpaque(item).takeUnretainedValue()
            if CFGetTypeID(object) == AXUIElementGetTypeID() { out.append(object as! AXUIElement) }
        }
        return out
    }

    static func point(_ value: CFTypeRef?) -> CGPoint? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
    }

    static func size(_ value: CFTypeRef?) -> CGSize? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
    }

    static func range(_ value: CFTypeRef?) -> CFRange? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var range = CFRange(location: 0, length: 0)
        return AXValueGetValue(value as! AXValue, .cfRange, &range) ? range : nil
    }

    /// An element's frame in global points (top-left origin, like CGWindowList and CGEvent).
    static func frame(_ element: AXUIElement) -> Rect? {
        guard let origin = point(value(element, Attr.position)), let size = size(value(element, Attr.size)) else { return nil }
        return Rect(x: Double(origin.x), y: Double(origin.y), width: Double(size.width), height: Double(size.height))
    }

    /// A readable form of an attribute value: strings, numbers, booleans, URLs, attributed strings.
    static func text(_ value: CFTypeRef) -> String? {
        let type = CFGetTypeID(value)
        if type == CFStringGetTypeID() { return (value as! CFString) as String }
        if type == CFBooleanGetTypeID() { return CFBooleanGetValue((value as! CFBoolean)) ? "1" : "0" }
        if type == CFNumberGetTypeID() { return (value as! NSNumber).stringValue }
        if type == CFAttributedStringGetTypeID() { return ((value as! CFAttributedString) as NSAttributedString).string }
        if type == CFURLGetTypeID() { return ((value as! CFURL) as URL).absoluteString }
        return nil
    }

    static func settable(_ element: AXUIElement, _ attribute: String) -> Bool {
        var settable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
    }

    static func actions(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success, let names else { return [] }
        return (names as NSArray).compactMap { $0 as? String }
    }

    /// Several attributes in one round trip. Missing ones come back nil.
    static func many(_ element: AXUIElement, _ attributes: [String]) -> [String: CFTypeRef] {
        var values: CFArray?
        let error = AXUIElementCopyMultipleAttributeValues(
            element, attributes as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values
        )
        guard error == .success, let values else { return [:] }
        var out: [String: CFTypeRef] = [:]
        for (index, name) in attributes.enumerated() where index < CFArrayGetCount(values) {
            guard let item = CFArrayGetValueAtIndex(values, index) else { continue }
            let object = Unmanaged<AnyObject>.fromOpaque(item).takeUnretainedValue()
            // A failed attribute arrives as an AXValue of type kAXValueAXErrorType.
            if CFGetTypeID(object) == AXValueGetTypeID(), AXValueGetType(object as! AXValue) == .axError { continue }
            if CFGetTypeID(object) == CFNullGetTypeID() { continue }
            out[name] = object
        }
        return out
    }

    static func set(_ element: AXUIElement, _ attribute: String, _ value: CFTypeRef) throws {
        try check(AXUIElementSetAttributeValue(element, attribute as CFString, value), "set \(attribute)")
    }

    static func perform(_ element: AXUIElement, _ action: String) throws {
        try check(AXUIElementPerformAction(element, action as CFString), Tree.actionName(action))
    }

    static func check(_ error: AXError, _ what: String) throws {
        switch error {
        case .success:
            return
        case .invalidUIElement:
            throw HelperError(.staleElement, "that element is gone; call get_window_state again")
        case .apiDisabled:
            throw HelperError(.permissionRequired, "Klein Computer needs Accessibility permission (System Settings > Privacy & Security > Accessibility)")
        case .cannotComplete:
            throw HelperError(.timeout, "the app did not answer \(what) in time; it may be busy, or showing something modal")
        case .actionUnsupported, .attributeUnsupported:
            throw HelperError(.failed, "the element does not support \(what)")
        case .illegalArgument:
            throw HelperError(.invalidArgument, "the element did not accept that value for \(what)")
        default:
            throw HelperError(.failed, "\(what) failed (AXError \(error.rawValue))")
        }
    }

    /// The CGWindowID of an AX window element.
    static func windowId(_ window: AXUIElement) -> CGWindowID? {
        var id: CGWindowID = 0
        return _AXUIElementGetWindow(window, &id) == .success && id != 0 ? id : nil
    }

    /// The app's AX window for a CGWindowID.
    static func window(app: AXUIElement, id: CGWindowID) -> AXUIElement? {
        elements(app, Attr.windows).first { windowId($0) == id }
    }

    /// Whether `element` belongs to `window`: its AXWindow is that window, or the window is one of its ancestors.
    static func belongs(_ element: AXUIElement, to window: AXUIElement, id: CGWindowID) -> Bool {
        if CFEqual(element, window) { return true }
        if let owner = self.element(element, Attr.window), CFEqual(owner, window) || windowId(owner) == id { return true }
        var current = element
        for _ in 0..<80 {
            guard let parent = self.element(current, Attr.parent) else { return false }
            if CFEqual(parent, window) { return true }
            current = parent
        }
        return false
    }

    static func hasAncestor(_ element: AXUIElement, role: String, limit: Int = 80) -> Bool {
        var current = element
        for _ in 0..<limit {
            guard let parent = self.element(current, Attr.parent) else { return false }
            if string(parent, Attr.role) == role { return true }
            current = parent
        }
        return false
    }

    /// The nearest ancestor (or the element itself) with `role`.
    static func ancestor(_ element: AXUIElement, role: String, limit: Int = 80) -> AXUIElement? {
        var current: AXUIElement? = element
        for _ in 0..<limit {
            guard let candidate = current else { return nil }
            if string(candidate, Attr.role) == role { return candidate }
            current = self.element(candidate, Attr.parent)
        }
        return nil
    }

    /// The element at a global point, hit-tested by the app itself (only its own windows count).
    static func hitTest(app: AXUIElement, at point: CGPoint) -> AXUIElement? {
        var element: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &element) == .success else { return nil }
        return element
    }

    static func isSecure(_ element: AXUIElement) -> Bool {
        string(element, Attr.subrole) == "AXSecureTextField" || string(element, Attr.role) == "AXSecureTextField"
    }

    /// An element's text, never a password field's.
    static func readableValue(_ element: AXUIElement) -> String? {
        isSecure(element) ? nil : string(element, Attr.value)
    }
}
