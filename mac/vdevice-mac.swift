// Virtual Device MCP's helper for apps running on this Mac: finds an app's window and posts mouse and keyboard events to it.
// Posting events needs the Accessibility permission for the terminal (or app) that runs Virtual Device MCP.
//
//   vdevice-mac check
//   vdevice-mac window <app>                       prints {"pid":..,"windowId":..,"x":..,"y":..,"w":..,"h":..}
//   vdevice-mac click  <app> <x> <y> [holdMs]      x, y: fractions of the window (0..1 from its top left corner)
//   vdevice-mac drag   <app> <x1> <y1> <x2> <y2> <durationMs>
//   vdevice-mac key    <app> <name>                left, right, up, down, enter, escape, space, tab, delete, a..z, 0..9
//   vdevice-mac text   <app> <string>
//   vdevice-mac quit   <app>
//   vdevice-mac ui     <app>                       prints the labelled native elements as JSON (Accessibility tree)
//   vdevice-mac press  <app> <label>               presses the element with that label, prints the label it matched
// <app> is a bundle identifier, an app name or a pid.
//
// Simulators through DeviceHub (Xcode's simulator window), for input XCUITest cannot deliver: keys for a game on
// Apple TV, and the pointer (look + pinch) on Apple Vision Pro. DeviceHub must be open; it is brought to the front,
// because it ignores pointer events posted to it while another app is in front (tried with CGEvent.postToPid).
//   vdevice-mac hub select <device name>           show that simulator in the DeviceHub window
//   vdevice-mac hub frame                          prints the display's rectangle on screen
//   vdevice-mac hub click <x> <y> [holdMs]         x, y: fractions of the simulator's display
//   vdevice-mac hub drag  <x1> <y1> <x2> <y2> <durationMs>
//   vdevice-mac hub key   <name>                   sent as a hardware keyboard key (Capture Keyboard is switched on)
import AppKit
import ApplicationServices

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func findApp(_ query: String) -> NSRunningApplication {
    let apps = NSWorkspace.shared.runningApplications
    if let pid = pid_t(query), let app = apps.first(where: { $0.processIdentifier == pid }) { return app }
    if let app = apps.first(where: { $0.bundleIdentifier == query }) { return app }
    if let app = apps.first(where: { $0.localizedName?.caseInsensitiveCompare(query) == .orderedSame }) { return app }
    fail("no running app matches \"\(query)\" (give a bundle identifier, an app name or a pid)")
}

struct Window { let id: Int; let bounds: CGRect }

/// The app's largest normal window that is on screen.
func mainWindow(of app: NSRunningApplication) -> Window {
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let windows: [Window] = info.compactMap { entry in
        guard entry[kCGWindowOwnerPID as String] as? pid_t == app.processIdentifier,
              entry[kCGWindowLayer as String] as? Int == 0,
              let dictionary = entry[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: dictionary), bounds.width > 50, bounds.height > 50,
              let id = entry[kCGWindowNumber as String] as? Int else { return nil }
        return Window(id: id, bounds: bounds)
    }
    guard let window = windows.max(by: { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }) else {
        fail("\(app.localizedName ?? "the app") has no window on screen")
    }
    return window
}

func requireAccessibility() {
    if !AXIsProcessTrusted() {
        fail("Accessibility permission is missing. Allow the terminal that runs Virtual Device MCP in System Settings > Privacy & Security > Accessibility, then restart it.")
    }
}

/// Events go to the frontmost app, so the target is activated first.
func activate(_ app: NSRunningApplication) {
    if !app.isActive {
        app.activate(options: [.activateAllWindows])
        usleep(250_000)
    }
}

func fraction(_ value: String, _ name: String) -> CGFloat {
    guard let number = Double(value), number >= 0, number <= 1 else { fail("\(name) must be between 0 and 1, got \(value)") }
    return CGFloat(number)
}

func point(in window: Window, _ x: CGFloat, _ y: CGFloat) -> CGPoint {
    CGPoint(x: window.bounds.minX + x * window.bounds.width, y: window.bounds.minY + y * window.bounds.height)
}

func mouse(_ type: CGEventType, at position: CGPoint) {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: position, mouseButton: .left)?.post(tap: .cghidEventTap)
}

let keyCodes: [String: CGKeyCode] = [
    "left": 123, "right": 124, "down": 125, "up": 126, "enter": 36, "select": 36, "escape": 53, "back": 53, "space": 49,
    "tab": 48, "delete": 51, "f11": 103,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
    "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, "o": 31,
    "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
]

// MARK: - DeviceHub

let hubBundle = "com.apple.dt.Devices"

func axValue<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value as? T : nil
}
func axChildren(_ element: AXUIElement) -> [AXUIElement] { axValue(element, kAXChildrenAttribute) ?? [] }
func axRole(_ element: AXUIElement) -> String { axValue(element, kAXRoleAttribute) ?? "" }
func axFrame(_ element: AXUIElement) -> CGRect {
    var origin = CGPoint.zero, size = CGSize.zero
    if let value: AXValue = axValue(element, kAXPositionAttribute) { AXValueGetValue(value, .cgPoint, &origin) }
    if let value: AXValue = axValue(element, kAXSizeAttribute) { AXValueGetValue(value, .cgSize, &size) }
    return CGRect(origin: origin, size: size)
}
func axFind(_ root: AXUIElement, depth: Int = 12, where matches: (AXUIElement) -> Bool) -> AXUIElement? {
    if matches(root) { return root }
    if depth == 0 { return nil }
    for child in axChildren(root) { if let found = axFind(child, depth: depth - 1, where: matches) { return found } }
    return nil
}
func axTexts(_ root: AXUIElement, depth: Int = 6) -> [String] {
    var texts: [String] = []
    if axRole(root) == "AXStaticText", let value: String = axValue(root, kAXValueAttribute) { texts.append(value) }
    if depth > 0 { for child in axChildren(root) { texts += axTexts(child, depth: depth - 1) } }
    return texts
}

func hubWindow() -> (app: NSRunningApplication, window: AXUIElement) {
    guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == hubBundle }) else {
        fail("DeviceHub is not running. Open it first: open -b \(hubBundle)")
    }
    let windows: [AXUIElement] = axValue(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute) ?? []
    guard let window = windows.first(where: { axFind($0, where: { axRole($0) == "AXOutline" }) != nil }) ?? windows.first else {
        fail("DeviceHub has no window. Open one with Window > Devices.")
    }
    return (app, window)
}

/// The simulator's display inside the DeviceHub window: the largest group in the detail pane that is not the pane.
func hubDisplayIfAny(_ window: AXUIElement) -> CGRect? {
    let windowFrame = axFrame(window)
    var best = CGRect.zero
    func visit(_ element: AXUIElement, _ depth: Int) {
        let frame = axFrame(element)
        let isPane = frame.width >= windowFrame.width - 1 || frame.height >= windowFrame.height - 60
        if axRole(element) == "AXGroup", !isPane, frame.minY > windowFrame.minY + 50, frame.width * frame.height > best.width * best.height,
           axFind(element, depth: 2, where: { axRole($0) == "AXOutline" || axRole($0) == "AXTextField" }) == nil {
            best = frame
        }
        if depth > 0, isPane || best == .zero { for child in axChildren(element) { visit(child, depth - 1) } }
    }
    visit(window, 8)
    return best.width > 50 && best.height > 50 ? best : nil
}
func hubDisplay(_ window: AXUIElement) -> CGRect {
    guard let frame = hubDisplayIfAny(window) else { fail("could not find the simulator's display in the DeviceHub window (is a booted simulator selected?)") }
    return frame
}

func hubFront() -> (app: NSRunningApplication, window: AXUIElement) {
    requireAccessibility()
    let hub = hubWindow()
    activate(hub.app)
    AXUIElementPerformAction(hub.window, kAXRaiseAction as CFString)
    return hub
}

func runHub(_ arguments: [String]) {
    guard let action = arguments.first else { fail("usage: hub select|frame|click|drag|key ...") }
    switch action {
    case "select":
        guard arguments.count == 2 else { fail("usage: hub select <device name>") }
        let hub = hubFront()
        let name = arguments[1]
        // Already showing it: the window title is "<device name> – <OS version>".
        if let title: String = axValue(hub.window, kAXTitleAttribute), title.hasPrefix(name + " "), hubDisplayIfAny(hub.window) != nil { break }
        guard let outline = axFind(hub.window, where: { axRole($0) == "AXOutline" }) else { fail("DeviceHub's sidebar is hidden. Show it with View > Show Sidebar.") }
        let rows = axChildren(outline).filter { axRole($0) == "AXRow" }
        let matching = rows.filter { axTexts($0).contains(name) }
        guard !matching.isEmpty else {
            fail("DeviceHub does not list \"\(name)\". Listed: \(rows.compactMap { axTexts($0).first }.joined(separator: ", "))")
        }
        // Several simulators can share a name; the row to use is the one that shows a live display (a booted one).
        var shown = false
        for row in matching {
            if AXUIElementSetAttributeValue(row, kAXSelectedAttribute as CFString, kCFBooleanTrue) != .success {
                let frame = axFrame(row)
                let center = CGPoint(x: frame.midX, y: frame.midY)
                mouse(.mouseMoved, at: center); usleep(80_000); mouse(.leftMouseDown, at: center); usleep(120_000); mouse(.leftMouseUp, at: center)
            }
            for _ in 0..<15 where hubDisplayIfAny(hub.window) == nil { usleep(200_000) }
            if hubDisplayIfAny(hub.window) != nil { shown = true; break }
        }
        if !shown { fail("DeviceHub shows no display for \"\(name)\". Is that simulator booted?") }
        usleep(300_000)

    case "frame":
        let frame = hubDisplay(hubWindow().window)
        print("{\"x\":\(frame.minX),\"y\":\(frame.minY),\"w\":\(frame.width),\"h\":\(frame.height)}")

    case "click":
        guard arguments.count >= 3 else { fail("usage: hub click <x> <y> [holdMs]") }
        let frame = hubDisplay(hubFront().window)
        let position = CGPoint(x: frame.minX + fraction(arguments[1], "x") * frame.width, y: frame.minY + fraction(arguments[2], "y") * frame.height)
        let holdMs = arguments.count > 3 ? max(0, Double(arguments[3]) ?? 0) : 0
        mouse(.mouseMoved, at: position)
        usleep(80_000)
        mouse(.leftMouseDown, at: position)
        usleep(useconds_t(max(150, holdMs) * 1000))
        mouse(.leftMouseUp, at: position)

    case "drag":
        guard arguments.count == 6 else { fail("usage: hub drag <x1> <y1> <x2> <y2> <durationMs>") }
        let frame = hubDisplay(hubFront().window)
        let from = CGPoint(x: frame.minX + fraction(arguments[1], "x1") * frame.width, y: frame.minY + fraction(arguments[2], "y1") * frame.height)
        let to = CGPoint(x: frame.minX + fraction(arguments[3], "x2") * frame.width, y: frame.minY + fraction(arguments[4], "y2") * frame.height)
        let steps = max(2, Int((Double(arguments[5]) ?? 300) / 16))
        mouse(.mouseMoved, at: from); usleep(80_000); mouse(.leftMouseDown, at: from); usleep(50_000)
        for step in 1...steps {
            let progress = CGFloat(step) / CGFloat(steps)
            mouse(.leftMouseDragged, at: CGPoint(x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress))
            usleep(16_000)
        }
        mouse(.leftMouseUp, at: to)

    case "key":
        guard arguments.count == 2 else { fail("usage: hub key <name>") }
        guard let code = keyCodes[arguments[1].lowercased()] else { fail("unknown key \"\(arguments[1])\". Use: \(keyCodes.keys.sorted().joined(separator: ", "))") }
        let hub = hubFront()
        // Capture Keyboard sends the Mac's keys to the simulator as a hardware keyboard instead of to DeviceHub.
        if let capture = axFind(hub.window, where: { (axValue($0, kAXDescriptionAttribute) as String?) == "Capture Keyboard" }) {
            let on = (axValue(capture, kAXValueAttribute) as NSNumber?)?.intValue == 1
            if !on { AXUIElementPerformAction(capture, kAXPressAction as CFString); usleep(300_000) }
        }
        CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true)?.post(tap: .cghidEventTap)
        usleep(120_000)
        CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)

    default:
        fail("unknown hub command \"\(action)\"")
    }
}

// MARK: - Labelled elements (native controls, dialogs, system prompts)

struct Labelled { let element: AXUIElement; let label: String; let type: String; let source: String; let frame: CGRect }

let labelledRoles: [String: String] = [
    "AXButton": "button", "AXStaticText": "text", "AXTextField": "textField", "AXSecureTextField": "textField", "AXCheckBox": "switch",
    "AXRadioButton": "switch", "AXLink": "link", "AXPopUpButton": "button", "AXMenuButton": "button", "AXMenuItem": "menuItem",
    "AXSheet": "sheet", "AXCell": "cell", "AXSearchField": "searchField",
]
/// Processes that show macOS's own prompts (permission requests, "open this app?" warnings) on behalf of an app.
let systemPromptBundles = ["com.apple.UserNotificationCenter", "com.apple.CoreServicesUIAgent"]

func axLabel(_ element: AXUIElement, role: String) -> String {
    // A text shows its value; its description is only a name for it ("Edit field").
    if role == "AXStaticText", let text: String = axValue(element, kAXValueAttribute), !text.isEmpty { return text }
    for attribute in [kAXTitleAttribute, kAXDescriptionAttribute] {
        if let text: String = axValue(element, attribute), !text.isEmpty { return text }
    }
    return ""
}

func labelled(in app: NSRunningApplication, source: String) -> [Labelled] {
    var found: [Labelled] = []
    func visit(_ element: AXUIElement, _ depth: Int) {
        if found.count >= 200 { return }
        let role = axRole(element)
        if let type = labelledRoles[role] {
            let label = axLabel(element, role: role), frame = axFrame(element)
            if !label.isEmpty, frame.width > 0, frame.height > 0 { found.append(Labelled(element: element, label: label, type: type, source: source, frame: frame)) }
        }
        if depth > 0 { for child in axChildren(element) { visit(child, depth - 1) } }
    }
    let windows: [AXUIElement] = axValue(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute) ?? []
    for window in windows { visit(window, 25) }
    return found
}

/// System prompts first (they sit on top), then the app's own controls.
func allLabelled(_ app: NSRunningApplication) -> [Labelled] {
    let prompts = NSWorkspace.shared.runningApplications.filter { systemPromptBundles.contains($0.bundleIdentifier ?? "") }
    return prompts.flatMap { labelled(in: $0, source: "system") } + labelled(in: app, source: "app")
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let command = arguments.first else { fail("usage: vdevice-mac check|window|click|drag|key|text|quit|ui|press|hub ...") }

switch command {
case "hub":
    runHub(Array(arguments.dropFirst()))

case "check":
    print("{\"accessibility\":\(AXIsProcessTrusted()),\"screenRecording\":\(CGPreflightScreenCaptureAccess())}")

case "window":
    guard arguments.count == 2 else { fail("usage: window <app>") }
    let app = findApp(arguments[1])
    let window = mainWindow(of: app)
    print("{\"pid\":\(app.processIdentifier),\"windowId\":\(window.id),\"x\":\(window.bounds.minX),\"y\":\(window.bounds.minY),\"w\":\(window.bounds.width),\"h\":\(window.bounds.height)}")

case "click":
    guard arguments.count >= 4 else { fail("usage: click <app> <x> <y> [holdMs]") }
    requireAccessibility()
    let app = findApp(arguments[1])
    activate(app)
    let position = point(in: mainWindow(of: app), fraction(arguments[2], "x"), fraction(arguments[3], "y"))
    let holdMs = arguments.count > 4 ? max(0, Double(arguments[4]) ?? 0) : 0
    // A game polls the mouse once per frame: the pointer has to arrive a few frames before the button goes down,
    // and the button has to stay down for a few frames, or a quick click is missed (measured with a Unity player).
    mouse(.mouseMoved, at: position)
    usleep(80_000)
    mouse(.leftMouseDown, at: position)
    usleep(useconds_t(max(150, holdMs) * 1000))
    mouse(.leftMouseUp, at: position)

case "drag":
    guard arguments.count == 7 else { fail("usage: drag <app> <x1> <y1> <x2> <y2> <durationMs>") }
    requireAccessibility()
    let app = findApp(arguments[1])
    activate(app)
    let window = mainWindow(of: app)
    let from = point(in: window, fraction(arguments[2], "x1"), fraction(arguments[3], "y1"))
    let to = point(in: window, fraction(arguments[4], "x2"), fraction(arguments[5], "y2"))
    let steps = max(2, Int((Double(arguments[6]) ?? 300) / 16))
    mouse(.mouseMoved, at: from)
    usleep(80_000)
    mouse(.leftMouseDown, at: from)
    usleep(50_000)
    for step in 1...steps {
        let progress = CGFloat(step) / CGFloat(steps)
        mouse(.leftMouseDragged, at: CGPoint(x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress))
        usleep(16_000)
    }
    mouse(.leftMouseUp, at: to)

case "key":
    guard arguments.count == 3 else { fail("usage: key <app> <name>") }
    requireAccessibility()
    guard let code = keyCodes[arguments[2].lowercased()] else {
        fail("unknown key \"\(arguments[2])\". Use: \(keyCodes.keys.sorted().joined(separator: ", "))")
    }
    activate(findApp(arguments[1]))
    CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true)?.post(tap: .cghidEventTap)
    usleep(80_000)
    CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)

case "text":
    guard arguments.count == 3 else { fail("usage: text <app> <string>") }
    requireAccessibility()
    activate(findApp(arguments[1]))
    for character in arguments[2] {
        let units = Array(String(character).utf16)
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
            event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            event?.post(tap: .cghidEventTap)
        }
        usleep(20_000)
    }

case "ui":
    guard arguments.count == 2 else { fail("usage: ui <app>") }
    requireAccessibility()
    let app = findApp(arguments[1])
    // Positions are fractions of the app's window, like the screenshot. A prompt outside the window gets values
    // outside 0..1: press it by label.
    let bounds = mainWindow(of: app).bounds
    let rows: [[String: Any]] = allLabelled(app).map {
        ["label": $0.label, "type": $0.type, "source": $0.source,
         "x": ($0.frame.minX - bounds.minX) / bounds.width, "y": ($0.frame.minY - bounds.minY) / bounds.height,
         "w": $0.frame.width / bounds.width, "h": $0.frame.height / bounds.height]
    }
    print(String(data: try! JSONSerialization.data(withJSONObject: rows), encoding: .utf8)!)

case "press":
    guard arguments.count == 3 else { fail("usage: press <app> <label>") }
    requireAccessibility()
    let app = findApp(arguments[1])
    let wanted = arguments[2]
    let all = allLabelled(app).filter { $0.type != "text" } + allLabelled(app).filter { $0.type == "text" }
    guard let match = all.first(where: { $0.label.caseInsensitiveCompare(wanted) == .orderedSame })
            ?? all.first(where: { $0.label.range(of: wanted, options: .caseInsensitive) != nil }) else {
        fail("no element labelled \"\(wanted)\" in \(app.localizedName ?? "the app") or in a system prompt")
    }
    // The accessibility action works without moving the pointer; a control without one gets a click.
    if AXUIElementPerformAction(match.element, kAXPressAction as CFString) != .success {
        if match.source == "app" { activate(app) }
        let center = CGPoint(x: match.frame.midX, y: match.frame.midY)
        mouse(.mouseMoved, at: center); usleep(80_000); mouse(.leftMouseDown, at: center); usleep(150_000); mouse(.leftMouseUp, at: center)
    }
    print(match.label)

case "quit":
    guard arguments.count == 2 else { fail("usage: quit <app>") }
    // Ask politely first; a game that answers with an "are you sure?" screen is then forced to exit.
    // isTerminated only updates with a running run loop, so the process itself is probed instead.
    let app = findApp(arguments[1])
    let pid = app.processIdentifier
    func gone() -> Bool { kill(pid, 0) != 0 }
    _ = app.terminate()
    for _ in 0..<20 where !gone() { usleep(100_000) }
    if !gone() {
        _ = app.forceTerminate()
        for _ in 0..<20 where !gone() { usleep(100_000) }
    }
    if !gone() { fail("the app did not quit") }

default:
    fail("unknown command \"\(command)\"")
}
usleep(50_000) // let the last event leave before the process exits
