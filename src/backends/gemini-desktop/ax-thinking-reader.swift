import ApplicationServices
import Cocoa
import Darwin

struct Options {
    var tag = ""
    var convId = ""
    var turn = 1
    var pid: pid_t?
    var windowId: CGWindowID?
    var timeoutMs = 2000
    var selectedConversation = false
    var autoExpand = false
    var backgroundOnly = false

    init?(_ args: [String]) {
        var index = 0
        while index < args.count {
            let flag = args[index]
            if flag == "--selected-conversation" {
                selectedConversation = true
                index += 1
                continue
            }
            if flag == "--auto-expand" {
                autoExpand = true
                index += 1
                continue
            }
            if flag == "--background-only" {
                backgroundOnly = true
                index += 1
                continue
            }
            guard index + 1 < args.count else { return nil }
            let value = args[index + 1]
            index += 2
            switch flag {
            case "--tag": tag = value
            case "--conv-id":
                guard !value.isEmpty, !value.hasPrefix("--") else { return nil }
                convId = value
            case "--turn":
                guard let number = Int(value), number > 0 else { return nil }
                turn = number
            case "--pid":
                guard let number = pid_t(value), number > 0 else { return nil }
                pid = number
            case "--window-id":
                guard let number = UInt32(value), number > 0 else { return nil }
                windowId = CGWindowID(number)
            case "--timeout-ms":
                guard let number = Int32(value), number > 0 else { return nil }
                timeoutMs = Int(number)
            default: return nil
            }
        }
        if selectedConversation {
            if !tag.isEmpty {
                guard !tag.hasPrefix("--"),
                      !tag.contains(where: { $0.isWhitespace || $0 == ":" || $0 == "[" || $0 == "]" }) else { return nil }
            }
        } else {
            guard !tag.isEmpty, !tag.hasPrefix("--"),
                  !tag.contains(where: { $0.isWhitespace || $0 == ":" || $0 == "[" || $0 == "]" }) else { return nil }
        }
    }
}

protocol TimedResult: Encodable {
    var elapsedMs: Int { get set }
}

struct Snapshot: TimedResult {
    var ok = true
    var code: String? = nil
    var reason: String? = nil
    var matched = false
    var found = false
    var windowNotFound = false
    var windowId: CGWindowID? = nil
    var windowIdSupported = false
    var expanded = false
    var autoExpanded = false
    var thinkingTitle = ""
    var steps: [String] = []
    var complete = false
    var hasStop = false
    var elapsedMs = 0
    var visited = 0
    var timedOut = false
}

struct SelectedConversationSnapshot: TimedResult {
    var ok = true
    var code: String? = nil
    var found = false
    var windowNotFound = false
    var windowId: CGWindowID? = nil
    var windowIdSupported = false
    var convId = ""
    var title = ""
    var windowTitle = ""
    var tagMatched = false
    var elapsedMs = 0
    var timedOut = false
}

final class AXCircuitBreaker {
    private(set) var consecutiveCannotComplete = 0
    private(set) var tripped = false

    func record(_ error: AXError) {
        if error == .cannotComplete {
            consecutiveCannotComplete += 1
            if consecutiveCannotComplete >= 2 { tripped = true }
        } else {
            consecutiveCannotComplete = 0
        }
    }
}

func prepareAX(_ element: AXUIElement, until deadline: DispatchTime) -> Bool {
    let now = DispatchTime.now().uptimeNanoseconds
    guard deadline.uptimeNanoseconds > now else { return false }
    let remaining = Double(deadline.uptimeNanoseconds - now) / 1_000_000_000.0
    let timeout = Float(min(0.5, remaining))
    return AXUIElementSetMessagingTimeout(element, timeout) == .success
}

struct AXElementKey: Hashable {
    let element: AXUIElement
    static func == (lhs: AXElementKey, rhs: AXElementKey) -> Bool {
        CFEqual(lhs.element, rhs.element)
    }
    func hash(into hasher: inout Hasher) {
        hasher.combine(CFHash(element))
    }
}

struct BatchedAXNode {
    var role = ""
    var identifier = ""
    var title = ""
    var description = ""
    var children: [AXUIElement] = []
}


// App-level AX reads have their own error classification. Never feed them to a node breaker.
struct GeminiInventory {
    var windows: [AXUIElement] = []
    var complete = true
    var blocked = false
    var readable: Bool { complete && !windows.isEmpty }

    // These reads describe the whole application, not consecutive failures on tree nodes.
    mutating func recordInventoryRead(_ error: AXError, hasValue: Bool) {
        if error == .noValue || error == .attributeUnsupported { return }
        if error != .success || !hasValue { complete = false }
    }
}

func sameAXWindow(_ equal: Bool, _ pid: pid_t, _ id: UInt32?, _ other: pid_t, _ otherId: UInt32?) -> Bool {
    equal || (pid == other && (id ?? 0) > 0 && id == otherId)
}

func blockingWindow(_ role: String, _ subrole: String, _ ident: String) -> Bool {
    ident == "open-panel" || [role, subrole].contains { ["axdialog", "axsheet", "axsystemdialog"].contains($0.lowercased()) }
}

// The title changes with the settings page. Look only in the window chrome, never down a chat history.
func isSettingsWindow<E>(_ window: E, read: (E) throws -> (String, String, [E])) rethrows -> Bool {
    var queue = [window]
    var i = 0
    while i < queue.count && i < 128 {
        let (id, role, children) = try read(queue[i])
        if id == "settings_search_field" { return true }
        if id == "new_chat_button" || id.hasPrefix("chat-input-mode-") || id.hasPrefix("sidebar.conversation.") { return false }
        if role != "AXOutline" && role != "AXWebArea" && role != "AXRow" { queue += children }
        i += 1
    }
    return false
}

// AXWindows lists the windows of the current desktop only, and the main window only counts while it was the last one in use.
// A full-screen Gemini drops out of both once its settings window was used. It still answers under its own element number.
typealias SpacesForWindowsFn = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
typealias ElementForTokenFn = @convention(c) (CFData) -> Unmanaged<AXUIElement>?
let spacesOfWindow: ((Int) -> Int)? = {
    guard let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
          let main = dlsym(sky, "CGSMainConnectionID"), let copy = dlsym(sky, "CGSCopySpacesForWindows") else { return nil }
    let connection = unsafeBitCast(main, to: (@convention(c) () -> Int32).self)()
    let spaces = unsafeBitCast(copy, to: SpacesForWindowsFn.self)
    return { (spaces(connection, 7, [$0] as CFArray)?.takeRetainedValue() as? [Any])?.count ?? 0 }
}()
let elementForToken: ElementForTokenFn? = {
    guard let h = dlopen(nil, RTLD_LAZY), let s = dlsym(h, "_AXUIElementCreateWithRemoteToken") else { return nil }
    return unsafeBitCast(s, to: ElementForTokenFn.self)
}()

/// Main-sized windows that are off screen yet still belong to a desktop. A closed window belongs to none.
func otherDesktopWindowIds(_ rows: [[String: Any]], pid: pid_t, spaces: (Int) -> Int) -> Set<UInt32> {
    Set(rows.compactMap { row in
        guard row[kCGWindowOwnerPID as String] as? pid_t == pid, row[kCGWindowLayer as String] as? Int == 0,
              row[kCGWindowIsOnscreen as String] as? Bool != true,
              let bounds = row[kCGWindowBounds as String] as? [String: Double],
              (bounds["Width"] ?? 0) >= 480, (bounds["Height"] ?? 0) >= 360,
              let id = row[kCGWindowNumber as String] as? Int, id > 0, spaces(id) > 0 else { return nil }
        return UInt32(id)
    })
}

func elementToken(_ pid: pid_t, _ number: UInt64) -> Data {
    var token = Data()
    withUnsafeBytes(of: pid) { token.append(contentsOf: $0) }
    withUnsafeBytes(of: Int32(0)) { token.append(contentsOf: $0) }
    withUnsafeBytes(of: Int32(0x636f636f)) { token.append(contentsOf: $0) }
    withUnsafeBytes(of: number) { token.append(contentsOf: $0) }
    return token
}

func otherDesktopWindows(_ pid: pid_t, windowId: (AXUIElement) -> UInt32?) -> [AXUIElement] {
    guard let spaces = spacesOfWindow, let make = elementForToken,
          let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    var wanted = otherDesktopWindowIds(rows, pid: pid, spaces: spaces)
    var found: [AXUIElement] = []
    let end = Date().addingTimeInterval(0.15)
    var number: UInt64 = 0
    while !wanted.isEmpty && number < 10_000 && Date() < end {
        defer { number += 1 }
        guard let element = make(elementToken(pid, number) as CFData)?.takeRetainedValue() else { continue }
        var role: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success,
              role as? String == kAXWindowRole, let id = windowId(element), wanted.remove(id) != nil else { continue }
        found.append(element)
    }
    return found
}

func geminiInventory(_ pid: pid_t, deadline: DispatchTime, using fn: AXUIElementGetWindowFn?, session: LiveAXSession) -> GeminiInventory {
    let app = AXUIElementCreateApplication(pid)
    var result = GeminiInventory()
    func read(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        let error: AXError = prepareAX(el, until: deadline)
            ? AXUIElementCopyAttributeValue(el, key as CFString, &value) : .cannotComplete
        result.recordInventoryRead(error, hasValue: value != nil)
        return error == .success ? value : nil
    }
    func single(_ key: String) -> AXUIElement? {
        guard let value = read(app, key) else { return nil }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { result.complete = false; return nil }
        return (value as! AXUIElement)
    }
    let raw = read(app, kAXWindowsAttribute)
    var all = raw as? [AXUIElement] ?? []
    if raw != nil && !(raw is [AXUIElement]) { result.complete = false }
    all += [single(kAXMainWindowAttribute), single(kAXFocusedWindowAttribute)].compactMap { $0 }
    var ids: [UInt32?] = []
    func take(_ w: AXUIElement) {
        var owner: pid_t = 0
        guard prepareAX(w, until: deadline), AXUIElementGetPid(w, &owner) == .success, owner == pid else {
            result.complete = false
            return
        }
        let id = resolveWindowId(w, using: fn)
        if result.windows.indices.contains(where: { sameAXWindow(CFEqual(result.windows[$0], w), pid, ids[$0], owner, id) }) { return }
        let subrole = read(w, kAXSubroleAttribute) as? String ?? ""
        if subrole.lowercased() == "axtooltip" { return }
        if isSettingsWindow(w, read: { el in
            let node = session.batch(el)
            return (node.identifier, node.role, node.children)
        }) { return }
        result.windows.append(w)
        ids.append(id)
        if read(w, kAXMinimizedAttribute) as? Bool != false { result.blocked = true }
        let role = read(w, kAXRoleAttribute) as? String ?? ""
        let ident = read(w, kAXIdentifierAttribute) as? String ?? ""
        let sheets = read(w, "AXSheets") as? [AXUIElement] ?? []
        let modal = read(w, kAXModalAttribute) as? Bool
        if blockingWindow(role, subrole, ident) || !sheets.isEmpty || modal == true { result.blocked = true }
        // Some AX providers expose a sheet only as a child of the parent window.
        if !result.blocked {
            let children = read(w, kAXChildrenAttribute) as? [AXUIElement] ?? []
            for child in children {
                guard let childRole = read(child, kAXRoleAttribute) as? String else { result.complete = false; break }
                if blockingWindow(childRole, "", "") { result.blocked = true; break }
            }
        }
        if role.isEmpty || subrole.isEmpty { result.complete = false }
    }
    all.forEach(take)
    if result.windows.isEmpty {
        otherDesktopWindows(pid, windowId: { resolveWindowId($0, using: fn) }).forEach(take)
    }
    return result
}

final class LiveAXSession {
    let deadline: DispatchTime
    let breaker = AXCircuitBreaker()
    private var cache: [AXElementKey: BatchedAXNode] = [:]
    private let batchAttrNames: [String] = [
        kAXRoleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXChildrenAttribute
    ]
    private lazy var batchCFArray: CFArray = batchAttrNames as CFArray

    init(deadline: DispatchTime) {
        self.deadline = deadline
    }

    private func unpack(_ raw: AnyObject) -> AnyObject? {
        if raw is NSNull { return nil }
        guard CFGetTypeID(raw) == AXValueGetTypeID() else { return raw }
        let val = raw as! AXValue
        guard AXValueGetType(val) == .axError else { return raw }
        var err = AXError.success
        if AXValueGetValue(val, .axError, &err) {
            breaker.record(err)
        }
        return nil
    }

    func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        guard !breaker.tripped, prepareAX(element, until: deadline) else { return nil }
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        breaker.record(err)
        return err == .success ? value : nil
    }

    func batch(_ element: AXUIElement) -> BatchedAXNode {
        let key = AXElementKey(element: element)
        if let cached = cache[key] { return cached }
        var node = BatchedAXNode()
        guard !breaker.tripped, prepareAX(element, until: deadline) else { return node }
        var raw: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(element, batchCFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &raw)
        breaker.record(err)
        if err == .success, let values = raw as? [AnyObject], values.count == batchAttrNames.count {
            func str(_ idx: Int) -> String {
                ((unpack(values[idx]) as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
            node.role = str(0)
            node.identifier = str(1)
            node.title = str(2)
            node.description = str(3)
            node.children = (unpack(values[4]) as? [AXUIElement]) ?? []
        } else if err == .attributeUnsupported || err == .noValue {
            func singleStr(_ name: String) -> String {
                (attribute(element, name) as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
            node.role = singleStr(kAXRoleAttribute)
            node.identifier = singleStr(kAXIdentifierAttribute)
            node.title = singleStr(kAXTitleAttribute)
            node.description = singleStr(kAXDescriptionAttribute)
            node.children = (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
        }
        cache[key] = node
        return node
    }

    func text(_ element: AXUIElement, _ name: String) -> String {
        switch name {
        case kAXRoleAttribute: return batch(element).role
        case kAXIdentifierAttribute: return batch(element).identifier
        case kAXTitleAttribute: return batch(element).title
        case kAXDescriptionAttribute: return batch(element).description
        default:
            return (attribute(element, name) as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    func children(_ element: AXUIElement) -> [AXUIElement] {
        batch(element).children
    }

    func size(_ element: AXUIElement) -> CGSize? {
        guard let value = attribute(element, kAXSizeAttribute), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
    }
}

typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

func resolveAXUIElementGetWindow() -> AXUIElementGetWindowFn? {
    guard let handle = dlopen(nil, RTLD_LAZY),
          let sym = dlsym(handle, "_AXUIElementGetWindow") else {
        return nil
    }
    return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
}

func resolveWindowId(_ element: AXUIElement, using fn: AXUIElementGetWindowFn?) -> CGWindowID? {
    guard let fn else { return nil }
    var wid: CGWindowID = 0
    return fn(element, &wid) == .success && wid > 0 ? wid : nil
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func string(_ element: AXUIElement, _ name: String) -> String {
    (attribute(element, name) as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
}

func windowSize(_ element: AXUIElement) -> CGSize? {
    guard let value = attribute(element, kAXSizeAttribute), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
}

let completionLabels: Set<String> = ["complete", "completed", "已完成"]
let thinkingLabels: Set<String> = [
    "thinking it through", "thinking", "show thinking", "hide thinking",
    "思考过程", "思考中", "正在思考", "显示思考", "显示思考过程", "展开思考", "展开思考过程",
    "隐藏思考", "隐藏思考过程", "折叠思考", "折叠思考过程"
]
let stopLabels: Set<String> = ["stop response", "停止回应", "停止回复", "停止生成"]
let buttonLabelSuffix = CharacterSet(charactersIn: " ….!。！")
let nonLogRoles: Set<String> = [
    kAXButtonRole, kAXCheckBoxRole, kAXPopUpButtonRole, kAXMenuRole, kAXMenuItemRole,
    kAXTextAreaRole, kAXTextFieldRole, kAXHeadingRole, "AXLink"
]

func isThinkingLabel(_ label: String) -> Bool {
    thinkingLabels.contains(label) || label.hasPrefix("thinking it through:") || label.hasPrefix("思考过程：")
}

struct AXTree<Node> {
    var text: (Node, String) -> String
    var children: (Node) -> [Node]
    var size: (Node) -> CGSize?
    var selectedRows: (Node) -> [Node] = { _ in [] }
    var isSelected: (Node) -> Bool = { _ in false }
    var press: (Node) -> Bool = { _ in false }
    var windowId: (Node) -> CGWindowID? = { _ in nil }
    var windowIdSupported: Bool = false
    var isAxBusy: () -> Bool = { false }

    func label(_ element: Node) -> String {
        let description = text(element, kAXDescriptionAttribute)
        return description.isEmpty ? text(element, kAXTitleAttribute) : description
    }
}

enum Heading {
    case content, currentTurn, otherTurn

    init(_ label: String, tag: String, turn: Int) {
        guard label.hasPrefix("[GD:"), let end = label.firstIndex(of: "]") else {
            self = .content
            return
        }
        var parts = label.dropFirst(4)[..<end].split(separator: ":", omittingEmptySubsequences: false)[...]
        guard let headingTag = parts.popFirst(), headingTag == tag else { self = .otherTurn; return }
        var markedTurn = 1
        if let first = parts.first, first.hasPrefix("T") {
            guard let number = Int(first.dropFirst()), number > 0 else { self = .otherTurn; return }
            markedTurn = number
            parts = parts.dropFirst()
        }
        if let suffix = parts.popFirst() {
            guard suffix.hasPrefix("C") || suffix.hasPrefix("N") || suffix.hasPrefix("I"),
                  suffix.dropFirst().allSatisfy({ $0 >= "0" && $0 <= "9" }),
                  let number = Int(suffix.dropFirst()), number > 0 else { self = .otherTurn; return }
        }
        self = parts.isEmpty && markedTurn == turn ? .currentTurn : .otherTurn
    }

    static func isBase(_ label: String, tag: String, turn: Int) -> Bool {
        guard label.hasPrefix("[GD:"), let end = label.firstIndex(of: "]") else { return false }
        var parts = label.dropFirst(4)[..<end].split(separator: ":", omittingEmptySubsequences: false)[...]
        guard let headingTag = parts.popFirst(), headingTag == tag else { return false }
        var markedTurn = 1
        if let first = parts.first, first.hasPrefix("T") {
            guard let number = Int(first.dropFirst()), number > 0 else { return false }
            markedTurn = number
            parts = parts.dropFirst()
        }
        return parts.isEmpty && markedTurn == turn
    }
}

private struct Disclosure {
    var steps: [String] = []
    var complete = false
    var hasThinkingLabel = false
    var nestedSteps = 0
    var hasOtherControls = false
}

private struct PendingDisclosure {
    let buttonDepth: Int
    let title: String
    let identified: Bool
    let valueExpanded: Bool
}

final class Scanner<Node> {
    private let maxDepth = 24
    private let maxNodes = 6000
    private let tree: AXTree<Node>
    private let options: Options
    private let deadline: DispatchTime
    private var visited = 0
    private var result = Snapshot()
    private var turnEnded = false
    private var responseStarted = false
    private var headingDepth = -1
    private var pendingDisclosure: PendingDisclosure?
    private var collapsedThinkingNode: Node?
    /// Explicit AXSelected sidebar button, used only when AXOutline.selectedRows is empty.
    private struct ExplicitSelection {
        var convId = ""
        var node: Node?
        var invalid = false
    }
    init(tree: AXTree<Node>, options: Options, deadline: DispatchTime) {
        self.tree = tree
        self.options = options
        self.deadline = deadline
    }

    private var withinBudget: Bool { visited < maxNodes && DispatchTime.now() < deadline && !tree.isAxBusy() }

    private struct PathStep {
        let children: [Node]
        let index: Int
        let depth: Int
    }

    private func selectedConversation(in window: Node) -> (convId: String, title: String)? {
        let winTitle = tree.text(window, kAXTitleAttribute)
        var foundOutline = false
        var explicit = ExplicitSelection()
        var hit = findSelectedConversationInOutline(window, depth: 0, foundOutline: &foundOutline, explicit: &explicit)
        if hit == nil, !explicit.invalid, let node = explicit.node, withinBudget,
           tree.isSelected(node),
           tree.text(node, kAXIdentifierAttribute) == "sidebar.conversation." + explicit.convId,
           tree.text(window, kAXTitleAttribute) == winTitle, withinBudget {
            hit = (convId: explicit.convId, title: tree.label(node))
        }
        return hit
    }

    func scan(windows: [Node], readWindows: Bool = true, blocked: Bool = false) -> Snapshot {
        if options.windowId != nil && !tree.windowIdSupported {
            result = Snapshot()
            result.windowIdSupported = false
            result.windowNotFound = false
            result.found = false
            result.visited = visited
            result.timedOut = DispatchTime.now() >= deadline
            result.ok = readWindows && !result.timedOut
            return result
        }
        var lastWindowId: CGWindowID? = nil
        var matchedTargetWindow = false
        for window in windows where withinBudget {
            var wid: CGWindowID? = nil
            if let targetId = options.windowId {
                wid = tree.windowId(window)
                guard wid == targetId, isMainWindow(window) else { continue }
                matchedTargetWindow = true
            } else {
                guard isMainWindow(window) else { continue }
                wid = tree.windowId(window)
            }
            result = Snapshot()
            result.windowIdSupported = tree.windowIdSupported
            turnEnded = false
            responseStarted = false
            headingDepth = -1
            pendingDisclosure = nil
            collapsedThinkingNode = nil
            if lastWindowId == nil { lastWindowId = wid }

            // Early exit when --conv-id is given and sidebar confirms another conversation is selected.
            if !options.convId.isEmpty {
                if let selected = selectedConversation(in: window), selected.convId != options.convId {
                    result.matched = false
                    result.found = false
                    result.windowId = wid
                    result.reason = "not-selected"
                    break
                }
            }

            // Stage 1: reverse lookup of the current turn's base heading (skips historical turns).
            var fallbackPath: [PathStep]? = nil
            var basePath: [PathStep]? = nil
            var currentPath: [PathStep] = []
            locateHeadingReverse(window, depth: 0, path: &currentPath, basePath: &basePath, fallbackPath: &fallbackPath)

            // Stage 2: local forward collection starting from the located heading.
            if let path = basePath ?? fallbackPath {
                walkForward(from: path)
            }
            if result.matched && !result.hasStop && withinBudget {
                findStopButtonShallow(window, depth: 0)
            }
            if result.matched {
                result.found = true
                result.windowId = wid
                if readWindows && !blocked && options.autoExpand && result.hasStop && !result.expanded && result.steps.isEmpty,
                   let target = collapsedThinkingNode, withinBudget {
                    result.autoExpanded = tree.press(target)
                }
                break
            }
            if options.windowId != nil {
                break
            }
        }
        result.windowIdSupported = tree.windowIdSupported
        result.windowNotFound = options.windowId != nil && !matchedTargetWindow
        if result.windowId == nil && !result.windowNotFound {
            result.windowId = options.windowId ?? lastWindowId
        }
        result.visited = visited
        if !result.matched {
            result.hasStop = false
            result.found = false
        }
        result.timedOut = DispatchTime.now() >= deadline
        if tree.isAxBusy() {
            result.ok = false
            result.code = "ax-busy"
        } else {
            result.ok = readWindows && !result.timedOut
        }
        return result
    }

    func scanSelectedConversation(windows: [Node], readWindows: Bool = true) -> SelectedConversationSnapshot {
        var selected = SelectedConversationSnapshot()
        selected.windowIdSupported = tree.windowIdSupported
        if options.windowId != nil && !tree.windowIdSupported {
            selected.windowNotFound = false
            selected.found = false
            selected.timedOut = DispatchTime.now() >= deadline
            selected.ok = readWindows && !selected.timedOut
            return selected
        }
        var matchedTargetWindow = false
        for window in windows where withinBudget {
            var wid: CGWindowID? = nil
            if let targetId = options.windowId {
                wid = tree.windowId(window)
                guard wid == targetId, isMainWindow(window) else { continue }
                matchedTargetWindow = true
            } else {
                guard isMainWindow(window) else { continue }
                wid = tree.windowId(window)
            }
            let winTitle = tree.text(window, kAXTitleAttribute)
            if selected.windowTitle.isEmpty && !winTitle.isEmpty {
                selected.windowTitle = winTitle
            }
            if selected.windowId == nil && wid != nil {
                selected.windowId = wid
            }
            var foundOutline = false
            var explicit = ExplicitSelection()
            var hit = findSelectedConversationInOutline(window, depth: 0, foundOutline: &foundOutline, explicit: &explicit)
            // Confirm the fallback only after a complete, unambiguous, in-budget window traversal.
            if hit == nil, !explicit.invalid, let node = explicit.node, withinBudget,
               tree.isSelected(node),
               tree.text(node, kAXIdentifierAttribute) == "sidebar.conversation." + explicit.convId,
               tree.text(window, kAXTitleAttribute) == winTitle, withinBudget {
                hit = (convId: explicit.convId, title: tree.label(node))
            }
            if let hit {
                selected.convId = hit.convId
                selected.title = hit.title
                selected.windowTitle = winTitle
                selected.windowId = wid ?? selected.windowId
                selected.found = true
                break
            }
            if !foundOutline && !options.tag.isEmpty && findTagHeading(window, depth: 0) {
                selected.tagMatched = true
                selected.windowTitle = winTitle
                selected.windowId = wid ?? selected.windowId
                selected.found = true
                break
            }
            if options.windowId != nil {
                break
            }
        }
        selected.windowNotFound = options.windowId != nil && !matchedTargetWindow
        if selected.windowId == nil && !selected.windowNotFound, let targetId = options.windowId {
            selected.windowId = targetId
        }
        selected.timedOut = DispatchTime.now() >= deadline
        if tree.isAxBusy() {
            selected.ok = false
            selected.code = "ax-busy"
        } else {
            selected.ok = readWindows && !selected.timedOut
        }
        return selected
    }

    private func findSelectedConversationInOutline(_ element: Node, depth: Int, foundOutline: inout Bool, explicit: inout ExplicitSelection) -> (convId: String, title: String)? {
        guard depth <= 10 && withinBudget else { return nil }
        visited += 1
        let role = tree.text(element, kAXRoleAttribute)
        if role == kAXMenuBarRole || role == kAXTextAreaRole || role == kAXStaticTextRole { return nil }
        if role == kAXOutlineRole {
            foundOutline = true
            let rows = tree.selectedRows(element)
            if rows.isEmpty {
                collectExplicitSelection(element, into: &explicit)
                return nil
            }
            // Fail closed on multiple selected rows.
            if rows.count > 1 {
                explicit.invalid = true
                return nil
            }
            var found: [(convId: String, title: String)] = []
            collectConversationsFromRow(rows[0], depth: 0, into: &found)
            let distinct = Set(found.map(\.convId))
            if distinct.count > 1 {
                explicit.invalid = true
                return nil
            }
            return found.first
        }
        guard depth < 10 && withinBudget else { return nil }
        for child in tree.children(element) {
            guard withinBudget else { break }
            if let hit = findSelectedConversationInOutline(child, depth: depth + 1, foundOutline: &foundOutline, explicit: &explicit) {
                return hit
            }
            if explicit.invalid { return nil }
        }
        return nil
    }

    /// Walks only AXOutline > AXRow > AXCell > AXButton. Reads role/children on rows and cells,
    /// the identifier on cell children, and role + AXSelected only on `sidebar.conversation.*` buttons.
    private func collectExplicitSelection(_ outline: Node, into explicit: inout ExplicitSelection) {
        let prefix = "sidebar.conversation."
        for row in tree.children(outline) {
            guard withinBudget && !explicit.invalid else { return }
            visited += 1
            guard tree.text(row, kAXRoleAttribute) == kAXRowRole else { continue }
            for cell in tree.children(row) {
                guard withinBudget else { return }
                visited += 1
                guard tree.text(cell, kAXRoleAttribute) == kAXCellRole else { continue }
                for button in tree.children(cell) {
                    guard withinBudget else { return }
                    visited += 1
                    let identifier = tree.text(button, kAXIdentifierAttribute)
                    guard identifier.hasPrefix(prefix),
                          tree.text(button, kAXRoleAttribute) == kAXButtonRole,
                          tree.isSelected(button) else { continue }
                    let convId = String(identifier.dropFirst(prefix.count))
                    if !isValidConversationId(convId) || explicit.node != nil {
                        explicit.invalid = true
                        return
                    }
                    explicit.convId = convId
                    explicit.node = button
                }
            }
        }
    }

    private func isValidConversationId(_ convId: String) -> Bool {
        guard !convId.isEmpty && convId.utf8.count <= 256 else { return false }
        let disallowed = CharacterSet.whitespacesAndNewlines.union(.controlCharacters).union(.illegalCharacters)
        return convId.unicodeScalars.allSatisfy { !disallowed.contains($0) }
    }

    private func collectConversationsFromRow(_ element: Node, depth: Int, into hits: inout [(convId: String, title: String)]) {
        guard depth <= 6 && withinBudget else { return }
        visited += 1
        let identifier = tree.text(element, kAXIdentifierAttribute)
        let prefix = "sidebar.conversation."
        if identifier.hasPrefix(prefix) {
            let convId = String(identifier.dropFirst(prefix.count))
            if isValidConversationId(convId) {
                hits.append((convId: convId, title: tree.label(element)))
            }
        }
        guard depth < 6 && withinBudget else { return }
        for child in tree.children(element) {
            guard withinBudget else { break }
            collectConversationsFromRow(child, depth: depth + 1, into: &hits)
        }
    }

    private func matchesTagPrefix(_ label: String) -> Bool {
        let prefix = options.tag
        guard !prefix.isEmpty else { return false }
        return label.hasPrefix("[GD:\(prefix)-")
            || label.hasPrefix("[GD:\(prefix):")
            || label.hasPrefix("[GD:\(prefix)]")
    }

    private func findTagHeading(_ element: Node, depth: Int) -> Bool {
        guard depth <= maxDepth && withinBudget else { return false }
        visited += 1
        let role = tree.text(element, kAXRoleAttribute)
        if role == kAXOutlineRole || role == kAXMenuBarRole || role == kAXTextAreaRole || role == kAXStaticTextRole {
            return false
        }
        if tree.text(element, kAXIdentifierAttribute).hasPrefix("sidebar.") { return false }
        if role == kAXHeadingRole {
            for attr in [kAXDescriptionAttribute, kAXTitleAttribute, kAXValueAttribute] {
                if matchesTagPrefix(tree.text(element, attr)) {
                    return true
                }
            }
            return false
        }
        guard depth < maxDepth && withinBudget else { return false }
        let children = tree.children(element)
        if role == kAXGroupRole, !tree.text(element, kAXDescriptionAttribute).isEmpty,
           let first = children.first, tree.text(first, kAXRoleAttribute) == kAXTextAreaRole {
            return false
        }
        for child in children.reversed() {
            guard withinBudget else { break }
            if findTagHeading(child, depth: depth + 1) {
                return true
            }
        }
        return false
    }

    private func isStopNode(_ element: Node, role: String, identifier: String) -> Bool {
        if identifier == "stop_button" { return true }
        guard role == kAXButtonRole else { return false }
        let normalized = tree.label(element).lowercased().trimmingCharacters(in: buttonLabelSuffix)
        return stopLabels.contains(normalized)
    }

    private func locateHeadingReverse(_ element: Node, depth: Int, path: inout [PathStep],
                                      basePath: inout [PathStep]?, fallbackPath: inout [PathStep]?) {
        guard depth <= maxDepth && withinBudget && basePath == nil else { return }
        visited += 1
        let role = tree.text(element, kAXRoleAttribute)
        if role == kAXOutlineRole || role == kAXMenuBarRole { return }
        let identifier = tree.text(element, kAXIdentifierAttribute)
        if identifier.hasPrefix("sidebar.") { return }
        if isStopNode(element, role: role, identifier: identifier) {
            result.hasStop = true
            return
        }
        if role == kAXHeadingRole {
            for attribute in [kAXDescriptionAttribute, kAXTitleAttribute, kAXValueAttribute] {
                let text = tree.text(element, attribute)
                let heading = Heading(text, tag: options.tag, turn: options.turn)
                if heading == .content { continue }
                if heading == .currentTurn {
                    if Heading.isBase(text, tag: options.tag, turn: options.turn) {
                        basePath = path
                    } else {
                        fallbackPath = path
                    }
                }
                break
            }
            return
        }
        if role == kAXButtonRole || role == kAXTextAreaRole || role == kAXStaticTextRole { return }
        guard depth < maxDepth && withinBudget else { return }
        let children = tree.children(element)
        if role == kAXGroupRole, !tree.text(element, kAXDescriptionAttribute).isEmpty,
           let first = children.first, tree.text(first, kAXRoleAttribute) == kAXTextAreaRole {
            return
        }
        for idx in stride(from: children.count - 1, through: 0, by: -1) {
            guard withinBudget && basePath == nil else { break }
            path.append(PathStep(children: children, index: idx, depth: depth + 1))
            locateHeadingReverse(children[idx], depth: depth + 1, path: &path, basePath: &basePath, fallbackPath: &fallbackPath)
            path.removeLast()
        }
    }

    private func walkForward(from path: [PathStep]) {
        guard !path.isEmpty else { return }
        // Start from the deepest container at the located heading index, then unwind upward to trailing siblings.
        for level in stride(from: path.count - 1, through: 0, by: -1) {
            guard withinBudget && !(turnEnded && result.hasStop) else { break }
            let step = path[level]
            let startIdx = level == path.count - 1 ? step.index : step.index + 1
            guard startIdx < step.children.count else { continue }
            let savedPending = pendingDisclosure
            pendingDisclosure = nil
            for idx in startIdx..<step.children.count {
                guard withinBudget && !(turnEnded && result.hasStop) else { break }
                let child = step.children[idx]
                if let pending = pendingDisclosure, !turnEnded && !responseStarted {
                    let childRole = tree.text(child, kAXRoleAttribute)
                    let childFirst = childRole == kAXGroupRole ? tree.children(child).first : nil
                    let isResponseGroup = childRole == kAXGroupRole
                        && !tree.text(child, kAXDescriptionAttribute).isEmpty
                        && childFirst.map { tree.text($0, kAXRoleAttribute) == kAXTextAreaRole } == true
                    if !isResponseGroup && (childRole == kAXGroupRole || childRole == kAXStaticTextRole || childRole == "AXLayoutArea") {
                        var disclosure = Disclosure()
                        collect(child, depth: step.depth, buttonDepth: pending.buttonDepth, into: &disclosure)
                        commitDisclosure(disclosure, pending: pending)
                        pendingDisclosure = nil
                        continue
                    }
                    pendingDisclosure = nil
                }
                walk(child, depth: step.depth)
            }
            pendingDisclosure = savedPending
        }
    }

    private func findStopButtonShallow(_ element: Node, depth: Int) {
        guard depth <= 6 && withinBudget && !result.hasStop else { return }
        visited += 1
        let role = tree.text(element, kAXRoleAttribute)
        if role == kAXOutlineRole || role == kAXMenuBarRole || role == kAXStaticTextRole || role == kAXTextAreaRole { return }
        let identifier = tree.text(element, kAXIdentifierAttribute)
        if identifier.hasPrefix("sidebar.") { return }
        if isStopNode(element, role: role, identifier: identifier) {
            result.hasStop = true
            return
        }
        if role == kAXButtonRole || role == kAXScrollAreaRole || role == "AXWebArea" { return }
        guard depth < 6 && withinBudget else { return }
        for child in tree.children(element) {
            guard withinBudget && !result.hasStop else { break }
            findStopButtonShallow(child, depth: depth + 1)
        }
    }

    private func isMainWindow(_ window: Node) -> Bool {
        guard tree.text(window, kAXRoleAttribute) == kAXWindowRole else { return false }
        let title = tree.text(window, kAXTitleAttribute).lowercased()
        let excludedTitles = ["usage limits", "settings", "preferences", "使用限制", "设置", "偏好设置"]
        if excludedTitles.contains(title) || excludedTitles.contains(where: { title == "gemini — \($0)" }) {
            return false
        }
        let subrole = tree.text(window, kAXSubroleAttribute)
        if subrole.lowercased() == "axtooltip" || blockingWindow("", subrole, tree.text(window, kAXIdentifierAttribute)) || subrole == kAXFloatingWindowSubrole { return false }
        if let size = tree.size(window), size.width < 60 || size.height < 60 { return false }
        return true
    }

    private func walk(_ element: Node, depth: Int) {
        guard depth <= maxDepth && withinBudget else { return }
        if turnEnded && result.hasStop { return }
        visited += 1
        let role = tree.text(element, kAXRoleAttribute)
        if role == kAXOutlineRole || role == kAXMenuBarRole { return }
        let identifier = tree.text(element, kAXIdentifierAttribute)
        if identifier.hasPrefix("sidebar.") { return }
        if identifier == "stop_button" { result.hasStop = true }

        if role == kAXHeadingRole {
            for attribute in [kAXDescriptionAttribute, kAXTitleAttribute, kAXValueAttribute] {
                let heading = Heading(tree.text(element, attribute), tag: options.tag, turn: options.turn)
                if heading == .content { continue }
                if heading == .currentTurn && !turnEnded {
                    result.matched = true
                    responseStarted = false
                    headingDepth = depth
                } else if result.matched {
                    turnEnded = true
                }
                break
            }
            return
        }
        if role == kAXButtonRole {
            let title = tree.label(element)
            let normalized = title.lowercased().trimmingCharacters(in: buttonLabelSuffix)
            if identifier == "stop_button" || stopLabels.contains(normalized) {
                result.hasStop = true
            } else if result.matched && !turnEnded && !responseStarted {
                readDisclosure(element, depth: depth, title: title, normalized: normalized, identifier: identifier)
            }
            return
        }
        if role == kAXTextAreaRole {
            if result.matched && !turnEnded { responseStarted = true }
            return
        }
        if role == kAXStaticTextRole { return }

        guard depth < maxDepth && withinBudget else { return }
        let children = tree.children(element)
        // Gemini wraps its response in a group whose first child holds the rendered body.
        if role == kAXGroupRole, !tree.text(element, kAXDescriptionAttribute).isEmpty,
           let first = children.first, tree.text(first, kAXRoleAttribute) == kAXTextAreaRole {
            if result.matched && !turnEnded { responseStarted = true }
            return
        }
        // Scope pending sibling disclosure strictly to this parent container's children.
        let savedPending = pendingDisclosure
        pendingDisclosure = nil
        for child in children {
            guard withinBudget && !(turnEnded && result.hasStop) else { break }
            if let pending = pendingDisclosure, !turnEnded && !responseStarted {
                let childRole = tree.text(child, kAXRoleAttribute)
                let childFirst = childRole == kAXGroupRole ? tree.children(child).first : nil
                let isResponseGroup = childRole == kAXGroupRole
                    && !tree.text(child, kAXDescriptionAttribute).isEmpty
                    && childFirst.map { tree.text($0, kAXRoleAttribute) == kAXTextAreaRole } == true
                if !isResponseGroup && (childRole == kAXGroupRole || childRole == kAXStaticTextRole || childRole == "AXLayoutArea") {
                    var disclosure = Disclosure()
                    collect(child, depth: depth + 1, buttonDepth: pending.buttonDepth, into: &disclosure)
                    commitDisclosure(disclosure, pending: pending)
                    pendingDisclosure = nil
                    continue
                }
                pendingDisclosure = nil
            }
            walk(child, depth: depth + 1)
        }
        pendingDisclosure = savedPending
    }

    private func commitDisclosure(_ disclosure: Disclosure, pending: PendingDisclosure) {
        // A streaming summary can replace the disclosure's label. Its nested text log (depth > buttonDepth + 2) identifies it.
        let hasStepLog = !disclosure.hasOtherControls && !disclosure.steps.isEmpty
            && (disclosure.nestedSteps >= 1 || disclosure.complete)
        guard pending.identified || disclosure.hasThinkingLabel || hasStepLog else { return }
        result.thinkingTitle = pending.title
        result.expanded = pending.valueExpanded || !disclosure.steps.isEmpty
        result.steps.append(contentsOf: disclosure.steps)
        result.complete = result.complete || disclosure.complete
    }

    private func readDisclosure(_ element: Node, depth: Int, title: String, normalized: String, identifier: String) {
        let value = tree.text(element, kAXValueAttribute)
        let identified = isThinkingLabel(normalized)
            || identifier.range(of: #"(^|[._-])(thinking|thoughts?|reasoning)($|[._-])"#, options: [.regularExpression, .caseInsensitive]) != nil
            || ((value == "Expanded" || value == "Collapsed")
                && isThinkingLabel(tree.text(element, kAXTitleAttribute).lowercased().trimmingCharacters(in: buttonLabelSuffix)))
        if value == "Collapsed" {
            // Live Gemini.app renders a collapsed thinking summary at the same depth as the turn heading
            // with an empty identifier/title and dynamic summary text in AXDescription (no child controls).
            let collapsedSummary = !identified
                && depth == headingDepth
                && identifier.isEmpty
                && !title.isEmpty
                && tree.text(element, kAXTitleAttribute).isEmpty
                && tree.children(element).isEmpty
            if identified || collapsedSummary {
                result.thinkingTitle = title
                result.expanded = false
                collapsedThinkingNode = element
            }
            return
        }
        guard identified || value == "Expanded" else { return }
        let pending = PendingDisclosure(
            buttonDepth: depth,
            title: title,
            identified: identified,
            valueExpanded: value == "Expanded"
        )
        var disclosure = Disclosure()
        let directChildren = (depth < maxDepth && withinBudget) ? tree.children(element) : []
        for child in directChildren {
            guard withinBudget else { break }
            collect(child, depth: depth + 1, buttonDepth: depth, into: &disclosure)
        }
        if !disclosure.steps.isEmpty || disclosure.complete || disclosure.hasThinkingLabel {
            commitDisclosure(disclosure, pending: pending)
        } else {
            // In live Gemini.app, the expanded AXButton is a leaf and its step rows live in its sibling AXGroup.
            if identified {
                result.thinkingTitle = title
                result.expanded = pending.valueExpanded
            }
            pendingDisclosure = pending
        }
    }

    private func collect(_ element: Node, depth: Int, buttonDepth: Int, into disclosure: inout Disclosure) {
        guard depth <= maxDepth && withinBudget else { return }
        visited += 1
        let role = tree.text(element, kAXRoleAttribute)
        if role == kAXOutlineRole || role == kAXMenuBarRole || tree.text(element, kAXIdentifierAttribute).hasPrefix("sidebar.") { return }
        if role == kAXStaticTextRole {
            let value = tree.text(element, kAXValueAttribute)
            let step = value.isEmpty ? tree.label(element) : value
            let normalized = step.lowercased().trimmingCharacters(in: buttonLabelSuffix)
            if completionLabels.contains(normalized) {
                disclosure.complete = true
            } else if thinkingLabels.contains(normalized) {
                disclosure.hasThinkingLabel = true
            } else if !step.isEmpty {
                disclosure.steps.append(step)
                if depth > buttonDepth + 2 { disclosure.nestedSteps += 1 }
            }
            return
        }
        guard !nonLogRoles.contains(role) else {
            disclosure.hasOtherControls = true
            return
        }
        guard depth < maxDepth && withinBudget else { return }
        for child in tree.children(element) {
            guard withinBudget else { break }
            collect(child, depth: depth + 1, buttonDepth: buttonDepth, into: &disclosure)
        }
    }
}

#if !AX_THINKING_FIXTURE
@main
enum CLI {
    static func writeLine(_ data: Data) {
        (data + Data([0x0a])).withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
            guard let base = buffer.baseAddress else { return }
            var offset = 0
            while offset < buffer.count {
                let count = Darwin.write(STDOUT_FILENO, base.advanced(by: offset), buffer.count - offset)
                if count > 0 { offset += count }
                else if count == -1 && errno == EINTR { continue }
                else { break } // The reader's parent may already have closed the pipe.
            }
        }
    }

    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let started = DispatchTime.now()
        let outputLock = NSLock()
        @Sendable func emit<T: TimedResult>(_ snapshot: T, exitCode: Int32 = 0) -> Never {
            outputLock.lock()
            var result = snapshot
            result.elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1_000_000)
            let json = (try? JSONEncoder().encode(result)) ?? Data("{\"ok\":false}".utf8)
            writeLine(json)
            _exit(exitCode)
        }

        let args = Array(CommandLine.arguments.dropFirst())
        if args == ["--self-test"] {
            let (ok, failures) = runSelfTest()
            let payload: [String: Any] = ["ok": ok, "failures": failures]
            let data = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])) ?? Data("{\"ok\":false}".utf8)
            writeLine(data)
            if !ok { exit(1) }
            return
        }
        if args == ["--help"] {
            writeLine(Data("Usage: gemini-ax-reader --tag <shortTag> [--conv-id <id>] [--turn <int>] [--pid <int>] [--window-id <uint32>] [--timeout-ms <int>] [--auto-expand] | --selected-conversation [--tag <prefix>] [--pid <int>] [--window-id <uint32>] [--timeout-ms <int>]".utf8))
            return
        }
        let getWindowIdFn = resolveAXUIElementGetWindow()
        let windowIdSupported = getWindowIdFn != nil
        guard let options = Options(args) else {
            emit(Snapshot(ok: false, windowIdSupported: windowIdSupported), exitCode: 64)
        }
        let deadline = started + .milliseconds(options.timeoutMs)
        // Exit independently of the thread making the potentially blocking AX IPC call.
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: deadline) {
            if options.selectedConversation {
                emit(SelectedConversationSnapshot(ok: false, windowIdSupported: windowIdSupported, timedOut: true))
            } else {
                emit(Snapshot(ok: false, windowIdSupported: windowIdSupported, timedOut: true))
            }
        }

        let pids: [pid_t]
        if let explicitPid = options.pid {
            pids = [explicitPid]
        } else {
            pids = NSWorkspace.shared.runningApplications.filter {
                $0.bundleIdentifier == "com.google.GeminiMacOS"
                    || $0.executableURL?.path == "/Applications/Gemini.app/Contents/MacOS/Gemini"
            }.map(\.processIdentifier)
        }
        let session = LiveAXSession(deadline: deadline)
        let inventories = pids.map { geminiInventory($0, deadline: deadline, using: getWindowIdFn, session: session) }
        let windows = inventories.flatMap { $0.windows }
        let blocked = inventories.contains { $0.blocked }
        let tree = AXTree(
            text: { session.text($0, $1) },
            children: { session.children($0) },
            size: { session.size($0) },
            selectedRows: { session.attribute($0, kAXSelectedRowsAttribute) as? [AXUIElement] ?? [] },
            isSelected: { (session.attribute($0, kAXSelectedAttribute) as? Bool) == true },
            press: {
                guard !session.breaker.tripped, prepareAX($0, until: deadline) else { return false }
                if options.backgroundOnly, pids.contains(where: { NSRunningApplication(processIdentifier: $0)?.isActive != false }) { return false }
                let err = AXUIElementPerformAction($0, kAXPressAction as CFString)
                session.breaker.record(err)
                return err == .success
            },
            windowId: { resolveWindowId($0, using: getWindowIdFn) },
            windowIdSupported: windowIdSupported,
            isAxBusy: { session.breaker.tripped }
        )
        let scanner = Scanner(tree: tree, options: options, deadline: deadline)
        let readWindows = inventories.allSatisfy { $0.readable }
        if options.selectedConversation {
            emit(scanner.scanSelectedConversation(windows: windows, readWindows: readWindows))
        } else {
            emit(scanner.scan(windows: windows, readWindows: readWindows, blocked: blocked))
        }
    }

    static func runSelfTest() -> (Bool, [String]) {
        var failures: [String] = []
        func check(_ cond: Bool, _ name: String) { if !cond { failures.append(name) } }

        check(Heading("[GD:tag:I1]", tag: "tag", turn: 1) == .currentTurn
              && Heading("[GD:tag:T2:I10]", tag: "tag", turn: 2) == .currentTurn
              && Heading("[GD:tag:T2:I10]", tag: "tag", turn: 1) == .otherTurn
              && Heading("[GD:tag:I0]", tag: "tag", turn: 1) == .otherTurn
              && Heading("[GD:tag:I-1]", tag: "tag", turn: 1) == .otherTurn
              && Heading.isBase("[GD:tag]", tag: "tag", turn: 1)
              && Heading.isBase("[GD:tag:T2]", tag: "tag", turn: 2)
              && !Heading.isBase("[GD:tag:I1]", tag: "tag", turn: 1), "heading-parse")

        final class MockNode {
            let role: String
            let attrs: [String: String]
            let children: [MockNode]
            let selectedRows: [MockNode]
            let selected: Bool
            var pressed = 0
            init(_ role: String, attrs: [String: String] = [:], children: [MockNode] = [],
                 selectedRows: [MockNode] = [], selected: Bool = false) {
                self.role = role; self.attrs = attrs; self.children = children
                self.selectedRows = selectedRows; self.selected = selected
            }
        }
        let settings = MockNode("AXWindow", attrs: [kAXTitleAttribute: "General"], children: [
            MockNode("AXTextField", attrs: [kAXIdentifierAttribute: "settings_search_field"])
        ])
        let chat = MockNode("AXWindow", children: [MockNode("AXOutline")])
        let windows = [settings, chat].filter { window in
            !isSettingsWindow(window) { ($0.attrs[kAXIdentifierAttribute] ?? "", $0.role, $0.children) }
        }
        check(windows.count == 1 && windows[0] === chat, "settings-excluded")
        func makeTree(breaker: AXCircuitBreaker? = nil) -> AXTree<MockNode> {
            AXTree<MockNode>(
                text: { node, key in
                    if key == kAXRoleAttribute { return node.role }
                    return node.attrs[key] ?? ""
                },
                children: { $0.children },
                size: { _ in CGSize(width: 900, height: 700) },
                selectedRows: { $0.selectedRows },
                isSelected: { $0.selected },
                press: { $0.pressed += 1; return true },
                windowId: { _ in 42 },
                windowIdSupported: true,
                isAxBusy: { breaker?.tripped ?? false }
            )
        }
        func rowNode(_ convId: String, title: String, selected: Bool = false) -> MockNode {
            MockNode(kAXRowRole, children: [
                MockNode(kAXCellRole, children: [
                    MockNode(kAXButtonRole, attrs: [
                        kAXIdentifierAttribute: "sidebar.conversation.\(convId)",
                        kAXTitleAttribute: title
                    ], selected: selected)
                ])
            ])
        }

        // 1. 200 historical turns skipped via reverse Stage 1
        var oldTurns: [MockNode] = []
        for i in 1...200 {
            oldTurns.append(MockNode(kAXHeadingRole, attrs: [kAXTitleAttribute: "[GD:old\(i)] old prompt"]))
            oldTurns.append(MockNode(kAXButtonRole, attrs: [kAXTitleAttribute: "Thinking it through", kAXValueAttribute: "Collapsed"]))
            oldTurns.append(MockNode(kAXStaticTextRole, attrs: [kAXValueAttribute: "old text \(i)"]))
        }
        let currentHeading = MockNode(kAXHeadingRole, attrs: [kAXTitleAttribute: "[GD:cur:T2] current prompt"])
        let currentThinking = MockNode(kAXButtonRole, attrs: [kAXTitleAttribute: "Thinking it through", kAXValueAttribute: "Expanded"])
        let currentSteps = MockNode(kAXGroupRole, children: [
            MockNode(kAXGroupRole, children: [
                MockNode(kAXGroupRole, children: [
                    MockNode(kAXStaticTextRole, attrs: [kAXValueAttribute: "Step one"]),
                    MockNode(kAXStaticTextRole, attrs: [kAXValueAttribute: "Step two"])
                ])
            ])
        ])
        let stopBtn = MockNode(kAXButtonRole, attrs: [kAXIdentifierAttribute: "stop_button", kAXTitleAttribute: "Stop response"])
        let win200 = MockNode(kAXWindowRole, attrs: [kAXTitleAttribute: "Gemini"], children: [
            MockNode(kAXScrollAreaRole, children: oldTurns + [currentHeading, currentThinking, currentSteps]),
            stopBtn
        ])
        let opts200 = Options(["--tag", "cur", "--turn", "2"])!
        let snap200 = Scanner(tree: makeTree(), options: opts200, deadline: .now() + .seconds(2)).scan(windows: [win200])
        check(snap200.ok && snap200.matched && snap200.steps == ["Step one", "Step two"] && snap200.hasStop && snap200.visited < 60,
              "skip-200-historical-turns")

        // 2. Collapsed auto-expand ONLY presses current turn, never historical turns
        let oldCollapsed = MockNode(kAXButtonRole, attrs: [kAXTitleAttribute: "Thinking it through", kAXValueAttribute: "Collapsed"])
        let curCollapsed = MockNode(kAXButtonRole, attrs: [kAXTitleAttribute: "Thinking it through", kAXValueAttribute: "Collapsed"])
        let winCollapsed = MockNode(kAXWindowRole, attrs: [kAXTitleAttribute: "Gemini"], children: [
            MockNode(kAXScrollAreaRole, children: [
                MockNode(kAXHeadingRole, attrs: [kAXTitleAttribute: "[GD:cur] turn 1"]),
                oldCollapsed,
                MockNode(kAXHeadingRole, attrs: [kAXTitleAttribute: "[GD:cur:T2] turn 2"]),
                curCollapsed
            ]),
            stopBtn
        ])
        let optsExpand = Options(["--tag", "cur", "--turn", "2", "--auto-expand"])!
        let snapExpand = Scanner(tree: makeTree(), options: optsExpand, deadline: .now() + .seconds(2)).scan(windows: [winCollapsed])
        check(snapExpand.matched && snapExpand.autoExpanded && curCollapsed.pressed == 1 && oldCollapsed.pressed == 0,
              "collapsed-only-current-turn")

        for (complete, blocked) in [(false, false), (true, true)] {
            let guarded = Scanner(tree: makeTree(), options: optsExpand, deadline: .now() + .seconds(2))
                .scan(windows: [winCollapsed], readWindows: complete, blocked: blocked)
            check(!guarded.autoExpanded && curCollapsed.pressed == 1, "b4-press-guard")
        }
        let tip = MockNode(kAXWindowRole, attrs: [kAXSubroleAttribute: "AXToolTip"], children: winCollapsed.children)
        let tipScan = Scanner(tree: makeTree(), options: optsExpand, deadline: .now() + .seconds(2)).scan(windows: [tip])
        check(!tipScan.matched && curCollapsed.pressed == 1, "b4-tooltip")
        check(sameAXWindow(false, 1, 4, 1, 4) && !sameAXWindow(false, 1, 0, 1, 0)
              && !sameAXWindow(false, 2, 4, 1, 4), "b4-window-dedup")
        var empty = GeminiInventory()
        let isolated = AXCircuitBreaker()
        isolated.record(.cannotComplete)
        for error: AXError in [.noValue, .noValue, .attributeUnsupported] {
            empty.recordInventoryRead(error, hasValue: false)
        }
        let absent = Scanner(tree: makeTree(breaker: isolated), options: optsExpand, deadline: .now() + .seconds(2))
            .scan(windows: [], readWindows: empty.readable)
        check(empty.complete && !absent.ok && absent.code != "ax-busy" &&
              isolated.consecutiveCannotComplete == 1, "b4-empty-inventory")
        empty.recordInventoryRead(.cannotComplete, hasValue: false)
        check(!empty.complete && !isolated.tripped, "b4-app-io-isolated")
        check(blockingWindow("AXSheet", "", "") && blockingWindow("", "AXDialog", "") &&
              blockingWindow("", "", "open-panel"), "b4-dialog-block")

        // 3. Circuit breaker: 2 consecutive cannotComplete -> ok=false, code="ax-busy"
        let breaker = AXCircuitBreaker()
        breaker.record(.cannotComplete)
        check(!breaker.tripped, "breaker-one-not-tripped")
        breaker.record(.success)
        breaker.record(.cannotComplete)
        check(!breaker.tripped, "breaker-reset-on-success")
        breaker.record(.cannotComplete)
        check(breaker.tripped, "breaker-two-tripped")
        let snapBusy = Scanner(tree: makeTree(breaker: breaker), options: opts200, deadline: .now() + .seconds(2)).scan(windows: [win200])
        check(!snapBusy.ok && snapBusy.code == "ax-busy", "ax-busy-circuit-breaker")

        // 4. --conv-id early exit when another conversation is selected
        let r1 = rowNode("conv_other", title: "Other")
        let winOtherConv = MockNode(kAXWindowRole, attrs: [kAXTitleAttribute: "Gemini"], children: [
            MockNode(kAXOutlineRole, children: [r1], selectedRows: [r1]),
            MockNode(kAXScrollAreaRole, children: oldTurns + [currentHeading, currentThinking, currentSteps])
        ])
        let optsConv = Options(["--tag", "cur", "--turn", "2", "--conv-id", "conv_target"])!
        let snapConv = Scanner(tree: makeTree(), options: optsConv, deadline: .now() + .seconds(2)).scan(windows: [winOtherConv])
        check(snapConv.ok && !snapConv.matched && snapConv.reason == "not-selected" && snapConv.visited < 30,
              "conv-id-early-exit")

        // 5. Double selection fail-closed (selectedRows.count > 1 and multiple selected buttons)
        let rA = rowNode("c1", title: "A")
        let rB = rowNode("c2", title: "B")
        let winDoubleRow = MockNode(kAXWindowRole, attrs: [kAXTitleAttribute: "Gemini"], children: [
            MockNode(kAXOutlineRole, children: [rA, rB], selectedRows: [rA, rB])
        ])
        let optsSel = Options(["--selected-conversation"])!
        let selDoubleRow = Scanner(tree: makeTree(), options: optsSel, deadline: .now() + .seconds(2)).scanSelectedConversation(windows: [winDoubleRow])
        let winDoubleBtn = MockNode(kAXWindowRole, attrs: [kAXTitleAttribute: "Gemini"], children: [
            MockNode(kAXOutlineRole, children: [rowNode("c1", title: "A", selected: true), rowNode("c2", title: "B", selected: true)])
        ])
        let selDoubleBtn = Scanner(tree: makeTree(), options: optsSel, deadline: .now() + .seconds(2)).scanSelectedConversation(windows: [winDoubleBtn])
        check(!selDoubleRow.found && !selDoubleBtn.found, "double-selection-fail-closed")

        return (failures.isEmpty, failures)
    }
}
#endif
