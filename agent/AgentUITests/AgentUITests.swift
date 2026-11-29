import XCTest

/// Virtual Device MCP's agent inside a simulator. It is a UI test that never finishes on its own: it serves commands from the
/// Virtual Device MCP server over HTTP (127.0.0.1:AGENT_PORT; simulators share the Mac's network) until it is told to stop.
/// XCUITest is Apple's public UI automation API, so the agent can touch any app and the system's own popups.
final class AgentUITests: XCTestCase {
    #if os(tvOS)
    private static let platform = "tvos"
    private static let defaultShell = "com.apple.PineBoard"
    #elseif os(visionOS)
    private static let platform = "visionos"
    private static let defaultShell = "com.apple.SurfBoard"
    #else
    private static let platform = "ios"
    private static let defaultShell = "com.apple.springboard"
    #endif

    private var shell: XCUIApplication!
    private var running = true

    func testServe() throws {
        continueAfterFailure = true
        let environment = ProcessInfo.processInfo.environment
        guard let port = UInt16(environment["AGENT_PORT"] ?? "") else { throw XCTSkip("AGENT_PORT is not set") }
        shell = XCUIApplication(bundleIdentifier: environment["AGENT_SHELL"] ?? Self.defaultShell)

        let inbox = MainThreadInbox()
        let server = try CommandServer(port: port) { [unowned self] command in inbox.submit(command, to: self.execute) }
        server.start()
        print("agent ready on \(port) (\(Self.platform))")
        while running { inbox.serveNext(timeout: 0.5) }
        server.stop()
    }

    // MARK: - Commands

    private func execute(_ command: [String: Any]) -> [String: Any] {
        let started = Date()
        var reply: [String: Any]
        do { reply = try perform(command) } catch { reply = ["ok": false, "error": "\(error)"] }
        if reply["ok"] == nil { reply["ok"] = true }
        reply["ms"] = Int(Date().timeIntervalSince(started) * 1000)
        return reply
    }

    private struct Failure: Error, CustomStringConvertible { let description: String }

    private func perform(_ command: [String: Any]) throws -> [String: Any] {
        func number(_ key: String) throws -> Double {
            guard let value = command[key] as? NSNumber else { throw Failure(description: "missing number \"\(key)\"") }
            return value.doubleValue
        }
        func string(_ key: String) throws -> String {
            guard let value = command[key] as? String, !value.isEmpty else { throw Failure(description: "missing string \"\(key)\"") }
            return value
        }
        let app = (command["app"] as? String).flatMap { $0.isEmpty ? nil : XCUIApplication(bundleIdentifier: $0) }

        switch command["op"] as? String ?? "" {
        case "health":
            return ["platform": Self.platform]
        case "info":
            let frame = shell.frame
            return ["shellState": shell.state.rawValue, "shellFrame": [frame.minX, frame.minY, frame.width, frame.height],
                    "appState": app?.state.rawValue ?? -1, "appFrame": app.map { [$0.frame.minX, $0.frame.minY, $0.frame.width, $0.frame.height] } ?? []]
        case "stop":
            running = false
            return [:]
        case "tap":
            try tap(x: number("x"), y: number("y"), holdMs: (command["holdMs"] as? NSNumber)?.doubleValue ?? 0, app: app)
            return [:]
        case "swipe":
            try swipe(from: CGVector(dx: number("x1"), dy: number("y1")), to: CGVector(dx: number("x2"), dy: number("y2")),
                      durationMs: (command["durationMs"] as? NSNumber)?.doubleValue ?? 300, app: app)
            return [:]
        case "pinch":
            try pinch(scale: number("scale"), rotateDeg: (command["rotateDeg"] as? NSNumber)?.doubleValue ?? 0,
                      durationMs: (command["durationMs"] as? NSNumber)?.doubleValue ?? 500)
            return [:]
        case "key":
            try press(key: string("key"))
            return [:]
        case "text":
            guard let app else { throw Failure(description: "typing text needs \"app\" (the bundle id of the app with the text field)") }
            app.typeText(try string("text"))
            return [:]
        case "ui":
            return ["elements": elements(of: shell, source: "system") + (app.map { elements(of: $0, source: "app") } ?? [])]
        case "tapLabel":
            return ["tapped": try tap(label: string("label"), in: [shell] + (app.map { [$0] } ?? []))]
        default:
            throw Failure(description: "unknown op \"\(command["op"] ?? "")\"")
        }
    }

    // MARK: - Touch

    // Coordinates are resolved against the system shell, which always covers the whole screen: the touch goes to
    // whatever is in front (a game, an ad, a permission popup), and XCUITest does not wait for the game to idle.
    #if os(tvOS)
    private func tap(x: Double, y: Double, holdMs: Double, app: XCUIApplication?) throws {
        throw Failure(description: "Apple TV has no touch screen. Use key with up, down, left, right, select, menu, playpause or home.")
    }
    private func swipe(from: CGVector, to: CGVector, durationMs: Double, app: XCUIApplication?) throws {
        throw Failure(description: "Apple TV has no touch screen. Use key with up, down, left, right, select, menu, playpause or home.")
    }
    #else
    /// XCUITest activates an app before touching it, and a shell that cannot come to the front makes that call
    /// hang for a minute and then fail the whole test. Refuse early instead.
    private func requireShellInFront() throws {
        guard shell.state == .runningForeground else {
            throw Failure(description: "the system shell \(shell) is not in the foreground (state \(shell.state.rawValue)), so touches cannot be placed on the screen")
        }
    }
    /// What positions are fractions of. iOS: the shell, which covers the screen. visionOS: the app's own window,
    /// because a window floats in the room and the shell's frame says nothing about where it is.
    /// A landscape app on an iPhone whose shell stays portrait (a landscape-only game): the shell's frame is
    /// portrait while the screenshot shows the app's interface, so positions are fractions of the app's frame there.
    private func surface(_ app: XCUIApplication?) throws -> XCUIApplication {
        #if os(visionOS)
        guard let app else { throw Failure(description: "on visionOS a touch needs \"app\": positions are fractions of that app's window, not of the screenshot of the room") }
        guard app.state == .runningForeground else { throw Failure(description: "\(app) is not in the foreground") }
        return app
        #else
        try requireShellInFront()
        if let app, app.state == .runningForeground {
            let appSize = app.frame.size, shellSize = shell.frame.size
            if appSize.width > 0, appSize.height > 0, (appSize.width > appSize.height) != (shellSize.width > shellSize.height) { return app }
        }
        return shell
        #endif
    }
    private func tap(x: Double, y: Double, holdMs: Double, app: XCUIApplication?) throws {
        let point = try surface(app).coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        if holdMs > 0 { point.press(forDuration: holdMs / 1000) } else { point.tap() }
    }
    private func swipe(from: CGVector, to: CGVector, durationMs: Double, app: XCUIApplication?) throws {
        let base = try surface(app)
        let start = base.coordinate(withNormalizedOffset: from), end = base.coordinate(withNormalizedOffset: to)
        let size = base.frame.size
        let distance = hypot((to.dx - from.dx) * size.width, (to.dy - from.dy) * size.height)
        let velocity = XCUIGestureVelocity(rawValue: max(50, distance / max(0.05, durationMs / 1000)))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: velocity, thenHoldForDuration: 0)
    }
    #endif

    /// Two fingers on the middle of the screen. XCUITest offers these gestures on elements only, so the centre is fixed.
    private func pinch(scale: Double, rotateDeg: Double, durationMs: Double) throws {
        #if os(iOS)
        try requireShellInFront()
        let seconds = max(0.1, durationMs / 1000)
        if scale != 1 {
            // The velocity is in scale factors per second and has to point the same way as the scale.
            let speed = max(0.5, abs(scale - 1) / seconds)
            shell.pinch(withScale: scale, velocity: scale > 1 ? speed : -speed)
        }
        if rotateDeg != 0 {
            let radians = rotateDeg * .pi / 180
            shell.rotate(radians, withVelocity: radians / seconds)
        }
        #else
        throw Failure(description: "two-finger gestures are only available on iOS")
        #endif
    }

    private func press(key: String) throws {
        #if os(tvOS)
        let buttons: [String: XCUIRemote.Button] = ["up": .up, "down": .down, "left": .left, "right": .right, "select": .select,
                                                    "enter": .select, "menu": .menu, "back": .menu, "playpause": .playPause, "home": .home]
        guard let button = buttons[key.lowercased()] else {
            throw Failure(description: "unknown remote button \"\(key)\". Use: \(buttons.keys.sorted().joined(separator: ", "))")
        }
        XCUIRemote.shared.press(button)
        #elseif os(visionOS)
        throw Failure(description: "hardware keys are not available on the visionOS simulator through XCUITest")
        #else
        switch key.lowercased() {
        case "home": XCUIDevice.shared.press(.home)
        default: throw Failure(description: "the iOS simulator only has the \"home\" key here. Use tap for on-screen buttons.")
        }
        #endif
    }

    // MARK: - Labelled elements (system popups, native UI)

    private static let interesting: Set<XCUIElement.ElementType> = [.alert, .button, .staticText, .textField, .secureTextField,
                                                                    .switch, .link, .cell, .sheet, .menuItem, .icon, .searchField]

    private func elements(of app: XCUIApplication, source: String) -> [[String: Any]] {
        guard app.state == .runningForeground || source == "system", let root = try? app.snapshot() else { return [] }
        let screen = shell.frame.size
        guard screen.width > 0, screen.height > 0 else { return [] }
        var found: [[String: Any]] = []
        func visit(_ node: XCUIElementSnapshot) {
            if found.count >= 150 { return }
            let frame = node.frame
            if Self.interesting.contains(node.elementType), !node.label.isEmpty, frame.width > 0, frame.height > 0 {
                found.append(["label": node.label, "type": Self.name(of: node.elementType), "source": source,
                              "x": frame.minX / screen.width, "y": frame.minY / screen.height,
                              "w": frame.width / screen.width, "h": frame.height / screen.height])
            }
            node.children.forEach(visit)
        }
        visit(root)
        return found
    }

    private static func name(of type: XCUIElement.ElementType) -> String {
        switch type {
        case .alert: return "alert"
        case .button: return "button"
        case .staticText: return "text"
        case .textField, .secureTextField: return "textField"
        case .switch: return "switch"
        case .link: return "link"
        case .cell: return "cell"
        case .sheet: return "sheet"
        case .menuItem: return "menuItem"
        case .icon: return "icon"
        case .searchField: return "searchField"
        default: return "element"
        }
    }

    private func tap(label: String, in apps: [XCUIApplication]) throws -> String {
        for app in apps {
            for query in [app.alerts.buttons, app.buttons, app.staticTexts, app.cells, app.links] {
                let exact = query[label]
                let element = exact.exists ? exact : query.matching(NSPredicate(format: "label CONTAINS[c] %@", label)).firstMatch
                guard element.exists else { continue }
                let name = element.label
                #if os(tvOS)
                // No touch on Apple TV: the element has to be focused already, then select presses it.
                guard element.hasFocus else {
                    throw Failure(description: "\"\(name)\" exists but is not focused. Move the focus with key up/down/left/right, then key select.")
                }
                XCUIRemote.shared.press(.select)
                #else
                element.tap()
                #endif
                return name
            }
        }
        throw Failure(description: "no element labelled \"\(label)\" in the system UI\(apps.count > 1 ? " or the app" : "")")
    }
}
