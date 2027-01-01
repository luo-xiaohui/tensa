// Gemini Desktop native AX driver (prototype).
//
// Usage: gemini-native-driver <command>   (JSON arguments on stdin, JSON result on stdout)
//   self-test                       pure logic checks + a synthetic tree (never touches AX)
//   snapshot {pid, windowId, maxElements}
//   discover                        read-only window enumeration (raw AX facts, no sorting)
//   send     {pid, windowId, mode:"new"|"reply", convId, text, modelLabel, expectedTitle, shortTag, taskRoot, expectAttachments, switchModel?, allowFocus?, skipPrep?, expectFolder?}
//   prepare       {pid, windowId, mode, model?, priorFolder?, connectFolder?, connectFolders?, reselectFolder?, requireFolder?, ...}
//   paste-image   {pid, windowId, mode, baselineAttachments, baselineAttachmentKeys?, expectFolder?, ...}
//   detach-folder {pid, windowId, mode?, convId, folder | folders, ...}
//   stop     {pid, windowId, convId, expectedTitle?, shortTag?, taskRoot?, allowFocus?}
//   inspect  {pid, windowId, convId, expectedTitle?, shortTag?, taskRoot?, allowFocus?, onlyWhenBackground?}
//   usage-limits {allowOpen, fresh}  settings only, never launches Gemini
//   probe                           read-only, no prompt or launch
//   request-access                  explicit user action: prompt Accessibility only when untrusted
//   session-state                   read-only atomic lock/display-sleep/console snapshot
//   keep-display-awake [maxMs]      hold PreventUserIdleDisplaySleep until stdin EOF or cap
//   observe  {pid, parentPid, windowId, intervalMs, durationMs, maxElements, debounceMs, maxWaitMs}
//            One JSON line on stdin, then keep stdin open for the lifetime of the NDJSON stream.
//
// Safety contract (enforced by the native macOS Accessibility driver):
//   * Only write into a verified empty composer. After any attempted mutation, never allow
//     fallback, even when AX reports a timeout. Never clear a possibly user-edited draft.
//   * Once AXPress on Send is attempted, any non-confirmed outcome is sendState "unknown"; the
//     helper never presses Send twice and never re-types the prompt.
//   * Approval controls are only reported, never pressed.
//
// The tree is rendered in the "- [i] AXRole (label) [id=... selected disabled]" line format expected by
// Node's ax-parsers.mjs (parseSidebar / parseConversationState / countAttachmentMarkers).

import ApplicationServices
import Cocoa
import Darwin
import IOKit.pwr_mgt

// MARK: - Pure model

struct NodeInfo {
    var role = ""
    var label = ""
    var ident = ""
    var value = ""
    var help = ""
    var enabled = true
    var enabledExplicit = true
    var selected = false
    var inSidebar = false
    var title = ""
    var desc = ""
    var actions: [String] = []
    var inHistory = false
    var inMenu = false
    var nestedMenu = false
    var parent = -1
}

func oneLine(_ s: String, limit: Int = 300) -> String {
    let flat = s.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
        .trimmingCharacters(in: .whitespaces)
    return flat.count > limit ? String(flat.prefix(limit)) + "…" : flat
}

func renderLine(_ index: Int, _ n: NodeInfo) -> String {
    var line = "- [\(index)] \(n.role)"
    if !n.label.isEmpty { line += " (\(oneLine(n.label)))" }
    var attrs: [String] = []
    if !n.ident.isEmpty { attrs.append("id=\(n.ident)") }
    if n.selected { attrs.append("selected") }
    if !n.enabled { attrs.append("disabled") }
    // Emit help="..." so Node's ax-parsers.mjs folderControls() sees folder chips.
    if !n.help.isEmpty && n.role == "AXButton" && !n.ident.hasPrefix("sidebar.") {
        attrs.append("help=\"" + oneLine(n.help, limit: 120).replacingOccurrences(of: "\"", with: "'") + "\"")
    }
    if !attrs.isEmpty { line += " [" + attrs.joined(separator: " ") + "]" }
    return line
}

func norm(_ s: String) -> String {
    s.trimmingCharacters(in: CharacterSet(charactersIn: " …."))
        .lowercased()
}

let sendLabels: Set<String> = ["send", "send message", "发送", "发送消息"]
let stopLabelSet: Set<String> = ["stop", "stop response", "stop generating", "停止", "停止回应", "停止回复", "停止回答", "停止生成", "停止响应"]
let newChatLabels: Set<String> = ["new chat", "new task", "发起新对话", "新建对话", "新对话", "新任务"]
let taskPlaceholders = ["assign a task", "describe a task", "分配任务", "描述任务", "输入任务", "描述一项任务"]
let replyPlaceholders = ["what's next?", "what’s next?", "ask gemini", "reply", "接下来做什么", "接下来要做什么",
                         "问问 gemini", "询问 gemini", "向 gemini 提问", "回复", "输入回复", "输入消息", "发送消息"]

func isSendButton(_ n: NodeInfo) -> Bool {
    n.role == "AXButton" && !n.ident.hasPrefix("sidebar.") && (n.ident == "send_button" || sendLabels.contains(norm(n.label)))
}
func isStopButton(_ n: NodeInfo) -> Bool {
    n.role == "AXButton" && !n.ident.hasPrefix("sidebar.") && (n.ident == "stop_button" || stopLabelSet.contains(norm(n.label)))
}
func isNewChatButton(_ n: NodeInfo) -> Bool {
    guard n.role == "AXButton", !n.ident.hasPrefix("sidebar.conversation.") else { return false }
    return n.ident == "new_chat_button" || n.ident == "sidebar.new_chat"
        || (!n.ident.hasPrefix("sidebar.") && newChatLabels.contains(norm(n.label)))
}
func isComposer(_ n: NodeInfo, mode: String) -> Bool {
    guard n.role == "AXTextArea" else { return false }
    let l = norm(n.label)
    let list = mode == "new" ? taskPlaceholders : taskPlaceholders + replyPlaceholders
    return list.contains { l.hasPrefix(norm($0)) }
}
// Gemini 1.159+ can keep the "Ask Gemini" placeholder even when Task mode (chat-input-mode-assign) is selected.
func isComposer(_ n: NodeInfo, mode: String, in nodes: [NodeInfo]) -> Bool {
    guard n.role == "AXTextArea", !n.inHistory, !n.inSidebar else { return false }
    if mode != "new" { return isComposer(n, mode: mode) }
    if isChatModeSelected(nodes) { return false }
    if isComposer(n, mode: "new") { return true }
    return isComposer(n, mode: "reply") && isTaskModeSelected(nodes)
}
// Compile once even in -Onone builds. Dynamic marker values are compared literally.
let folderPattern = try! NSRegularExpression(pattern: #"Remove this selection|移除此选择|移除此选项|移除所选"#)
let attachmentIDPattern = try! NSRegularExpression(pattern: #"attach(ment)?[_-]?(chip|item|preview|thumbnail|remove)|thumbnail|file[_-]?chip|image[_-]?preview|media[_-]?preview"#)
let attachmentLabelPattern = try! NSRegularExpression(pattern: #"\.(png|jpe?g|webp|gif|pdf|heic|heif|tiff?|bmp|avif)\b|preview attachment|预览附件|pasted image|粘贴的图|粘贴图像|^(remove|delete|删除|移除)\s*(file|image|photo|attachment|文件|图片|图像|照片|附件)"#)
let uploadPattern = try! NSRegularExpression(pattern: #"(?i)\b(uploading|processing (image|file))\b|正在上传|上传中|正在处理(图片|文件)"#)
let attachmentErrorPattern = try! NSRegularExpression(pattern: #"(?i)(upload|paste|attachment) failed|(failed to|couldn[’']t|could not|unable to|cannot) (upload|attach|paste)|file (type )?(is )?not supported|unsupported file|(file|image) (is )?too large|(上传|粘贴|附加)失败|无法(附加|上传|粘贴)|不支持(此|该|这种)?(文件|图片|图像|格式)|(文件|图片)过大"#)
let conversationPattern = try! NSRegularExpression(pattern: #"\Asidebar\.conversation\.[A-Za-z0-9_-]+\z"#)
let turnPattern = try! NSRegularExpression(pattern: #"/turn-[0-9]+-[a-fA-F0-9]+/TASK\.md(?![\p{L}\p{N}_./-])"#)
let tagPattern = try! NSRegularExpression(pattern: #"\[GD:([A-Za-z0-9_:-]+)\]"#)

extension NSRegularExpression {
    func matchesAny(_ text: String) -> Bool {
        firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }
}

let conversationPrefix = "sidebar.conversation."
func conversationID(_ ident: String) -> String? {
    guard ident.hasPrefix(conversationPrefix), conversationPattern.matchesAny(ident) else { return nil }
    return String(ident.dropFirst(conversationPrefix.count))
}
func isConversationButton(_ n: NodeInfo) -> Bool {
    n.role == "AXButton" && n.ident.hasPrefix(conversationPrefix)
}

enum SelectionSource: String { case outline, button, both }
enum SelectionState: Equatable {
    case selected(id: String, source: SelectionSource)
    case none
    case conflict(reason: String)
    case unknown(reason: String)

    var id: String? {
        if case .selected(let id, _) = self { return id }
        return nil
    }
    var name: String {
        switch self {
        case .selected: return "selected"
        case .none: return "none"
        case .conflict: return "conflict"
        case .unknown: return "unknown"
        }
    }
    var reliable: Bool { self == .none || id != nil }
}

struct OutlineSelection {
    var rows = 0
    var ids = Set<String>()
    var incomplete = false
}

func resolveSelection(_ nodes: [NodeInfo], outline: OutlineSelection = OutlineSelection(),
                      complete: Bool = true) -> SelectionState {
    guard complete else { return .unknown(reason: "tree-incomplete") }
    if outline.rows > 1 || outline.ids.count > 1 { return .conflict(reason: "multiple-outline-selections") }
    let buttons = nodes.filter { isConversationButton($0) && $0.selected }
    if buttons.count > 1 { return .conflict(reason: "multiple-selected-buttons") }
    let button = buttons.first.flatMap { conversationID($0.ident) }
    if !buttons.isEmpty && button == nil { return .unknown(reason: "invalid-conversation-id") }
    if outline.rows > 0 {
        guard !outline.incomplete, let id = outline.ids.first else { return .unknown(reason: "unresolved-outline-row") }
        if let button, button != id { return .conflict(reason: "outline-button-disagreement") }
        return .selected(id: id, source: button == nil ? .outline : .both)
    }
    if let button { return .selected(id: button, source: .button) }
    return .none
}

func projectSelection(_ state: SelectionState, onto nodes: inout [NodeInfo]) {
    let target = state.id.map { conversationPrefix + $0 }
    let rows = nodes.indices.filter { isConversationButton(nodes[$0]) }
    let matches = rows.filter { nodes[$0].ident == target }
    for i in rows { nodes[i].selected = matches.count == 1 && matches.first == i }
}

/// Composer value as typed by the user. A value equal to the placeholder counts as empty.
func draftText(_ n: NodeInfo) -> String {
    if isStrayBlank(n.value) { return "" }
    let v = n.value.trimmingCharacters(in: .whitespacesAndNewlines)
    return norm(v) == norm(n.label) ? "" : v
}
/// Only blanks, such as a space that landed in Gemini while the user was typing in another app.
func isStrayBlank(_ value: String?) -> Bool {
    guard let value, !value.isEmpty else { return false }
    return value.unicodeScalars.allSatisfy { $0.properties.isWhitespace || $0.value == 0x200B }
}
func mayClearBlank(_ tree: LiveTree) -> Bool {
    guard !hasCustomizeMarker(tree.nodes), resolveComposer(tree, mode: "reply") == nil, tree.menus.isEmpty,
          !awaitsApproval(tree.nodes), attachmentChipIndices(in: tree.nodes).isEmpty else { return false }
    let status = attachmentStatus(in: tree.nodes)
    return !status.busy && status.error == nil
}

func folderBaseName(_ s: String) -> String {
    let path = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return path.split(separator: "/").last.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) } ?? ""
}
/// How Gemini may show a folder. macOS translates the names of the standard folders in the home directory.
func folderNames(_ path: String, home: String = NSHomeDirectory()) -> Set<String> {
    let name = folderBaseName(path)
    var names: Set<String> = [name]
    guard !name.isEmpty, path == home + "/" + name else { return names }
    names.insert(FileManager.default.displayName(atPath: path))
    names.formUnion(["Desktop": ["桌面"], "Documents": ["文稿", "文档"], "Downloads": ["下载"], "Pictures": ["图片"],
                     "Movies": ["影片"], "Music": ["音乐"], "Public": ["公共"]][name] ?? [])
    return names
}
/// The panel shows only the last part of a path. That name is proof for the folders the system itself put in the
/// sidebar, the home folder and those right below it, and for no other.
func isSidebarFolder(_ path: String, home: String = NSHomeDirectory()) -> Bool {
    path == home || ["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music"].contains { path == home + "/" + $0 }
}

func normalizedFolderPath(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty { return "" }
    if s == "~" {
        s = NSHomeDirectory()
    } else if s.hasPrefix("~/") {
        s = NSHomeDirectory() + String(s.dropFirst())
    }
    while s.count > 1 && s.hasSuffix("/") { s.removeLast() }
    if s.hasPrefix("/") {
        let resolved = URL(fileURLWithPath: s).resolvingSymlinksInPath().path
        if !resolved.isEmpty { return resolved }
    }
    return s
}

struct FolderState {
    var count = 0
    var hasDisabledRemove = false
    var removeIndex: Int?
    var pickerIndex: Int?
    var chipIndex: Int?
    var chipLabel = ""
    var state: String {
        if hasDisabledRemove { return "disabled-remove" }
        if count == 0 { return "absent" }
        return count == 1 && !folderBaseName(chipLabel).isEmpty && pickerIndex == nil ? "connected" : "ambiguous"
    }
    func matchingLeftover(_ paths: [String]) -> String? {
        paths.first { refusal(expecting: $0) == nil }
    }
    func refusal(expecting folder: String) -> String? {
        if hasDisabledRemove { return "folder-remove-disabled" }
        if folder.isEmpty { return count == 0 ? nil : "folder-present" }
        guard state == "connected" else { return "folder-mismatch" }
        if chipLabel.hasPrefix("/") || chipLabel.hasPrefix("~/") {
            return normalizedFolderPath(chipLabel) == normalizedFolderPath(folder) ? nil : "folder-mismatch"
        }
        return folderNames(folder).contains(folderBaseName(chipLabel)) ? nil : "folder-mismatch"
    }
}

func isFolderChip(_ n: NodeInfo) -> Bool {
    guard n.role == "AXButton", !n.inSidebar, !n.ident.hasPrefix("sidebar.") else { return false }
    return ["remove", "移除", "删除"].contains(norm(n.label))
        && (folderPattern.matchesAny(n.help) || folderPattern.matchesAny(n.desc))
}

let pickerLabels: Set<String> = ["folders", "文件夹", "已连接的文件夹"]
func folderState(in nodes: [NodeInfo]) -> FolderState {
    var result = FolderState()
    for (i, n) in nodes.enumerated() where n.role == "AXButton" && !n.inSidebar && !n.ident.hasPrefix("sidebar.") && !n.inMenu {
        if isFolderChip(n) {
            if !n.enabled { result.hasDisabledRemove = true; continue }
            result.count += 1
            result.removeIndex = i
            result.chipIndex = nil
            result.chipLabel = ""
        } else if n.enabled {
            if result.count == 1 && result.chipIndex == nil && !n.label.isEmpty {
                result.chipIndex = i
                result.chipLabel = n.label
            }
            if result.pickerIndex == nil && [n.label, n.desc, n.help].contains(where: { pickerLabels.contains(norm($0)) }) {
                result.pickerIndex = i
            }
        }
    }
    return result
}

func isAttachmentChip(_ n: NodeInfo) -> Bool {
    guard !n.inHistory, !n.inSidebar, !n.inMenu, !n.ident.hasPrefix("sidebar.") else { return false }
    if attachmentIDPattern.matchesAny(n.ident.lowercased()) { return true }
    return n.role == "AXButton" && [n.label, n.desc, n.help].contains {
        !$0.isEmpty && attachmentLabelPattern.matchesAny($0.lowercased())
    }
}
/// The button that takes an attachment off again. Gemini shows it only while the pointer rests on the picture.
func isAttachmentRemoval(_ n: NodeInfo) -> Bool {
    n.role == "AXButton" && [n.label, n.desc].contains { text in
        ["remove", "移除", "删除"].contains { norm(text).hasPrefix($0) }
    }
}
func attachmentChipIndices(in nodes: [NodeInfo], folder: FolderState? = nil) -> [Int] {
    let chip = (folder ?? folderState(in: nodes)).chipIndex
    let found = nodes.indices.filter { $0 != chip && isAttachmentChip(nodes[$0]) }
    // One picture, one entry: its removal button names the same file and must not look like another picture.
    var shown: [String: Int] = [:]
    for i in found where !isAttachmentRemoval(nodes[i]) { shown[attachmentIdentityKey(nodes[i]), default: 0] += 1 }
    return found.filter { i in
        guard isAttachmentRemoval(nodes[i]) else { return true }
        let key = attachmentIdentityKey(nodes[i])
        guard let left = shown[key], left > 0 else { return true }
        shown[key] = left - 1
        return false
    }
}
func attachmentIdentityKey(_ n: NodeInfo) -> String {
    let help = n.help.trimmingCharacters(in: .whitespacesAndNewlines)
    if !help.isEmpty { return help }
    for raw in [n.title, n.desc, n.label, n.ident] {
        let key = normalizedLabel(raw)
        if !key.isEmpty { return key }
    }
    return ""
}
func attachmentIdentityKeys(in nodes: [NodeInfo], folder: FolderState? = nil) -> [String] {
    attachmentChipIndices(in: nodes, folder: folder).map { attachmentIdentityKey(nodes[$0]) }
}
func containsAllAttachmentKeys(baseline: [String], current: [String]) -> Bool {
    guard baseline.count <= current.count else { return false }
    var counts: [String: Int] = [:]
    for key in current { counts[key, default: 0] += 1 }
    for key in baseline {
        guard let count = counts[key], count > 0 else { return false }
        counts[key] = count - 1
    }
    return true
}
func sameAttachmentKeys(_ expected: [String], _ current: [String]) -> Bool {
    expected.count == current.count && containsAllAttachmentKeys(baseline: expected, current: current)
}

// Never scan typed text or conversation headings. A status may precede the textarea
// in its own control group, or follow the composer in the flattened AX traversal.
func attachmentStatus(in nodes: [NodeInfo]) -> (busy: Bool, error: String?) {
    let composer = nodes.firstIndex { isComposer($0, mode: "reply") && !$0.inSidebar }
    let parent = composer.map { nodes[$0].parent } ?? -1
    let pending = Set(attachmentIdentityKeys(in: nodes).filter { !$0.isEmpty })
    var busy = false
    var error: String?
    var inInput = false
    for (i, n) in nodes.enumerated() {
        if n.role == "AXHeading" { inInput = false }
        guard !n.inSidebar, !n.inHistory, !n.inMenu, !n.ident.hasPrefix("sidebar.") else { continue }
        if i == composer { inInput = true }
        let indicator = n.role == "AXProgressIndicator" || n.role == "AXBusyIndicator"
        // The spinner precedes the chip and the composer, so position alone misses it.
        if indicator && pending.contains(n.help.trimmingCharacters(in: .whitespacesAndNewlines)) { busy = true }
        guard i == composer || indicator || ["AXStaticText", "AXButton", "AXGroup", "AXImage", "AXAlert"].contains(n.role) else { continue }
        let id = n.ident.lowercased()
        let marked = id.contains("upload") || id.contains("attachment") || id.contains("composer") || id.contains("chat-input")
        if !inInput && (marked || (n.role == "AXButton" && isAttachmentChip(n))) { inInput = true }
        guard inInput || (parent >= 0 && parent == n.parent) || n.role == "AXAlert" else { continue }
        if indicator { busy = true }
        let texts = i == composer ? [n.help] : [n.label, n.desc, n.help, n.value]
        for text in texts where !text.isEmpty {
            if error == nil, let match = attachmentErrorPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
               let range = Range(match.range, in: text) { error = String(text[range]) }
            if uploadPattern.matchesAny(text) { busy = true }
        }
    }
    return (busy, error)
}
func detectUploadBusy(in nodes: [NodeInfo]) -> Bool { attachmentStatus(in: nodes).busy }
func detectAttachmentError(in nodes: [NodeInfo]) -> String? { attachmentStatus(in: nodes).error }
func mediaGuard(_ nodes: [NodeInfo], expectAttachments: Int, expectFolder: String, countError: String) -> String? {
    let folder = folderState(in: nodes)
    if let code = folder.refusal(expecting: expectFolder) { return code }
    let status = attachmentStatus(in: nodes)
    if status.error != nil { return "attachment-error" }
    if status.busy { return "attachment-uploading" }
    return attachmentChipIndices(in: nodes, folder: folder).count == expectAttachments ? nil : countError
}

// A match indexes the exact LiveTree whose AX handles are used for the action.
enum MenuMatch: Equatable { case found(Int), disabled(Int), ambiguous, notFound }
typealias FolderMenuMatch = MenuMatch
typealias ContextPasteMatch = MenuMatch
func menuMatch(_ nodes: [NodeInfo], requireExplicitEnabled: Bool = false, matches: (NodeInfo) -> Bool) -> MenuMatch {
    let indices = nodes.indices.filter {
        let n = nodes[$0]
        return n.role == "AXMenuItem" && (n.parent < 0 || n.inMenu) && matches(n)
    }
    guard let i = indices.first else { return .notFound }
    guard indices.count == 1 else { return .ambiguous }
    let n = nodes[i]
    let ok = n.enabled && (!requireExplicitEnabled || n.enabledExplicit) && n.actions.contains("AXPress")
    return ok ? .found(i) : .disabled(i)
}
func findFolderMenuItem(in menuNodes: [NodeInfo], folderName: String) -> FolderMenuMatch {
    let name = folderBaseName(folderName)
    let wantPath = normalizedFolderPath(folderName)
    let requireFullPath = wantPath.hasPrefix("/")
    return menuMatch(menuNodes, requireExplicitEnabled: false) { n in
        let title = n.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, n.ident != "performAction",
              !["add new folder", "添加新文件夹"].contains(norm(title.isEmpty ? n.label : title)) else { return false }
        if requireFullPath {
            let itemPath = normalizedFolderPath(n.value)
            return itemPath.hasPrefix("/") && itemPath == wantPath && (title.isEmpty || folderNames(wantPath).contains(title))
        }
        return title == name || folderBaseName(n.value) == name
    }
}
/// The first of `candidates` the menu offers. Order is the caller's preference.
/// A folder that cannot be selected gives way to a later one that can.
func pickFolder(in menuNodes: [NodeInfo], candidates: [String]) -> (match: FolderMenuMatch, path: String) {
    var unavailable: (FolderMenuMatch, String) = (.notFound, "")
    for path in candidates {
        let match = findFolderMenuItem(in: menuNodes, folderName: path)
        if case .disabled = match {
            if unavailable.0 == .notFound { unavailable = (match, path) }
        } else if match != .notFound { return (match, path) }
    }
    return unavailable
}
func folderFallbackCode(_ match: FolderMenuMatch) -> String {
    if case .disabled = match { return "folder-unavailable" }
    return "folder-not-authorized"
}

func folderMenuRowCount(_ menuNodes: [NodeInfo]) -> Int {
    menuNodes.filter { $0.role == "AXMenuItem" && normalizedFolderPath($0.value).hasPrefix("/") }.count
}
func isPasteTitle(_ n: NodeInfo) -> Bool {
    n.role == "AXMenuItem" && ["paste", "粘贴"].contains(n.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
}
func findContextPasteItem(in menuNodes: [NodeInfo]) -> ContextPasteMatch {
    menuMatch(menuNodes, requireExplicitEnabled: true, matches: isPasteTitle)
}

func clampedMaxElements(_ value: Int) -> Int { min(4000, max(1, value)) }

func treeComplete(timedOut: Bool, truncated: Bool, ioError: Bool = false) -> Bool {
    !timedOut && !truncated && !ioError
}

// New-task (Gemini "Task" mode) identity (matched by Node's ax-parsers.mjs): window title "New chat",
// then the Task mode button (id=chat-input-mode-assign) turns the "Ask Gemini" chat composer into
// "Assign a task". We never type into a plain chat composer in "new" mode.
let newChatTitles: Set<String> = ["new chat", "新建对话", "新对话"]
func windowTitle(_ nodes: [NodeInfo]) -> String {
    guard let w = nodes.first(where: { $0.role == "AXWindow" }) else { return "" }
    if let r = w.label.range(of: " — ") { return String(w.label[r.upperBound...]).trimmingCharacters(in: .whitespaces) }
    return w.label.trimmingCharacters(in: .whitespaces)
}
func isNewChatWindow(_ nodes: [NodeInfo]) -> Bool {
    // Customize may retain the title of the chat it overlays.
    newChatTitles.contains(norm(windowTitle(nodes))) && !hasCustomizeMarker(nodes)
}
func isTaskModeControl(_ n: NodeInfo) -> Bool {
    n.role == "AXButton" && !n.inSidebar && !n.inMenu
        && n.ident == "chat-input-mode-assign" && ["task", "任务", "任務"].contains(norm(n.label))
}
func isTaskModeButton(_ n: NodeInfo) -> Bool {
    isTaskModeControl(n) && n.enabled
}
func isChatModeSelected(_ nodes: [NodeInfo]) -> Bool {
    nodes.contains {
        $0.role == "AXButton" && !$0.inSidebar && !$0.inMenu
            && $0.ident == "chat-input-mode-ask" && $0.selected
    }
}
func isTaskModeSelected(_ nodes: [NodeInfo]) -> Bool {
    let assign = nodes.filter(isTaskModeControl)
    guard assign.count == 1, assign[0].selected else { return false }
    return !isChatModeSelected(nodes)
}
/// "Neon High, Choose model" -> "Neon High"
func modelName(_ label: String) -> String {
    String(label.split(whereSeparator: { $0 == "," || $0 == "，" }).first ?? "").trimmingCharacters(in: .whitespaces)
}
func normalizedLabel(_ label: String) -> String {
    label.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ").lowercased()
}
func isModelSelectorButton(_ n: NodeInfo) -> Bool {
    guard ["AXButton", "AXPopUpButton", "AXMenuButton"].contains(n.role),
          !n.ident.hasPrefix("sidebar."), !n.inSidebar else { return false }
    if n.ident == "tab_stop_model_selector" { return true }
    let label = normalizedLabel(n.label)
    return [", choose model", "，选择模型", "，切换模型"].contains { label.hasSuffix($0) }
}
func modelSelectors(_ nodes: [NodeInfo]) -> [Int] {
    let matches = nodes.indices.filter { isModelSelectorButton(nodes[$0]) }
    let preferred = matches.filter { nodes[$0].ident == "tab_stop_model_selector" }
    return preferred.isEmpty ? matches : preferred
}
func currentModel(_ nodes: [NodeInfo]) -> String? {
    let indices = modelSelectors(nodes)
    guard indices.count == 1 else { return nil }
    return modelName(nodes[indices[0]].label)
}
func modelMatches(_ current: String?, _ want: String) -> Bool {
    want.isEmpty || current.map { normalizedLabel($0) == normalizedLabel(want) } == true
}

enum ModelOption: Equatable {
    case found(index: Int, selected: Bool)
    case quotaLimited(detail: String)
    case failure(String)
}
private func modelTierHints(for desired: String) -> [String] {
    if desired.contains("neon") || desired.contains("pro") {
        return ["deeper analysis", "深入分析", "深度分析"]
    }
    if desired.contains("helium") || desired.contains("flash") || desired.contains("fast") {
        return ["everyday help", "日常帮助", "日常助手"]
    }
    if desired.contains("carbon") || desired.contains("code") {
        return ["code & complex work", "代码与复杂工作"]
    }
    return []
}
private func isQuotaLimitMenuLabel(_ label: String) -> Bool {
    label.contains("limit resets") || label.contains("usage limit") || label.contains("quota")
        || label.contains("额度重置") || label.contains("用量上限") || label.contains("限制将于")
        || label.contains("使用上限") || label.contains("额度已用完") || label.contains("配额")
}
func findModelMenuOption(_ nodes: [NodeInfo], want: String) -> ModelOption {
    let desired = normalizedLabel(want)
    let matches = nodes.indices.filter { i in
        let n = nodes[i]
        guard !desired.isEmpty, ["AXButton", "AXMenuItem", "AXRadioButton"].contains(n.role) else { return false }
        let label = normalizedLabel(n.label)
        if label == desired { return true }
        guard let comma = label.lastIndex(where: { $0 == "," || $0 == "，" }) else { return false }
        return normalizedLabel(String(label[label.index(after: comma)...])) == desired
    }
    guard let i = matches.first else {
        let hints = modelTierHints(for: desired)
        let quotaCandidates = nodes.filter { n in
            ["AXButton", "AXMenuItem", "AXRadioButton"].contains(n.role)
                && !n.enabled
                && isQuotaLimitMenuLabel(normalizedLabel(n.label))
        }
        if let tierHit = quotaCandidates.first(where: { n in
            let l = normalizedLabel(n.label)
            return hints.contains(where: { l.contains($0) })
        }) {
            return .quotaLimited(detail: tierHit.label)
        }
        if quotaCandidates.count == 1, let single = quotaCandidates.first {
            return .quotaLimited(detail: single.label)
        }
        return .failure("model-not-found")
    }
    guard matches.count == 1 else { return .failure("model-option-ambiguous") }
    guard nodes[i].enabled else {
        if isQuotaLimitMenuLabel(normalizedLabel(nodes[i].label)) {
            return .quotaLimited(detail: nodes[i].label)
        }
        return .failure("model-option-disabled")
    }
    return .found(index: i, selected: nodes[i].selected)
}

/// Is it safe to press the Task mode button? nil = yes. Protection reasons are not fallback-safe.
func taskSwitchGate(_ nodes: [NodeInfo], complete: Bool, selection: SelectionState) -> String? {
    guard complete else { return "tree-incomplete" }
    guard isNewChatWindow(nodes) else { return "title-changed" }
    guard selection == .none else { return "conversation-changed" }
    guard !nodes.contains(where: isStopButton) else { return "conversation-busy" }
    let inputs = nodes.filter { isComposer($0, mode: "reply") }
    guard inputs.count == 1 else { return "composer-unverified" }
    guard inputs[0].value.isEmpty else { return "draft-present" }
    if let g = composerGuard(nodes, expectAttachments: 0) { return g }
    return nodes.contains(where: isTaskModeButton) ? nil : "task-mode-missing"
}
/// New-task identity checked before writing and again right before pressing Send.
func newTaskGate(_ nodes: [NodeInfo], wantModel: String, selection: SelectionState) -> String? {
    guard isNewChatWindow(nodes) else { return "title-changed" }
    guard selection == .none else { return "conversation-changed" }
    guard nodes.contains(where: { isComposer($0, mode: "new", in: nodes) }) else { return "task-mode-lost" }
    return modelMatches(currentModel(nodes), wantModel) ? nil : "model-mismatch"
}
/// Reopening either menu requires positive proof that we never pressed its item.
func mayReopenMenu(attempt: Int, picked: Bool, code: String, retryCodes: Set<String>) -> Bool {
    attempt < 3 && !picked && retryCodes.contains(code)
}
let pasteMenuRetryCodes: Set<String> = ["menu-unexpected", "paste-menu-missing", "paste-item-missing", "paste-context-drifted"]
let folderMenuRetryCodes: Set<String> = ["menu-unexpected", "folder-menu-ambiguous", "folder-menu-missing", "composer-unverified"]
let protectionCodes: Set<String> = ["composer-ambiguous", "composer-draft-or-unknown", "composer-unverified", "draft-present", "attachment-present", "folder-present",
                                    "folder-mismatch", "folder-remove-disabled", "attachment-uploading", "attachment-error"]

enum NewChatRetryDecision: Equatable {
    case retry
    case refuse(String)
    case stop
}

/// Decides whether a failed or unswitched New chat click may be retried once (max 2 presses total).
/// Never retries when already on New chat, tree is incomplete, selection drifted, folder appeared/changed,
/// or any user draft/attachment exists.
func evaluateNewChatRetry(
    presses: Int,
    tree: LiveTree,
    initialSelection: SelectionState,
    initialFolder: FolderState,
    canNav: Bool
) -> NewChatRetryDecision {
    guard presses < 2 else { return .stop }
    guard tree.complete else { return .stop }
    guard !isNewChatWindow(tree.nodes) else { return .stop }
    if let code = leaveGuard(tree.nodes) { return .refuse(code) }
    let folderNow = tree.folder
    if folderNow.state != initialFolder.state || folderNow.count != initialFolder.count
        || folderNow.chipLabel != initialFolder.chipLabel || folderNow.hasDisabledRemove != initialFolder.hasDisabledRemove {
        return .refuse("folder-present")
    }
    if hasCustomizeMarker(tree.nodes) {
        guard isSafeCustomizePage(tree) else { return .stop }
    } else if let code = resolveComposer(tree, mode: "reply") {
        return protectionCodes.contains(code) ? .refuse(code) : .stop
    }
    guard tree.selection.reliable && tree.selection == initialSelection else { return .stop }
    return canNav ? .retry : .stop
}

enum NewChatPressOutcome: Equatable {
    case opened
    case refuse(String)
    case pressFailed
    case didNotAppear
}

/// Production New chat press + safe retry state machine (max 2 presses total).
/// Injected closures let both live AX execution and `--self-test` exercise the exact same logic.
func executeNewChatPressFlow(
    initialSelection: SelectionState,
    initialFolder: FolderState,
    forceNewChat: Bool = false,
    pressFirst: () -> Bool,
    pollAfterPress: (TimeInterval) -> Bool,
    refreshTree: () -> LiveTree,
    canNavigateCurrent: (LiveTree) -> Bool,
    pressSecond: (LiveTree) -> Bool?
) -> NewChatPressOutcome {
    let isReady: (LiveTree) -> Bool = { tree in
        tree.complete && tree.selection == .none && isNewChatWindow(tree.nodes)
    }
    var presses = 1
    let firstPressed = pressFirst()
    // When force-resetting a zombie New chat window (initialSelection == .none), the pre-press page
    // already satisfies `isReady`, so an AXPress failure must fail closed immediately instead of polling.
    if forceNewChat && initialSelection == .none {
        guard firstPressed else { return .pressFailed }
        if pollAfterPress(5.5) { return .opened }
        let afterForced = refreshTree()
        return isReady(afterForced) ? .opened : .didNotAppear
    }
    // Even when AXPress reports failure, SwiftUI may still switch shortly after; observe first
    // so we never open a duplicate chat.
    if pollAfterPress(firstPressed ? 5.5 : 2.0) { return .opened }
    // Re-read fresh state right before deciding whether to retry so we never act on a stale pre-sleep snapshot.
    let fresh = refreshTree()
    if isReady(fresh) { return .opened }
    let canNav = fresh.complete && !isNewChatWindow(fresh.nodes) && leaveGuard(fresh.nodes) == nil
        && (hasCustomizeMarker(fresh.nodes) ? isSafeCustomizePage(fresh) : resolveComposer(fresh, mode: "reply") == nil)
        && canNavigateCurrent(fresh)
    switch evaluateNewChatRetry(
        presses: presses,
        tree: fresh,
        initialSelection: initialSelection,
        initialFolder: initialFolder,
        canNav: canNav
    ) {
    case .retry:
        guard let secondPressed = pressSecond(fresh) else {
            return firstPressed ? .didNotAppear : .pressFailed
        }
        presses += 1
        let secondWait: TimeInterval = (firstPressed || secondPressed) ? 4.5 : 1.5
        if pollAfterPress(secondWait) { return .opened }
        let afterSecond = refreshTree()
        if isReady(afterSecond) { return .opened }
        return (firstPressed || secondPressed) ? .didNotAppear : .pressFailed
    case .refuse(let code):
        return .refuse(code)
    case .stop:
        return firstPressed ? .didNotAppear : .pressFailed
    }
}

/// Picks a sidebar conversation row to detour through when breaking a zombie New chat page.
/// Prefers an enabled inactive conversation DIFFERENT from `preferredConvId` so SwiftUI truly
/// tears down the rolled-back conversation's view-model; falls back to `preferredConvId` only if
/// no other inactive sidebar row exists.
func pickDetourRowIndex(_ nodes: [NodeInfo], preferredConvId: String) -> Int? {
    let preferredIdent = preferredConvId.isEmpty ? "" : (conversationPrefix + preferredConvId)
    if let other = nodes.indices.first(where: {
        isConversationButton(nodes[$0]) && nodes[$0].enabled
            && !sidebarRowHasActiveStatus(nodes[$0].label)
            && (preferredIdent.isEmpty || nodes[$0].ident != preferredIdent)
    }) {
        return other
    }
    guard !preferredIdent.isEmpty else { return nil }
    let exact = nodes.indices.filter {
        isConversationButton(nodes[$0]) && nodes[$0].ident == preferredIdent && nodes[$0].enabled
    }
    return exact.count == 1 ? exact[0] : nil
}

/// Atomic observation state for post-paste confirmation so failure receipts never mix snapshots.
struct PasteObservationState: Equatable {
    var readComplete: Bool? = nil
    var attachmentCount: Int? = nil
    var stillUploading: Bool? = nil

    mutating func recordIncomplete() {
        readComplete = false
        attachmentCount = nil
        stillUploading = nil
    }

    mutating func recordDrifted() {
        readComplete = true
        attachmentCount = nil
        stillUploading = nil
    }

    mutating func recordVerified(attachmentCount: Int, uploading: Bool) {
        readComplete = true
        self.attachmentCount = attachmentCount
        self.stillUploading = uploading
    }

    mutating func finalizeNoSample() {
        if readComplete == nil { recordIncomplete() }
    }
}

/// Pure evaluation of macOS interactive session state (screen lock, console ownership, active displays).
/// Empty active display list is conservatively treated as displayAsleep = true.
struct SessionStateEvaluation: Equatable {
    let locked: Bool
    let displayAsleep: Bool
    let onConsole: Bool
    let ready: Bool
}

func evaluateSessionState(screenLocked: Bool, onConsole: Bool, displaySleepStates: [Bool]) -> SessionStateEvaluation {
    let displayAsleep = displaySleepStates.isEmpty ? true : displaySleepStates.allSatisfy { $0 }
    let ready = !screenLocked && onConsole && !displayAsleep
    return SessionStateEvaluation(locked: screenLocked, displayAsleep: displayAsleep, onConsole: onConsole, ready: ready)
}

/// Pure timeout policy for Wave A5: compress folder menu budgets while keeping paste menu untouched.
func menuOpenTimeout(folder: Bool) -> TimeInterval { folder ? 0.15 : 0.35 }
func menuPollInterval(folder: Bool) -> TimeInterval { folder ? 0.04 : 0.06 }
func checkMenuInput(folder: Bool, quiet: Bool) throws {
    if folder && !quiet { throw DriverError.code("input-busy", "User input active; skipped opening folder menu") }
}
func withMenuSession<T>(_ sample: [String: Any], action: () -> T) throws -> T {
    if let code = sessionBlockCode(sample) {
        throw DriverError.code(code, "macOS session unavailable before menu action")
    }
    return action()
}
func folderSettlePause() -> TimeInterval { 0.15 }
func folderPressTimeout() -> TimeInterval { 0.15 }

enum FocusRestoreAction: Equatable {
    case none
    case raiseOnly
    case restoreFocus
}

/// Pure fail-closed decision matrix separating visual AXRaise from post-menu focus restoration.
func decideFocusRestore(
    menuClosed: Bool,
    isPaste: Bool,
    windowIdMatched: Bool,
    pidAlive: Bool,
    topIsGemini: Bool,
    geminiActive: Bool,
    geminiFocused: Bool = false,
    userInteracted: Bool
) -> FocusRestoreAction {
    guard windowIdMatched, pidAlive, !userInteracted else { return .none }
    if !topIsGemini && menuClosed && !isPaste && geminiFocused { return .restoreFocus }
    guard topIsGemini, !geminiActive else { return .none }
    if isPaste || !menuClosed { return .raiseOnly }
    return .restoreFocus
}

/// Pure transition tracker for folder-connect foreground exposure (monotonic nanoseconds).
struct FolderForegroundTracker: Equatable {
    var totalMs: Int? = nil
    var active = false
    var measurementAvailable = false
    var sampleCount = 0
    private var startedAtNs: UInt64? = nil

    mutating func beginTracking(hasUserWindow: Bool) {
        if hasUserWindow {
            active = true
        } else {
            active = false
            startedAtNs = nil
        }
    }

    mutating func sample(geminiFront: Bool?, atNs nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) {
        guard active, let geminiFront else { return }
        measurementAvailable = true
        if totalMs == nil { totalMs = 0 }
        sampleCount += 1
        if geminiFront {
            if startedAtNs == nil { startedAtNs = nowNs }
        } else {
            endSpan(atNs: nowNs)
        }
    }

    mutating func sample(geminiFront: Bool?, at now: Date) {
        let ns = UInt64(max(0, now.timeIntervalSince1970) * 1_000_000_000)
        sample(geminiFront: geminiFront, atNs: ns)
    }

    mutating func endSpan(atNs nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) {
        guard let start = startedAtNs else { return }
        let elapsedNs = nowNs >= start ? (nowNs - start) : 0
        let elapsedMs = Int((elapsedNs + 500_000) / 1_000_000)
        totalMs = (totalMs ?? 0) + max(0, elapsedMs)
        startedAtNs = nil
    }

    mutating func finish(atNs nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) {
        endSpan(atNs: nowNs)
        active = false
    }

    mutating func finish(at now: Date) {
        let ns = UInt64(max(0, now.timeIntervalSince1970) * 1_000_000_000)
        finish(atNs: ns)
    }
}

/// Thread-safe 20ms background sampler using ONLY CGWindowList (via probeFront) and monotonic clock.
/// Never touches AXUIElement or NSRunningApplication from the timer queue.
final class FolderForegroundSampler {
    private let queue = DispatchQueue(label: "tensa.folder-fg-sampler", qos: .userInitiated)
    private var timer: DispatchSourceTimer?
    private var tracker = FolderForegroundTracker()

    var snapshot: FolderForegroundTracker {
        queue.sync { tracker }
    }

    func start(hasUserWindow: Bool, intervalMs: Int = 20, probeFront: (() -> Bool?)? = nil) {
        queue.sync {
            if let existing = timer {
                existing.cancel()
                timer = nil
            }
            tracker.beginTracking(hasUserWindow: hasUserWindow)
            guard hasUserWindow, let probeFront else { return }
            tracker.sample(geminiFront: probeFront())
            let t = DispatchSource.makeTimerSource(queue: queue)
            let step = max(5, intervalMs)
            t.schedule(deadline: .now() + .milliseconds(step), repeating: .milliseconds(step), leeway: .milliseconds(5))
            t.setEventHandler { [weak self] in
                guard let self, self.tracker.active else { return }
                self.tracker.sample(geminiFront: probeFront())
            }
            timer = t
            t.resume()
        }
    }

    func sampleNow(geminiFront: Bool?, atNs nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) {
        queue.sync {
            tracker.sample(geminiFront: geminiFront, atNs: nowNs)
        }
    }

    func sampleNow(geminiFront: Bool?, at now: Date) {
        queue.sync {
            tracker.sample(geminiFront: geminiFront, at: now)
        }
    }

    @discardableResult
    func stopAndJoin(atNs nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) -> FolderForegroundTracker {
        queue.sync {
            if let existing = timer {
                existing.cancel()
                timer = nil
            }
            tracker.finish(atNs: nowNs)
            return tracker
        }
    }

    deinit {
        if let existing = timer {
            existing.cancel()
            timer = nil
        }
    }
}

/// Production brief-wait helper when the New chat window momentarily shows a Stop button.
/// Polls until the page is no longer New chat or its Stop button clears.
func runNewChatBusyWait(tree t: inout LiveTree, pollNext: ((LiveTree) -> Bool) -> Bool) {
    guard isNewChatWindow(t.nodes) && t.first(isStopButton) != nil else { return }
    _ = pollNext { candidate in
        guard candidate.complete else { return false }
        t = candidate
        return !isNewChatWindow(t.nodes) || t.first(isStopButton) == nil
    }
}

func promptMarker(_ text: String) -> String? {
    guard let match = tagPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
          let range = Range(match.range, in: text) else { return nil }
    return String(text[range])
}

func ownsDraft(original: String?, written: String, current: String?, verified: Bool, sendAttempted: Bool) -> Bool {
    original == "" && verified && !sendAttempted && promptMarker(written) != nil
        && current?.utf8.elementsEqual(written.utf8) == true
}

/// Gemini puts the prompt back into the composer when a reply is stopped before any output.
/// Compared exactly with the whole text that was sent: the user may have gone on editing it.
func isRestoredPrompt(_ draft: String, sent: [String]) -> Bool {
    promptMarker(draft) != nil && sent.contains { $0.utf8.elementsEqual(draft.utf8) }
}

/// True when stopping a brand-new `mode:new` chat caused Gemini to roll the message back into
/// the composer with THIS run's exact prompt restored. Handles both real Gemini 1.159.5 states:
/// - State A (immediate): window rolled back to New chat (`selection == .none`) with an idle unique target row;
/// - State B (after title generation): `target.convId` stays selected with matching window title,
///   a complete tree with ZERO non-sidebar `AXHeading` nodes, an unsubmitted `mode:new` (`Assign a task`)
///   composer, no Stop button and no approval dialog (even if the sidebar pill still shows stale `In progress`).
/// Never matches edited/foreign text or Turn 2+ (`sent` is empty on Turn 2+).
func isRestoredToNewChat(_ nodes: [NodeInfo], complete: Bool, selection: SelectionState, target: FocusTarget,
                         sent: [String], draft: String?) -> Bool {
    guard !sent.isEmpty, !target.convId.isEmpty,
          nodes.first(where: isStopButton) == nil, !awaitsApproval(nodes), !hasPendingApproval(nodes),
          let draft, isRestoredPrompt(draft, sent: sent) else { return false }
    let rows = target.rows(nodes)
    guard rows.count == 1 else { return false }
    if isNewChatWindow(nodes) && selection == .none {
        return !sidebarRowHasActiveStatus(nodes[rows[0]].label)
    }
    if complete && selection.id == target.convId {
        let rowTitle = stripSidebarStatus(nodes[rows[0]].label)
        guard !rowTitle.isEmpty, windowTitle(nodes) == rowTitle else { return false }
        let hasHeading = nodes.contains { $0.role == "AXHeading" && !$0.inSidebar && !$0.ident.hasPrefix("sidebar.") }
        guard !hasHeading else { return false }
        let newComposers = nodes.indices.filter { isComposer(nodes[$0], mode: "new", in: nodes) }
        return newComposers.count == 1
    }
    return false
}

/// Final byte-for-byte TOCTOU check before clearing a restored prompt. Pure for self-test.
func restoredDraftUnchanged(expected: String, current: String?, sent: [String]) -> Bool {
    guard let current, isRestoredPrompt(expected, sent: sent) else { return false }
    return current.utf8.elementsEqual(expected.utf8)
}

/// The Cancel button of Gemini's own folder dialog, only when the whole dialog is live.
func folderDialogCancel(_ nodes: [NodeInfo]) -> Int? {
    func live(_ id: String) -> [Int] {
        nodes.indices.filter { nodes[$0].role == "AXButton" && nodes[$0].ident == id && nodes[$0].enabled && !nodes[$0].inSidebar }
    }
    let cancel = live("tab_stop_Cancel")
    return cancel.count == 1 && live("tab_stop_Allow").count == 1 ? cancel[0] : nil
}

/// Gemini could not back a folder up and asks whether to go on without.
func asksAboutBackup(_ nodes: [NodeInfo]) -> Bool {
    func live(_ names: [String]) -> Bool {
        nodes.contains { n in n.role == "AXButton" && n.enabled && !n.inSidebar && names.contains { n.ident == "tab_stop_" + $0 } }
    }
    return live(["Stop", "停止"]) && live(["Continue", "继续"])
}

let refusalLabels: Set<String> = ["deny", "reject", "decline", "cancel", "don't allow", "don’t allow", "拒绝", "取消", "不允许"]

/// A dialog that waits for the user: a live allow control together with a live way to refuse. An allow button
/// alone can belong to anything on the page, and a false alarm would hold back a reply that could go out.
/// The sidebar cannot tell: it says "Needs attention" for a plain question too.
func awaitsApproval(_ nodes: [NodeInfo]) -> Bool {
    if folderDialogCancel(nodes) != nil || asksAboutBackup(nodes) { return true }
    return hasPendingApproval(nodes) && nodes.contains {
        $0.role == "AXButton" && $0.enabled && !$0.inSidebar && refusalLabels.contains(norm($0.label))
    }
}

func containsForeignMarker(_ raw: String, ownMarker: String) -> Bool {
    guard !raw.isEmpty, !ownMarker.isEmpty else { return false }
    return tagPattern.matches(in: raw, range: NSRange(raw.startIndex..., in: raw)).contains { m in
        guard let r = Range(m.range, in: raw) else { return false }
        return String(raw[r]) != ownMarker
    }
}

func newTaskEvidence(_ nodes: [NodeInfo], marker: String?, beforeIds: Set<String>,
                     selectedId: String?) -> (tagged: Bool, newSelected: Bool) {
    let rows = nodes.filter { row in
        guard isConversationButton(row), let id = conversationID(row.ident) else { return false }
        return !beforeIds.contains(id)
    }
    let title = windowTitle(nodes)
    // Gemini can reuse a rolled-back empty convId that was already in beforeIds.
    // Accept it only when the live selected non-New-chat pane matches the selected sidebar row title,
    // renders THIS run's exact leading marker heading, and carries no foreign tag in title, row, or headings.
    let paneTagged: Bool = marker.map { tag in
        guard !isNewChatWindow(nodes), let sid = selectedId, !sid.isEmpty, !title.isEmpty else { return false }
        let selectedRows = nodes.filter { isConversationButton($0) && conversationID($0.ident) == sid }
        guard selectedRows.count == 1 else { return false }
        let rowTitle = stripSidebarStatus(selectedRows[0].label)
        guard !rowTitle.isEmpty, title == rowTitle else { return false }
        if containsForeignMarker(rowTitle, ownMarker: tag) || containsForeignMarker(title, ownMarker: tag) {
            return false
        }
        let headings = nodes.filter { $0.role == "AXHeading" && !$0.inSidebar && !$0.ident.hasPrefix("sidebar.") }
        guard headings.contains(where: { headingRawText($0).trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(tag) }) else {
            return false
        }
        let hasForeign = headings.contains { containsForeignMarker(headingRawText($0), ownMarker: tag) }
        return !hasForeign
    } ?? false
    let tagged = (marker.map { tag in title.contains(tag) || rows.contains { $0.label.contains(tag) } } ?? false) || paneTagged
    let newSelected = !title.isEmpty && !isNewChatWindow(nodes) && rows.count == 1
        && conversationID(rows[0].ident) == selectedId
        && promptMarker(rows[0].label) == nil && promptMarker(title) == nil
    return (tagged, newSelected)
}

func sendConfirmed(pressed: Bool, started: Bool, emptied: Bool, elapsed: TimeInterval,
                   newTask: Bool = false, tagged: Bool = false, newConversationSelected: Bool = false) -> Bool {
    let settled = pressed && emptied && elapsed > 0.3
    return newTask ? tagged || (settled && newConversationSelected) : started || settled
}

// A hover label is a window of its own: with this subrole, or on current macOS with the role AXHelpTag and no subrole.
func isTooltip(_ name: String) -> Bool { ["axtooltip", "axhelptag"].contains(name.lowercased()) }

func isBlockingDialogWindow(subrole: String, ident: String, nodes: [NodeInfo]) -> Bool {
    guard ["axdialog", "axsystemdialog"].contains(subrole.lowercased()), ident != "open-panel" else { return false }
    return awaitsApproval(nodes)
}

func interactiveWindow(_ width: Int, _ height: Int, _ minimized: Bool?) -> Bool {
    // Keep the standalone helper safe even with an older caller (window-state.mjs).
    width > 240 && height > 240 && minimized == false
}

/// Pre-press gate after our text is written. nil = ready; otherwise the reason. Pure for self-test.
func sendGate(_ nodes: [NodeInfo], complete: Bool, selection: SelectionState, mode: String, convId: String, text: String,
              expectAttachments: Int, expectFolder: String = "", composerIndex: Int?, sameComposer: Bool,
              controlsComplete: Bool = false) -> String? {
    guard complete else { return controlsComplete ? "conversation-too-long" : "tree-incomplete" }
    if awaitsApproval(nodes) { return "approval-pending" }
    guard let ci = composerIndex, sameComposer else { return "composer-changed" }
    guard nodes[ci].value.utf8.elementsEqual(text.utf8) else { return "text-changed" }
    if let code = mediaGuard(nodes, expectAttachments: expectAttachments, expectFolder: expectFolder,
                             countError: "attachments-changed") { return code }
    guard mode == "new" ? selection == .none : selection.id == convId else { return "conversation-changed" }
    guard nodes.first(where: isStopButton) == nil else { return "conversation-busy" }
    guard let si = nodes.firstIndex(where: isSendButton) else { return "send-missing" }
    return nodes[si].enabled ? nil : "send-disabled"
}

/// Draft/attachment guard on the composer currently on screen (any mode). nil = clean.
func composerGuard(_ nodes: [NodeInfo], expectAttachments: Int, expectFolder: String = "") -> String? {
    if awaitsApproval(nodes) { return "approval-pending" }
    if let c = nodes.firstIndex(where: { isComposer($0, mode: "reply") }), !draftText(nodes[c]).isEmpty { return "draft-present" }
    return mediaGuard(nodes, expectAttachments: expectAttachments, expectFolder: expectFolder, countError: "attachment-present")
}

/// Guard before leaving the conversation on screen. nil = safe to navigate away.
/// A connected folder belongs to its conversation and stays there. The New chat page keeps the full
/// guard, because a folder selected there is something the user is preparing.
func leaveGuard(_ nodes: [NodeInfo]) -> String? {
    if awaitsApproval(nodes) { return "approval-pending" }
    let folder = folderState(in: nodes)
    guard !isNewChatWindow(nodes), folder.count == 1, !folder.hasDisabledRemove else {
        return composerGuard(nodes, expectAttachments: 0)
    }
    if let c = nodes.firstIndex(where: { isComposer($0, mode: "reply") }), !draftText(nodes[c]).isEmpty { return "draft-present" }
    let status = attachmentStatus(in: nodes)
    if status.error != nil { return "attachment-error" }
    if status.busy { return "attachment-uploading" }
    return attachmentChipIndices(in: nodes, folder: folder).isEmpty ? nil : "attachment-present"
}

/// Post-press evidence; incomplete trees never count as evidence.
func sendEvidence(_ nodes: [NodeInfo], complete: Bool) -> (started: Bool, emptied: Bool) {
    guard complete else { return (false, false) }
    let c = nodes.firstIndex { isComposer($0, mode: "reply") }
    return (nodes.contains(where: isStopButton), c.map { draftText(nodes[$0]).isEmpty } ?? false)
}

let approvalIdPattern = try! NSRegularExpression(
    pattern: #"^(?:(?:tool[_-]?(?:approval|permission)|approval|permission|consent)[._-])?(?:always[_-]allow|allow[_-]always|allow|approve)(?:[_-](?:once|button))?$"#,
    options: [.caseInsensitive]
)
let approvalLabelPrefixes = [
    "allow once", "allow this time", "always allow", "allow",
    "允许一次", "允许本次", "仅允许一次", "始终允许", "允许", "approve", "批准", "同意"
]
func isPendingApprovalControl(_ n: NodeInfo) -> Bool {
    guard n.role == "AXButton", n.enabled, !n.inSidebar, !n.ident.hasPrefix("sidebar.") else { return false }
    if !n.ident.isEmpty && approvalIdPattern.matchesAny(n.ident) { return true }
    let l = norm(n.label)
    return approvalLabelPrefixes.contains { prefix in
        l == prefix || l.hasPrefix(prefix + ",") || l.hasPrefix(prefix + "，")
    }
}
func hasPendingApproval(_ nodes: [NodeInfo]) -> Bool {
    nodes.contains(where: isPendingApprovalControl)
}

/// Stop decision from one tree: "incomplete" | "not-selected" | "press" | "already-stopped" | "idle-unverified".
func stopDecision(_ nodes: [NodeInfo], complete: Bool, selection: SelectionState, convId: String,
                  controlsComplete: Bool = false) -> String {
    guard complete || controlsComplete else { return "incomplete" }
    guard !convId.isEmpty, selection.id == convId else { return "not-selected" }
    if nodes.contains(where: isStopButton) { return "press" }
    if hasPendingApproval(nodes) || awaitsApproval(nodes) { return "idle-unverified" }
    return nodes.contains(where: { isComposer($0, mode: "reply") }) ? "already-stopped" : "idle-unverified"
}

func stopIdleConfirmed<E>(first: ScannedTree<E>, second: ScannedTree<E>?, elapsedMs: Int, convId: String) -> Bool {
    if first.complete {
        return stopDecision(first.nodes, complete: true, selection: first.selection, convId: convId) == "already-stopped"
    }
    guard first.controlsComplete,
          !hasPendingApproval(first.nodes),
          !awaitsApproval(first.nodes),
          stopDecision(first.nodes, complete: false, selection: first.selection, convId: convId, controlsComplete: true) == "already-stopped",
          elapsedMs >= 800,
          let second,
          second.complete || second.controlsComplete,
          !hasPendingApproval(second.nodes),
          !awaitsApproval(second.nodes),
          stopDecision(second.nodes, complete: second.complete, selection: second.selection, convId: convId, controlsComplete: second.controlsComplete) == "already-stopped"
    else { return false }
    return true
}

let sidebarStatuses: Set<String> = [
    "needs attention", "需要注意", "需要处理", "需要关注", "in progress", "进行中", "运行中", "ready", "就绪", "已完成"
]
let activeSidebarStatuses: Set<String> = [
    "needs attention", "需要注意", "需要处理", "需要关注", "in progress", "进行中", "运行中"
]
func sidebarRowHasActiveStatus(_ label: String) -> Bool {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let comma = trimmed.lastIndex(where: { $0 == "," || $0 == "，" }) else { return false }
    return activeSidebarStatuses.contains(normalizedLabel(String(trimmed[trimmed.index(after: comma)...])))
}
func stripSidebarStatus(_ label: String) -> String {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let comma = trimmed.lastIndex(where: { $0 == "," || $0 == "，" }),
          sidebarStatuses.contains(normalizedLabel(String(trimmed[trimmed.index(after: comma)...]))) else { return trimmed }
    return String(trimmed[..<comma]).trimmingCharacters(in: .whitespacesAndNewlines)
}
func matchesShortTag(_ raw: String, _ shortTag: String) -> Bool {
    guard !shortTag.isEmpty else { return false }
    return tagPattern.matches(in: raw, range: NSRange(raw.startIndex..., in: raw)).contains { match in
        guard let range = Range(match.range(at: 1), in: raw) else { return false }
        let tag = raw[range]
        return tag == shortTag || tag.hasPrefix(shortTag + "-") || tag.hasPrefix(shortTag + ":")
    }
}
func matchesTaskRoot(_ raw: String, _ taskRoot: String) -> Bool {
    let root = taskRoot.hasSuffix("/") ? String(taskRoot.dropLast()) : taskRoot
    guard !root.isEmpty else { return false }
    return turnPattern.matches(in: raw, range: NSRange(raw.startIndex..., in: raw)).contains { match in
        guard let range = Range(match.range, in: raw) else { return false }
        let prefix = raw[..<range.lowerBound]
        guard prefix.hasSuffix(root) else { return false }
        guard let prev = prefix.dropLast(root.count).last else { return true }
        return prev.isWhitespace || "\"'([{<“‘「【：:=\u{60}".contains(prev)
    }
}
func headingRawText(_ n: NodeInfo) -> String {
    if n.label.isEmpty { return n.value }
    if n.value.isEmpty || n.value == n.label { return n.label }
    return "\(n.label)\n\(n.value)"
}
struct FocusTarget {
    let convId: String
    let expectedTitle: String
    let shortTag: String
    let taskRoot: String
    /// A conversation without a task directory. Its complete one-time tag identifies it alone.
    let tagOnly: Bool

    init(_ args: [String: Any]) {
        func field(_ key: String) -> String {
            (args[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        convId = field("convId")
        expectedTitle = field("expectedTitle").isEmpty ? field("titleHint") : field("expectedTitle")
        shortTag = field("shortTag")
        taskRoot = field("taskRoot")
        tagOnly = args["tagOnly"] as? Bool == true && shortTag.contains("-") && taskRoot.isEmpty
    }
    func needsUniqueTitle() -> Bool {
        shortTag.isEmpty && taskRoot.isEmpty
    }
    func ambiguous(_ nodes: [NodeInfo], otherTitles: Set<String> = []) -> Bool {
        let hits = rows(nodes)
        guard let i = hits.first else { return false }
        if hits.count > 1 { return true }
        guard needsUniqueTitle() else { return false }
        let title = stripSidebarStatus(nodes[i].label)
        return otherTitles.contains(title) || nodes.indices.contains {
            $0 != i && isConversationButton(nodes[$0]) && stripSidebarStatus(nodes[$0].label) == title
        }
    }
    func rows(_ nodes: [NodeInfo]) -> [Int] {
        let ident = conversationPrefix + convId
        return nodes.indices.filter { isConversationButton(nodes[$0]) && nodes[$0].ident == ident }
    }
}

/// Leading `[GD:<tag>]` session prefix (before `-` or `:`). Multi-turn prompts of the same session
/// share the same prefix (`session10-run1` and `session10-run2:T2`), while a different session has a different prefix.
func tagSessionPrefix(_ tag: String) -> String {
    let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
    let cut = trimmed.firstIndex(where: { $0 == "-" || $0 == ":" }) ?? trimmed.endIndex
    return String(trimmed[..<cut])
}

/// True when any non-sidebar AXHeading starts with a Tensa `[GD:...]` prompt marker belonging to a
/// DIFFERENT logical session than `shortTag`. Guards reply/Stop/inspect against mixed-session conversations.
func hasForeignSessionHeading(_ nodes: [NodeInfo], shortTag: String) -> Bool {
    let ownSession = tagSessionPrefix(shortTag)
    guard !ownSession.isEmpty else { return false }
    for n in nodes where n.role == "AXHeading" && !n.inSidebar && !n.ident.hasPrefix("sidebar.") {
        let raw = headingRawText(n).trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.hasPrefix("[GD:") else { continue }
        guard let m = tagPattern.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
              m.range.location == 0,
              let r = Range(m.range(at: 1), in: raw) else { continue }
        let found = String(raw[r])
        if tagSessionPrefix(found) != ownSession { return true }
    }
    return false
}

/// Structured identity proof from the exact post-Send confirming snapshot. Pure for self-test.
func sendIdentityProof(_ nodes: [NodeInfo], complete: Bool, selection: SelectionState,
                       marker: String?) -> [String: Any]? {
    guard complete, !isNewChatWindow(nodes), let sid = selection.id, !sid.isEmpty,
          let marker, !marker.isEmpty else { return nil }
    let selectedRows = nodes.filter { isConversationButton($0) && conversationID($0.ident) == sid }
    guard selectedRows.count == 1 else { return nil }
    let rowTitle = stripSidebarStatus(selectedRows[0].label)
    let title = windowTitle(nodes)
    guard !rowTitle.isEmpty, title == rowTitle else { return nil }
    let headings = nodes.filter { $0.role == "AXHeading" && !$0.inSidebar && !$0.ident.hasPrefix("sidebar.") }
    let ownLeading = headings.contains {
        headingRawText($0).trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(marker)
    }
    let foreignSeen = containsForeignMarker(rowTitle, ownMarker: marker)
        || containsForeignMarker(title, ownMarker: marker)
        || headings.contains { containsForeignMarker(headingRawText($0), ownMarker: marker) }
    return [
        "convId": sid,
        "title": rowTitle,
        "complete": true,
        "selected": true,
        "titleMatched": true,
        "ownLeadingMarker": ownLeading,
        "foreignMarkerSeen": foreignSeen
    ]
}

/// All three checks use the same snapshot, including raw headings before Markdown truncation.
func confirmFocusGate(_ nodes: [NodeInfo], selection: SelectionState, target: FocusTarget) -> Bool {
    guard !target.convId.isEmpty, selection.id == target.convId, !hasCustomizeMarker(nodes) else { return false }
    let rows = target.rows(nodes)
    guard rows.count == 1 else { return false }
    let title = stripSidebarStatus(nodes[rows[0]].label)
    guard !title.isEmpty, windowTitle(nodes) == title,
          target.expectedTitle.isEmpty || target.expectedTitle == title else { return false }
    let duplicate = nodes.contains {
        isConversationButton($0) && $0.ident != nodes[rows[0]].ident && stripSidebarStatus($0.label) == title
    }
    if !duplicate && target.shortTag.isEmpty && target.taskRoot.isEmpty { return true }
    guard !target.shortTag.isEmpty, target.tagOnly || !target.taskRoot.isEmpty else { return false }
    if hasForeignSessionHeading(nodes, shortTag: target.shortTag) { return false }
    return nodes.contains { n in
        guard n.role == "AXHeading", !n.inSidebar, !n.ident.hasPrefix("sidebar.") else { return false }
        let raw = headingRawText(n)
        if target.tagOnly { return raw.contains("[GD:\(target.shortTag)]") }
        return matchesShortTag(raw, target.shortTag) && matchesTaskRoot(raw, target.taskRoot)
    }
}

// Discovery raw AX classifiers (sorting/selection stays in JS).
let authButtonLabels: Set<String> = ["sign in", "sign in with google", "登录", "使用 google 账号登录", "使用 google 账户登录"]
let authHeadingLabels: Set<String> = [
    "sign in with google", "choose an account", "使用 google 账号登录", "使用 google 账户登录",
    "登录你的 google 账号", "登录您的 google 账号", "登录你的 google 账户", "登录您的 google 账户",
    "选择账号", "选择账户"
]
func isMainInputControl(_ n: NodeInfo) -> Bool {
    isComposer(n, mode: "reply") || n.ident == "chat-input-mode-assign" || isModelSelectorButton(n)
}
/// The button that brings the sidebar back, only while it is put away. Conversations and "New chat" are then not in the tree.
func collapsedSidebarToggle(_ nodes: [NodeInfo]) -> Int? {
    guard !nodes.contains(where: { $0.role == "AXOutline" || isConversationButton($0) || isNewChatButton($0) }) else { return nil }
    return nodes.firstIndex { $0.role == "AXButton" && $0.ident == "sidebar_toggle" && $0.enabled }
}
func hasSidebarNode(_ nodes: [NodeInfo]) -> Bool {
    nodes.contains { $0.ident == "sidebar_toggle" || $0.ident.hasPrefix("sidebar.conversation.") || isNewChatButton($0) }
}
func isAuthScreen(_ nodes: [NodeInfo], hasComposer: Bool) -> Bool {
    guard !hasComposer else { return false }
    return nodes.contains { n in
        if n.role == "AXButton" && !n.ident.hasPrefix("sidebar.") && authButtonLabels.contains(norm(n.label)) { return true }
        if (n.role == "AXHeading" || n.role == "AXStaticText" || n.role == "AXWindow") && authHeadingLabels.contains(norm(n.label)) { return true }
        return false
    }
}
func isConnectorDetailsPage(_ nodes: [NodeInfo], hasComposer: Bool) -> Bool {
    guard !hasComposer else { return false }
    return nodes.contains { $0.ident.hasPrefix("CustomizeAppDetails.") || $0.ident == "tab_stop_back_header_Connectors" }
}

// MARK: - Live AX

typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
let getWindowFn: AXUIElementGetWindowFn? = {
    guard let h = dlopen(nil, RTLD_LAZY), let s = dlsym(h, "_AXUIElementGetWindow") else { return nil }
    return unsafeBitCast(s, to: AXUIElementGetWindowFn.self)
}()

func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func windowSize(_ value: AnyObject?) -> (Int, Int) {
    guard let raw = value, CFGetTypeID(raw) == AXValueGetTypeID() else { return (0, 0) }
    var sz = CGSize.zero
    guard AXValueGetValue(raw as! AXValue, .cgSize, &sz) else { return (0, 0) }
    return (Int(sz.width.rounded()), Int(sz.height.rounded()))
}

func makeInfo(role: String, ident: String, title: String, desc: String, placeholder: String, value: String,
              help: String, enabled: Bool, selected: Bool) -> NodeInfo {
    var n = NodeInfo(role: role, label: "", ident: ident, value: value, help: help, enabled: enabled, selected: selected)
    n.title = title
    n.desc = desc
    if role == "AXTextArea" || role == "AXTextField" {
        n.label = !placeholder.isEmpty ? placeholder : (!desc.isEmpty ? desc : title)
    } else {
        n.label = !title.isEmpty ? title : (!desc.isEmpty ? desc : (role == "AXStaticText" ? value : ""))
    }
    return n
}

// AX timeouts are local to the exact element reference. Never start another IPC after expiry.
@discardableResult
func prepareAX(_ el: AXUIElement, until deadline: Date) -> Bool {
    let remaining = deadline.timeIntervalSinceNow
    guard remaining > 0 else { return false }
    if remaining >= 1.5 { return AXUIElementSetMessagingTimeout(el, 1.5) == .success }
    return AXUIElementSetMessagingTimeout(el, Float(remaining)) == .success
}

enum ReadFailure: Error { case ipc, expired, staleElement }

func missingAttribute(_ error: AXError) -> Bool {
    // SDK AXError.h: -25212 is noValue (common for unselected buttons), -25211 is apiDisabled.
    error == .attributeUnsupported || error == .noValue
}

func structuralAttributeError(_ error: AXError, isChildren: Bool = false) -> Bool {
    if missingAttribute(error) { return false }
    if isChildren { return true }
    switch error {
    case .cannotComplete, .apiDisabled, .invalidUIElement:
        return true
    default:
        // AppKit / SwiftUI controls (e.g. AXTextArea, AXGroup) legitimately return
        // kAXErrorFailure (-25200) or kAXErrorNotImplemented (-25208) for optional
        // attributes like AXIdentifier while the batch IPC and children succeed.
        return false
    }
}

func prepareRead(_ el: AXUIElement, deadline: Date) throws {
    guard prepareAX(el, until: deadline) else {
        throw Date() >= deadline ? ReadFailure.expired : ReadFailure.ipc
    }
}

func checkedAttribute(_ el: AXUIElement, _ key: String, deadline: Date) throws -> AnyObject? {
    try prepareRead(el, deadline: deadline)
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(el, key as CFString, &value)
    if error == .success { return value }
    if error == .invalidUIElement { throw ReadFailure.staleElement }
    if structuralAttributeError(error, isChildren: key == kAXChildrenAttribute) { throw ReadFailure.ipc }
    return nil
}

func checkedValue(_ raw: AnyObject, isChildren: Bool = false) throws -> AnyObject? {
    if raw is NSNull { return nil }
    guard CFGetTypeID(raw) == AXValueGetTypeID() else { return raw }
    let value = raw as! AXValue
    guard AXValueGetType(value) == .axError else { return raw }
    var error = AXError.success
    guard AXValueGetValue(value, .axError, &error) else { throw ReadFailure.ipc }
    if error == .invalidUIElement { throw ReadFailure.staleElement }
    if structuralAttributeError(error, isChildren: isChildren) { throw ReadFailure.ipc }
    return nil
}

func elementList(_ value: AnyObject?) throws -> [AXUIElement] {
    guard let value else { return [] }
    guard let elements = value as? [AXUIElement] else { throw ReadFailure.ipc }
    return elements
}

let attributeNames = [kAXRoleAttribute, "AXIdentifier", kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue",
                      kAXValueAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXChildrenAttribute, kAXHelpAttribute]
let batchedAttrs = attributeNames as CFArray
let childrenAttrIndex = 8

func infoAndChildren(_ e: AXUIElement, deadline: Date) throws -> (NodeInfo, [AXUIElement]) {
    try prepareRead(e, deadline: deadline)
    var raw: CFArray?
    let error = AXUIElementCopyMultipleAttributeValues(e, batchedAttrs, AXCopyMultipleAttributeOptions(rawValue: 0), &raw)
    let vals: [AnyObject?]
    if error == .success {
        guard let values = raw as? [AnyObject], values.count == attributeNames.count else { throw ReadFailure.ipc }
        vals = try values.enumerated().map { idx, val in
            try checkedValue(val, isChildren: idx == childrenAttrIndex)
        }
    } else if error == .invalidUIElement {
        throw ReadFailure.staleElement
    } else {
        // Only a benign batch miss permits individual reads. A failed Children read must propagate.
        guard missingAttribute(error) else { throw ReadFailure.ipc }
        vals = try attributeNames.map { try checkedAttribute(e, $0, deadline: deadline) }
    }
    func s(_ i: Int) -> String { (vals[i] as? String) ?? "" }
    let enabled = vals[6] as? Bool
    var n = makeInfo(role: s(0), ident: s(1), title: s(2), desc: s(3), placeholder: s(4), value: s(5), help: s(9),
                     enabled: enabled ?? true, selected: (vals[7] as? Bool) ?? false)
    applyEnabled(&n, enabled)
    return (n, try elementList(vals[8]))
}

// SwiftUI may omit AXEnabled (-25205). Paste also requires explicit evidence in menuMatch.
func applyEnabled(_ n: inout NodeInfo, _ enabled: Bool?) {
    n.enabledExplicit = enabled != nil
    n.enabled = enabled ?? !isFolderChip(n)
}

func markMenuScope(_ node: inout NodeInfo, insideMenu: Bool) -> Bool {
    node.nestedMenu = insideMenu && node.role == "AXMenu"
    node.inMenu = insideMenu || node.role == "AXMenu"
    return !node.nestedMenu
}

struct ScannedTree<Element> {
    var elements: [Element] = []
    var nodes: [NodeInfo] = []
    var timedOut = false
    var truncated = false
    var historyTruncated = false
    var controlsComplete = false
    var skippedStale = false
    var sidebarBounded = false
    var ioError = false
    var selection: SelectionState = .none
    var historyScanned = 0
    var historySkippedUnselected = false
    var complete: Bool { treeComplete(timedOut: timedOut, truncated: truncated, ioError: ioError) }
    var folder: FolderState { folderState(in: nodes) }
    var menus: [Int] { nodes.indices.filter { nodes[$0].role == "AXMenu" && !nodes[$0].nestedMenu } }
    var markdown: String { nodes.enumerated().map { renderLine($0.offset, $0.element) }.joined(separator: "\n") }
    func first(_ pred: (NodeInfo) -> Bool) -> Int? { nodes.firstIndex(where: pred) }
}
typealias LiveTree = ScannedTree<AXUIElement>

func treeReason<Element>(_ t: ScannedTree<Element>) -> String {
    t.timedOut ? "timed-out" : t.ioError ? "ipc" : t.truncated ? "truncated" : "incomplete"
}

func preflightExtra(_ code: String, _ t: LiveTree) -> [String: Any] {
    code == "tree-incomplete" ? ["reason": treeReason(t)] : [:]
}

enum DriverError: Error { case code(String, String, [String: Any] = [:]) }

func parseExpectedStartUs(_ a: [String: Any]) -> UInt64? {
    guard let num = a["expectedStartUs"] as? NSNumber else { return nil }
    let v = num.uint64Value
    return v > 0 ? v : nil
}

/// Kernel process start time in microseconds (matches peercred.c `pbi_start_tvsec * 1_000_000 + pbi_start_tvusec`).
func processStartUs(_ pid: pid_t) -> UInt64? {
    guard pid > 0 else { return nil }
    var bsd = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
    let ret = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, size)
    guard ret == size, bsd.pbi_pid == UInt32(pid) else { return nil }
    return UInt64(bsd.pbi_start_tvsec) * 1_000_000 + UInt64(bsd.pbi_start_tvusec)
}

func matchesExpectedStartUs(_ actual: UInt64?, _ expected: UInt64?, exact: Bool = false) -> Bool {
    guard let expected, expected > 0 else { return true }
    guard let actual, actual > 0 else { return false }
    if exact || expected % 1_000_000 != 0 { return actual == expected }
    // Legacy second-level timestamps (multiples of 1_000_000) remain compatible within 1 second.
    let diff = actual >= expected ? actual - expected : expected - actual
    return diff <= 1_000_000
}

// App-level AX reads have their own error classification. Never feed them to a node breaker.
struct GeminiInventory {
    var settings: AXUIElement?
    var settingsUncertain = false
    var windows: [AXUIElement] = []
    var main: AXUIElement?
    var focused: AXUIElement?
    var errors: [String: AXError] = [:]
    var tooltipSeen = false
    var complete = true
    var blocked = false
    var minimized: [Bool?] = []
    var normalEmpty: Bool {
        windows.isEmpty && !tooltipSeen && !blocked && complete && errors[kAXWindowsAttribute] != nil &&
        [kAXMainWindowAttribute, kAXFocusedWindowAttribute].allSatisfy {
            errors[$0].map { $0 == .noValue || $0 == .attributeUnsupported } == true
        }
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

let windowAttributes = [kAXIdentifierAttribute, kAXRoleAttribute, kAXChildrenAttribute] as CFArray
func settingsWindow(_ window: AXUIElement, deadline: Date) throws -> Bool {
    try isSettingsWindow(window) { element in
        try prepareRead(element, deadline: deadline)
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, windowAttributes, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
              let values = raw as? [AnyObject], values.count == 3 else { throw ReadFailure.ipc }
        return (try checkedValue(values[0]) as? String ?? "", try checkedValue(values[1]) as? String ?? "",
                try elementList(checkedValue(values[2], isChildren: true)))
    }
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

func otherDesktopWindows(_ pid: pid_t, deadline: Date, windowId: (AXUIElement) -> UInt32?) -> [AXUIElement] {
    guard let spaces = spacesOfWindow, let make = elementForToken,
          let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    var wanted = otherDesktopWindowIds(rows, pid: pid, spaces: spaces)
    var found: [AXUIElement] = []
    // A busy Gemini needs a tenth of a second before it answers at all, so the first window may take a while. The next ones
    // may not: the settings window can have a number far out of reach, and looking for it used up the time of the caller.
    let start = Date()
    var end = min(deadline.addingTimeInterval(-0.1), start.addingTimeInterval(1))
    var number: UInt64 = 0
    while !wanted.isEmpty && number < 10_000 && Date() < end {
        defer { number += 1 }
        guard let element = make(elementToken(pid, number) as CFData)?.takeRetainedValue() else { continue }
        var role: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success,
              role as? String == kAXWindowRole, let id = windowId(element), wanted.remove(id) != nil else { continue }
        found.append(element)
        end = min(end, max(start.addingTimeInterval(0.15), Date().addingTimeInterval(0.03)))
    }
    return found
}

func geminiInventory(_ pid: pid_t, deadline: Date, probeOnly: Bool = false, checkSheets: Bool = false) -> GeminiInventory {
    let app = AXUIElementCreateApplication(pid)
    var result = GeminiInventory()
    func read(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        let error: AXError = prepareAX(el, until: deadline)
            ? AXUIElementCopyAttributeValue(el, key as CFString, &value) : .cannotComplete
        result.errors[key] = error
        if error == .success, value != nil { return value }
        if error != .noValue && error != .attributeUnsupported { result.complete = false }
        return nil
    }
    func single(_ key: String) -> AXUIElement? {
        guard let value = read(app, key) else { return nil }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { result.complete = false; return nil }
        return (value as! AXUIElement)
    }
    let raw = read(app, kAXWindowsAttribute)
    var all = raw as? [AXUIElement] ?? []
    if raw != nil && !(raw is [AXUIElement]) { result.complete = false }
    if !probeOnly || all.isEmpty {
        result.main = single(kAXMainWindowAttribute)
        result.focused = single(kAXFocusedWindowAttribute)
        all += [result.main, result.focused].compactMap { $0 }
    }
    var ids: [UInt32?] = []
    func take(_ w: AXUIElement) {
        var owner: pid_t = 0
        guard prepareAX(w, until: deadline), AXUIElementGetPid(w, &owner) == .success, owner == pid else {
            result.complete = false
            return
        }
        let id = axElementWindowId(w)
        if result.windows.indices.contains(where: { sameAXWindow(CFEqual(result.windows[$0], w), pid, ids[$0], owner, id) }) { return }
        let role = read(w, kAXRoleAttribute) as? String ?? ""
        let subrole = read(w, kAXSubroleAttribute) as? String ?? ""
        if isTooltip(role) || isTooltip(subrole) { result.tooltipSeen = true; return }
        if let settings = result.settings, CFEqual(settings, w) { return }
        let settings = try? settingsWindow(w, deadline: deadline)
        if settings == nil { result.settingsUncertain = true }
        if settings == true {
            result.settings = w
            if let main = result.main, CFEqual(main, w) { result.main = nil }
            if let focus = result.focused, CFEqual(focus, w) { result.focused = nil }
            return
        }
        result.windows.append(w)
        ids.append(id)
        if probeOnly { return }
        result.minimized.append(read(w, kAXMinimizedAttribute) as? Bool)
        let ident = read(w, kAXIdentifierAttribute) as? String ?? ""
        let sheets = read(w, "AXSheets") as? [AXUIElement] ?? []
        let modal = read(w, kAXModalAttribute) as? Bool
        if blockingWindow(role, subrole, ident) || !sheets.isEmpty || modal == true { result.blocked = true }
        // Some AX providers expose a sheet only as a child of the parent window.
        if checkSheets, !result.blocked {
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
        otherDesktopWindows(pid, deadline: deadline, windowId: axElementWindowId).forEach(take)
        if result.windows.count == 1 { result.main = result.windows[0] }
    }
    return result
}


let spaceUnreachable = "gemini-space-window-unreachable"
let incompleteInventory = "window-inventory-incomplete"

func cgWindows(_ pid: pid_t) -> [[String: Any]]? {
    let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    return rows?.filter {
        $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0
    }
}

// Layer zero alone also includes sheets and auxiliary panels. Require one opaque, main-sized
// Gemini window. A redacted title cannot establish an offscreen window's identity on its own.
func mainEvidence(_ pid: pid_t, deadline: Date) -> Int? {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isHidden, !app.isTerminated,
          app.bundleIdentifier == "com.google.GeminiMacOS",
          let rows = cgWindows(pid), rows.count == 1, let row = rows.first,
          let number = row[kCGWindowNumber as String] as? Int, number > 0,
          let bounds = row[kCGWindowBounds as String] as? [String: Double],
          (bounds["Width"] ?? 0) >= 480, (bounds["Height"] ?? 0) >= 360,
          (row[kCGWindowAlpha as String] as? Double ?? 0) > 0,
          row[kCGWindowOwnerName as String] as? String == "Gemini" else { return nil }
    let title = row[kCGWindowName as String] as? String ?? ""
    guard title == "Gemini" || title.hasPrefix("Gemini — ") ||
          (title.isEmpty && row[kCGWindowIsOnscreen as String] as? Bool == true) else { return nil }
    // AXChildren can retain a minimized window or a panel while the three window
    // attributes are empty. Use that information only as a veto, never as a target.
    let ax = AXUIElementCreateApplication(pid)
    guard prepareAX(ax, until: deadline) else { return nil }
    var raw: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(ax, kAXChildrenAttribute as CFString, &raw)
    guard error == .success || missingAttribute(error) else { return nil }
    for child in raw as? [AXUIElement] ?? [] {
        guard prepareAX(child, until: deadline), let role = attr(child, kAXRoleAttribute) as? String else { return nil }
        if role == "AXSheet" || role == "AXDialog" { return nil }
        if role != kAXWindowRole { continue }
        let subrole = attr(child, kAXSubroleAttribute) as? String ?? ""
        guard !isTooltip(subrole), !blockingWindow(role, subrole, attr(child, kAXIdentifierAttribute) as? String ?? ""),
              attr(child, kAXMinimizedAttribute) as? Bool == false,
              attr(child, kAXModalAttribute) as? Bool != true else { return nil }
    }
    return Date() < deadline ? number : nil
}

func missingWindowCode(_ first: GeminiInventory, _ second: GeminiInventory, _ before: Int?, _ after: Int?) -> String {
    first.normalEmpty && second.normalEmpty && before != nil && before == after ? spaceUnreachable : incompleteInventory
}

func initializingInventory(_ inventory: GeminiInventory, cgCount: Int?) -> Bool {
    inventory.normalEmpty && inventory.errors[kAXWindowsAttribute] == .success && cgCount == 0
}

func verifiedInventory(_ pid: pid_t, deadline: Date, checkSheets: Bool = false,
                       allowInitializing: Bool = false) throws -> GeminiInventory {
    let first = geminiInventory(pid, deadline: deadline, checkSheets: checkSheets)
    if first.complete && !first.windows.isEmpty { return first }
    if first.complete && first.settings != nil {
        throw DriverError.code("gemini-window-not-found", "Only Gemini Settings is open")
    }
    let empty = allowInitializing && first.normalEmpty && initializingInventory(first, cgCount: cgWindows(pid)?.count)
    let before = first.normalEmpty && !empty ? mainEvidence(pid, deadline: deadline) : nil
    guard deadline.timeIntervalSinceNow > 0.12 else { throw DriverError.code(incompleteInventory, "AX inventory expired") }
    Thread.sleep(forTimeInterval: 0.1)
    let next = geminiInventory(pid, deadline: deadline, checkSheets: checkSheets)
    if next.complete && !next.windows.isEmpty { return next }
    if next.complete && next.settings != nil {
        throw DriverError.code("gemini-window-not-found", "Only Gemini Settings is open")
    }
    if empty && initializingInventory(next, cgCount: cgWindows(pid)?.count) { return next }
    let code = missingWindowCode(first, next, before, before == nil ? nil : mainEvidence(pid, deadline: deadline))
    throw DriverError.code(code, "Gemini window inventory unavailable")
}

func findWindow(pid: pid_t, windowId: UInt32, expectedStartUs: UInt64?, exact: Bool = false, deadline: Date) throws -> AXUIElement {
    if let expectedStartUs, expectedStartUs > 0 {
        guard matchesExpectedStartUs(processStartUs(pid), expectedStartUs, exact: exact) else {
            if exact { throw DriverError.code("window-identity-mismatch", "Process start time changed") }
            throw DriverError.code("gemini-window-not-found", "Process start time mismatch (PID reused)")
        }
    }
    guard AXIsProcessTrusted() else { throw DriverError.code("ax-not-trusted", "Accessibility permission is not granted to this helper") }
    guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.google.GeminiMacOS" else {
        throw DriverError.code("gemini-window-not-found", "Application identity changed")
    }
    let windows = try verifiedInventory(pid, deadline: deadline).windows
    for w in windows {
        guard prepareAX(w, until: deadline) else { continue }
        var wid: CGWindowID = 0
        if let fn = getWindowFn, fn(w, &wid) == .success, wid == windowId { return w }
    }
    throw DriverError.code("gemini-window-not-found", "Window id not found in pid")
}

func collectSelectedRows(_ outline: AXUIElement, deadline: Date, evidence: inout OutlineSelection,
                         budget: inout Int) throws {
    let rows = try elementList(checkedAttribute(outline, kAXSelectedRowsAttribute, deadline: deadline))
    evidence.rows += rows.count
    // A second row is conclusive even if both rows would resolve to the same id.
    guard evidence.rows == 1, let row = rows.first else { return }
    var stack = [(row, 0)]
    var visited = 0
    while let (el, depth) = stack.popLast() {
        guard visited < 32, budget > 0 else { evidence.incomplete = true; break }
        visited += 1
        budget -= 1
        let (node, children) = try infoAndChildren(el, deadline: deadline)
        if let id = conversationID(node.ident) { evidence.ids.insert(id) }
        if evidence.ids.count > 1 { return }
        if depth == 6 {
            if !children.isEmpty { evidence.incomplete = true }
            continue
        }
        for child in children.reversed() { stack.append((child, depth + 1)) }
    }
}

/// Bound NSOutlineView sidebar traversal to top recent rows + visible rows + selected rows so large
/// conversation histories (100+ virtualized off-screen rows) neither exhaust maxElements nor fail
/// with -25202 when concurrent tasks relayout the sidebar.
func boundedOutlineChildren(_ outline: AXUIElement, allChildren: [AXUIElement], deadline: Date) -> ([AXUIElement], Bool) {
    guard allChildren.count > 40 else { return (allChildren, false) }
    var picked: [AXUIElement] = []
    func addUnique(_ list: [AXUIElement]) {
        for item in list where !picked.contains(where: { CFEqual($0, item) }) {
            picked.append(item)
        }
    }
    if let sel = (try? checkedAttribute(outline, kAXSelectedRowsAttribute, deadline: deadline)) as? [AXUIElement] {
        addUnique(sel)
    }
    if let vis = (try? checkedAttribute(outline, kAXVisibleRowsAttribute, deadline: deadline)) as? [AXUIElement] {
        addUnique(vis)
    }
    addUnique(Array(allChildren.prefix(28)))
    return (picked, true)
}

enum TreeScope { case window, channelB, menu, connector }

func hasPrimaryControl(_ nodes: [NodeInfo]) -> Bool {
    nodes.contains { n in
        isSendButton(n) || isStopButton(n) || isModelSelectorButton(n)
            || isTaskModeButton(n) || n.ident.hasPrefix("chat-input-mode-")
    }
}

func computeControlsComplete(_ nodes: [NodeInfo], selection: SelectionState, cDrained: Bool,
                             cClean: Bool, historyTruncated: Bool, historyScanned: Int,
                             historySkippedUnselected: Bool) -> Bool {
    guard cDrained && cClean && selection.reliable else { return false }
    let composers = nodes.filter { $0.role == "AXTextArea" && !$0.inHistory && !$0.inSidebar }
    guard composers.count == 1 else { return false }
    guard hasPrimaryControl(nodes) else { return false }
    if historySkippedUnselected || !historyTruncated { return true }
    return historyScanned >= 200
}

struct ScanSlot<E> {
    var element: E?
    var node: NodeInfo?
    var cChildren: [Int] = []
    var hChildrenRev: [Int] = []
}

struct ScanFrame<E> {
    let el: E
    let inSidebar: Bool
    let history: Bool
    let inScrollArea: Bool
    let menu: Bool
    let parentSlot: Int
    let existingSlot: Int?
}

func scanTree<E>(
    _ root: E,
    maxElements: Int,
    deadline: Date,
    scope: TreeScope = .window,
    targetConvId: String = "",
    fullWindow: Bool = false,
    now: () -> Date = { Date() },
    readNode: (E, Date) throws -> (NodeInfo, [E]),
    readMenuActions: (E, Date) throws -> [String] = { _, _ in [] },
    readOutline: (E, [E], Date, inout OutlineSelection, inout Int) throws -> ([E], Bool) = { _, children, _, _, _ in (children, false) }
) -> ScannedTree<E> {
    let maxElements = clampedMaxElements(maxElements)
    let maxVisited = maxElements * 2
    let cSoftCap = min(900, maxElements)
    let scanStart = now()
    let totalBudget = max(0, deadline.timeIntervalSince(scanStart))
    let hDeadline = min(deadline, scanStart.addingTimeInterval(totalBudget * 0.7))

    var slots: [ScanSlot<E>] = [ScanSlot<E>()]
    var tree = ScannedTree<E>()
    var outline = OutlineSelection()
    var rowBudget = 128
    var visited = 0
    var emitted = 0
    var cDrained = true
    var cClean = true

    func shouldEmit(_ node: NodeInfo) -> Bool {
        (!node.role.isEmpty && node.role != "AXGroup") || !node.ident.isEmpty || !node.label.isEmpty
    }

    func emitPreorder() -> ([E], [NodeInfo]) {
        var outElements: [E] = []
        var outNodes: [NodeInfo] = []
        outElements.reserveCapacity(emitted)
        outNodes.reserveCapacity(emitted)
        var stack: [Int] = [0]
        while let idx = stack.popLast() {
            let slot = slots[idx]
            if let el = slot.element, let node = slot.node {
                outElements.append(el)
                outNodes.append(node)
            }
            for child in slot.hChildrenRev {
                stack.append(child)
            }
            for child in slot.cChildren.reversed() {
                stack.append(child)
            }
        }
        return (outElements, outNodes)
    }

    var cStack: [ScanFrame<E>] = [ScanFrame(el: root, inSidebar: false, history: false, inScrollArea: false, menu: false, parentSlot: -1, existingSlot: 0)]
    var hStack: [ScanFrame<E>] = []

    // Lane C: preorder traversal of chrome/sidebar/composer, deferring heavy history containers.
    do {
        while let frame = cStack.popLast() {
            if scope == .window && !fullWindow && emitted >= cSoftCap {
                cDrained = false
                // Merge remaining C stack into H preserving tail priority (bottom of cStack pops first in H).
                hStack.append(frame)
                for rem in cStack.reversed() { hStack.append(rem) }
                cStack.removeAll(keepingCapacity: false)
                break
            }
            if emitted >= maxElements || visited >= maxVisited {
                cDrained = false
                tree.truncated = true
                break
            }
            if now() >= deadline {
                tree.timedOut = true
                cClean = false
                cDrained = false
                break
            }
            visited += 1
            var node: NodeInfo
            var children: [E]
            do {
                (node, children) = try readNode(frame.el, deadline)
            } catch ReadFailure.staleElement where scope != .connector && (frame.inSidebar || frame.history || frame.inScrollArea) && visited > 1 {
                tree.skippedStale = true
                if frame.inSidebar { tree.sidebarBounded = true }
                continue
            }
            node.inSidebar = frame.inSidebar || node.ident.hasPrefix("sidebar.") || node.role == "AXOutline"
                || (scope == .connector && (node.ident == "sidebar" || node.inSidebar))
            node.parent = frame.parentSlot
            guard markMenuScope(&node, insideMenu: frame.menu) else { continue }
            let childInScrollArea = frame.inScrollArea || node.role == "AXScrollArea"
            node.inHistory = frame.history || node.role == "AXHeading" || node.role == "AXWebArea"
                || (!node.inSidebar && (node.role == "AXRow" || node.role == "AXCell"))
                || node.ident.hasPrefix("message.") || node.ident.hasPrefix("transcript.")
            if scope == .menu && node.role == "AXMenuItem" {
                node.actions = try readMenuActions(frame.el, deadline)
            }
            if scope == .channelB && !node.inMenu && (node.inSidebar || node.role == "AXTextArea"
                || node.role == "AXTextField" || node.role == "AXMenuBar" || node.role == "AXWebArea") { continue }
            if scope == .menu && !node.inMenu && (node.inSidebar || node.role == "AXMenuBar" || node.role == "AXWebArea") { continue }
            if scope == .window && node.role == "AXOutline" {
                let (bounded, didBound) = try readOutline(frame.el, children, deadline, &outline, &rowBudget)
                children = bounded
                if didBound { tree.sidebarBounded = true }
            }
            let slotIdx: Int
            if let existing = frame.existingSlot {
                slotIdx = existing
            } else {
                slotIdx = slots.count
                slots.append(ScanSlot<E>())
                if frame.parentSlot >= 0 { slots[frame.parentSlot].cChildren.append(slotIdx) }
            }
            if shouldEmit(node) {
                slots[slotIdx].element = frame.el
                slots[slotIdx].node = node
                emitted += 1
            }
            let isDeferredHistory = scope == .window && !fullWindow && !node.inSidebar && !node.inMenu
                && node.role != "AXWindow" && visited > 1 && !children.isEmpty
                && (node.role == "AXWebArea" || children.count >= 24
                    || (node.role == "AXScrollArea" && children.count >= 12))
            if isDeferredHistory {
                for child in children {
                    hStack.append(ScanFrame(el: child, inSidebar: node.inSidebar, history: node.inHistory,
                                            inScrollArea: childInScrollArea, menu: node.inMenu, parentSlot: slotIdx, existingSlot: nil))
                }
            } else {
                var childFrames: [ScanFrame<E>] = []
                childFrames.reserveCapacity(children.count)
                for child in children {
                    let childSlot = slots.count
                    slots.append(ScanSlot<E>())
                    slots[slotIdx].cChildren.append(childSlot)
                    childFrames.append(ScanFrame(el: child, inSidebar: node.inSidebar, history: node.inHistory,
                                                 inScrollArea: childInScrollArea, menu: node.inMenu, parentSlot: slotIdx, existingSlot: childSlot))
                }
                for childFrame in childFrames.reversed() {
                    cStack.append(childFrame)
                }
            }
        }
    } catch ReadFailure.expired {
        tree.timedOut = true
        cClean = false
        cDrained = false
    } catch {
        tree.ioError = true
        cClean = false
        cDrained = false
    }

    // Unselected early-exit: if C confirms another conversation is selected, skip H completely.
    if scope == .window && !targetConvId.isEmpty && cDrained && cClean && !hStack.isEmpty {
        let (_, cNodes) = emitPreorder()
        let cSel = resolveSelection(cNodes, outline: outline, complete: true)
        if case .selected(let selectedId, _) = cSel, selectedId != targetConvId {
            tree.historySkippedUnselected = true
            tree.historyTruncated = true
            tree.truncated = true
            hStack.removeAll(keepingCapacity: false)
        }
    }

    // Lane H: strict right-to-left DFS over deferred history containers (and C overflow tail).
    if scope == .window && cClean && !hStack.isEmpty {
        do {
            while let frame = hStack.popLast() {
                if emitted >= maxElements || visited >= maxVisited {
                    tree.historyTruncated = true
                    tree.truncated = true
                    break
                }
                let currentNow = now()
                if currentNow >= deadline {
                    tree.timedOut = true
                    break
                }
                if currentNow >= hDeadline {
                    tree.historyTruncated = true
                    tree.truncated = true
                    break
                }
                visited += 1
                tree.historyScanned += 1
                var node: NodeInfo
                var children: [E]
                do {
                    (node, children) = try readNode(frame.el, hDeadline)
                } catch ReadFailure.staleElement where visited > 1 {
                    tree.skippedStale = true
                    if frame.inSidebar { tree.sidebarBounded = true }
                    continue
                } catch ReadFailure.expired {
                    if now() >= deadline {
                        tree.timedOut = true
                    } else {
                        tree.historyTruncated = true
                        tree.truncated = true
                    }
                    break
                }
                node.inSidebar = frame.inSidebar || node.ident.hasPrefix("sidebar.") || node.role == "AXOutline"
                node.parent = frame.parentSlot
                guard markMenuScope(&node, insideMenu: frame.menu) else { continue }
                node.inHistory = frame.history || node.role == "AXHeading" || node.role == "AXWebArea"
                    || (!node.inSidebar && (node.role == "AXRow" || node.role == "AXCell"))
                    || node.ident.hasPrefix("message.") || node.ident.hasPrefix("transcript.")
                if scope == .window && node.role == "AXOutline" {
                    let (bounded, didBound) = try readOutline(frame.el, children, hDeadline, &outline, &rowBudget)
                    children = bounded
                    if didBound { tree.sidebarBounded = true }
                }
                let slotIdx: Int
                if let existing = frame.existingSlot {
                    slotIdx = existing
                } else {
                    slotIdx = slots.count
                    slots.append(ScanSlot<E>())
                    if frame.parentSlot >= 0 { slots[frame.parentSlot].hChildrenRev.append(slotIdx) }
                }
                if shouldEmit(node) {
                    slots[slotIdx].element = frame.el
                    slots[slotIdx].node = node
                    emitted += 1
                }
                let hInScrollArea = frame.inScrollArea || node.role == "AXScrollArea"
                for child in children {
                    hStack.append(ScanFrame(el: child, inSidebar: node.inSidebar, history: node.inHistory,
                                            inScrollArea: hInScrollArea, menu: node.inMenu, parentSlot: slotIdx, existingSlot: nil))
                }
            }
        } catch ReadFailure.expired {
            if now() >= deadline {
                tree.timedOut = true
            } else {
                tree.historyTruncated = true
                tree.truncated = true
            }
        } catch {
            tree.ioError = true
        }
    }

    if now() >= deadline { tree.timedOut = true }
    let (finalElements, finalNodes) = emitPreorder()
    tree.elements = finalElements
    tree.nodes = finalNodes
    if scope == .window {
        let selectionReliableBase = tree.complete || (cDrained && cClean && !tree.timedOut && !tree.ioError)
        tree.selection = resolveSelection(tree.nodes, outline: outline, complete: selectionReliableBase)
        projectSelection(tree.selection, onto: &tree.nodes)
        tree.controlsComplete = computeControlsComplete(
            tree.nodes,
            selection: tree.selection,
            cDrained: cDrained,
            cClean: cClean && !tree.timedOut && !tree.ioError,
            historyTruncated: tree.historyTruncated,
            historyScanned: tree.historyScanned,
            historySkippedUnselected: tree.historySkippedUnselected
        )
    }
    return tree
}

func readTree(_ root: AXUIElement, maxElements: Int, deadline: Date, scope: TreeScope = .window,
              targetConvId: String = "", fullWindow: Bool = false) -> LiveTree {
    scanTree(
        root,
        maxElements: maxElements,
        deadline: deadline,
        scope: scope,
        targetConvId: targetConvId,
        fullWindow: fullWindow,
        readNode: { el, dl in
            var (node, children) = try infoAndChildren(el, deadline: dl)
            if scope == .connector {
                if node.role == "AXGroup" || node.role == "AXScrollArea" {
                    node.inSidebar = try checkedAttribute(el, kAXSubroleAttribute, deadline: dl) as? String == "AXSidebar"
                }
                // Built-in rows can have static-text children with the same name as a user connector.
                if node.ident.hasPrefix("tab_stop_item_row_") && node.ident.hasSuffix("_mcp") { children = [] }
            }
            return (node, children)
        },
        readMenuActions: { el, dl in
            try prepareRead(el, deadline: dl)
            var raw: CFArray?
            if AXUIElementCopyActionNames(el, &raw) == .success { return raw as? [String] ?? [] }
            return []
        },
        readOutline: { el, children, dl, outline, budget in
            try collectSelectedRows(el, deadline: dl, evidence: &outline, budget: &budget)
            return boundedOutlineChildren(el, allChildren: children, deadline: dl)
        }
    )
}

func pressError(_ e: AXUIElement) -> AXError { AXUIElementPerformAction(e, kAXPressAction as CFString) }
func press(_ e: AXUIElement) -> Bool { pressError(e) == .success }

// MARK: - Commands

func out(_ obj: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])) ?? Data("{\"ok\":false}".utf8)
    // A stream consumer can stop before our final "end" event.
    try? FileHandle.standardOutput.write(contentsOf: data + Data([10]))
}

func inputActive(within seconds: TimeInterval) -> Bool {
    [CGEventType.keyDown, .leftMouseDown, .rightMouseDown].contains(where: {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) < seconds
    })
}

/// Waits without touching or reading Gemini, so that nothing is held up. Only the time since the last input is looked at.
func inputPause(maxMs: Int, active: () -> Bool = { inputActive(within: 1) },
                now: () -> Date = Date.init, sleep: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)) -> [String: Any] {
    let end = now().addingTimeInterval(Double(min(max(maxMs, 0), 30_000)) / 1000)
    while active() {
        if now() >= end { return ["ok": true, "quiet": false] }
        sleep(0.1)
    }
    return ["ok": true, "quiet": true]
}

// One instance per invocation, shared by navigation, model changes, writes and the entry-point catch.
final class OperationContext {
    var connectorStage: String?
    var uiMutated = false
    var navigationAttempted = false
    var modelSwitchAttempted = false
    var popoverDismissed: Bool?
    var modelSwitched = false
    var folderConnected = false
    var connectedFolder = ""
    var folderState = "unknown"
    var menuClosed: Bool?
    var contextStable: Bool?
    var folderSelectionAttempted = false
    var selectedFolder = ""
    var folderMenuRows = -1 // authorised folders seen in the menu, -1 when it was not opened
    var userWindow: UserWindow?
    var folderMutationAttempted = false
    var pasteAttempted = false
    var pasteState: String?
    var baselineAttachments: Int?
    var baselineAttachmentKeys: [String]?
    var attachmentCount: Int?
    var attachmentKeys: [String]?
    var readComplete: Bool?
    var stillUploading: Bool?
    let folderForegroundSampler = FolderForegroundSampler()
    var folderMenuOpenMs: Int?
    var folderSettleMs: Int?
    var folderItemPressMs: Int?
    var folderRestoreMs: Int?
    var sidebarBefore: [String]?
    var observedModel: String?
    let command: String
    var nonNavigationMutation = false
    var composerCleared = false
    let media: Bool
    let forceNoFallback: Bool
    let deadline: Date

    init(command: String, durationMs: Int = 30_000, skipPrep: Bool = false, glance: Bool = false) {
        self.command = command
        media = command == "prepare" || command == "paste-image" || command == "detach-folder"
            || (command == "send" && skipPrep)
        forceNoFallback = command == "paste-image" || (command == "send" && skipPrep)
        if command == "paste-image" { pasteState = "not-pasted" }
        // Leave time for JSON output before the caller's 40s send / 35s prepare / 15s stop watchdogs.
        let seconds: TimeInterval
        switch command {
        case "send": seconds = 45
        case "prepare", "choose-folder", "prepare-connector": seconds = 28
        case "paste-image": seconds = 32.0
        case "discover": seconds = 9
        case "usage-limits": seconds = 4
        case "space-status": seconds = 3
        case "isolate-space", "recall-space": seconds = 18
        case "observe": seconds = Double(min(max(durationMs, 0), 600_000)) / 1000
        // A look at a parallel task may not hold up anyone who wants to send or stop.
        default: seconds = glance ? 4 : 14
        }
        deadline = Date().addingTimeInterval(seconds)
    }

    deinit {
        folderForegroundSampler.stopAndJoin()
    }

    func beginFolderForeground(hasUserWindow: Bool? = nil, gemini: pid_t? = nil) {
        let hasUser = hasUserWindow ?? (userWindow != nil)
        let probe: (() -> Bool?)? = gemini.map { targetPid in { topWindow().map { $0.pid == targetPid } } }
        folderForegroundSampler.start(hasUserWindow: hasUser, intervalMs: 20, probeFront: probe)
    }

    func sampleFolderForeground(gemini: pid_t) {
        guard folderForegroundSampler.snapshot.active else { return }
        let isFront = topWindow().map { $0.pid == gemini }
        folderForegroundSampler.sampleNow(geminiFront: isFront)
    }

    func finishFolderForeground() {
        _ = folderForegroundSampler.stopAndJoin()
    }

    /// Every new task switches its blank page to Task mode. Like the way there, that can simply be done again.
    func markTaskSwitch() {
        uiMutated = true
        if media { navigationAttempted = true } else { nonNavigationMutation = true }
    }

    func inputBusyRetrySafe(_ fields: [String: Any]) -> Bool {
        guard command == "prepare", fields["stage"] as? String == "prepare",
              fields["code"] as? String == "input-busy", fields["phase"] as? String == "before-send",
              fields["textWritten"] as? Bool != true, fields["submitted"] as? Bool != true,
              fields["submissionUnconfirmed"] as? Bool != true, fields["pressReported"] == nil,
              (fields["sendState"] as? String ?? "not-sent") == "not-sent" else { return false }
        return (!uiMutated || navigationAttempted) && !nonNavigationMutation && !modelSwitchAttempted
            && !pasteAttempted && !folderMutationAttempted && !folderSelectionAttempted && !folderConnected
            && menuClosed == true && readComplete == true && attachmentCount == 0 && stillUploading == false
    }

    func navigationOnlyMutation(_ fields: [String: Any]) -> Bool {
        guard command == "prepare", fields["stage"] as? String == "prepare",
              fields["phase"] as? String == "before-send",
              fields["textWritten"] as? Bool != true, fields["submitted"] as? Bool != true,
              fields["submissionUnconfirmed"] as? Bool != true, fields["pressReported"] == nil,
              (fields["sendState"] as? String ?? "not-sent") == "not-sent" else { return false }
        return uiMutated && navigationAttempted && !nonNavigationMutation && !composerCleared
            && !modelSwitchAttempted && !pasteAttempted && !folderMutationAttempted
            && !folderSelectionAttempted && !folderConnected
            && fields["popoverDismissed"] as? Bool != false
            && fields["menuClosed"] as? Bool != false
    }

    func addEvidence(to fields: inout [String: Any]) {
        if let connectorStage { fields["stage"] = connectorStage }
        fields["baselineAttachments"] = baselineAttachments
        fields["attachmentCount"] = attachmentCount
        fields["readComplete"] = readComplete
        fields["stillUploading"] = stillUploading
        fields["navigationAttempted"] = navigationAttempted
        fields["modelSwitchAttempted"] = modelSwitchAttempted
        if command == "prepare" { fields["stage"] = command }
        fields["inputBusyRetrySafe"] = inputBusyRetrySafe(fields)
        fields["navigationOnlyMutation"] = navigationOnlyMutation(fields)
        let fg = folderForegroundSampler.stopAndJoin()
        guard media else { return }
        if forceNoFallback { fields["fallbackSafe"] = false }
        fields["folderConnected"] = folderConnected
        fields["connectedFolder"] = connectedFolder
        fields["folderState"] = folderState
        fields["menuClosed"] = menuClosed
        fields["contextStable"] = contextStable
        fields["folderSelectionAttempted"] = folderSelectionAttempted
        fields["selectedFolder"] = selectedFolder
        fields["folderMenuRows"] = folderMenuRows
        fields["folderMutationAttempted"] = folderMutationAttempted
        fields["pasteAttempted"] = pasteAttempted
        fields["pasteState"] = pasteState
        fields["baselineAttachmentKeys"] = baselineAttachmentKeys
        fields["attachmentKeys"] = attachmentKeys
        fields["folderForegroundMs"] = fg.totalMs
        fields["folderSampleCount"] = fg.sampleCount
        fields["folderMeasurementAvailable"] = fg.measurementAvailable
        if let folderMenuOpenMs { fields["folderMenuOpenMs"] = folderMenuOpenMs }
        if let folderSettleMs { fields["folderSettleMs"] = folderSettleMs }
        if let folderItemPressMs { fields["folderItemPressMs"] = folderItemPressMs }
        if let folderRestoreMs { fields["folderRestoreMs"] = folderRestoreMs }
        if let sidebarBefore {
            let atSend = fields["sidebarBefore"] as? [String] ?? []
            fields["sidebarBefore"] = atSend.isEmpty ? sidebarBefore : Array(Set(sidebarBefore + atSend))
        }
        if let observedModel {
            fields["currentModel"] = observedModel
            fields["actualModelLabel"] = observedModel
        }
        if pasteAttempted && pasteState != "confirmed" { fields["phase"] = "after-paste" }
    }

    func success(_ fields: [String: Any]) -> [String: Any] {
        var result = fields
        result["ok"] = true
        result["navigated"] = navigationAttempted
        result["uiMutated"] = uiMutated
        addEvidence(to: &result)
        if uiMutated { result["fallbackSafe"] = false }
        if let popoverDismissed { result["popoverDismissed"] = popoverDismissed }
        return result
    }

    func failure(_ code: String, _ msg: String, phase: String = "before-send", fallbackAllowed: Bool = false,
                 extra: [String: Any] = [:]) -> [String: Any] {
        var fields = extra
        fields["fallbackSafe"] = fallbackAllowed
        return fail(code, msg, phase: phase, ctx: self, extra: fields)
    }

    func poll(_ timeout: TimeInterval, every: TimeInterval = 0.15, _ f: (Date) -> Bool) -> Bool {
        let end = min(deadline, Date().addingTimeInterval(timeout))
        while Date() < end {
            if f(end) { return Date() <= end }
            let remaining = end.timeIntervalSinceNow
            if remaining > 0 { Thread.sleep(forTimeInterval: min(every, remaining)) }
        }
        return false
    }
}

func fail(_ code: String, _ msg: String, phase: String = "before-send", ctx: OperationContext? = nil,
          extra: [String: Any] = [:]) -> [String: Any] {
    var r = extra
    r["ok"] = false
    r["code"] = code
    r["error"] = msg
    r["phase"] = phase
    if code == spaceUnreachable || code == incompleteInventory {
        r["submitted"] = false
        r["fallbackSafe"] = false
        r["discoveryComplete"] = false
        if code == spaceUnreachable { r["recovery"] = "activate-main-window" }
    }
    if let ctx {
        ctx.addEvidence(to: &r)
        if let dismissed = ctx.popoverDismissed { r["popoverDismissed"] = dismissed }
    }
    let mutated = ctx?.uiMutated == true || r["uiMutated"] as? Bool == true
        || r["navigationAttempted"] as? Bool == true || r["modelSwitchAttempted"] as? Bool == true
    r["uiMutated"] = mutated
    // A receipt can never be both "safe to retry elsewhere" and "something may have been mutated/written/sent".
    if phase != "before-send" || mutated || (r["textWritten"] as? Bool) == true || (r["submitted"] as? Bool) == true
        || (r["submissionUnconfirmed"] as? Bool) == true || (r["sendState"] as? String).map({ $0 != "not-sent" }) == true
        || r["pressReported"] != nil || (r["clickedStop"] as? Bool) == true {
        r["fallbackSafe"] = false
    }
    return r
}

private let usagePages: Set<String> = ["usage limits", "使用限额", "使用限制", "使用量限制", "用量限制", "用量上限",
                                      "使用上限", "使用量上限", "使用額度", "使用限額", "用量限額"]
private let reloadLabels: Set<String> = ["reload", "刷新", "重新加载", "重新載入"]

enum UsageAction { case open, missing, busy, fresh, select, reload }

func usageAction(present: Bool, inUse: Bool, onPage: Bool, allowOpen: Bool, fresh: Bool) -> UsageAction {
    if !present { return allowOpen ? .open : .missing }
    if inUse && !onPage { return .busy }
    if fresh { return .fresh }
    return onPage ? .reload : .select
}

/// Gemini comes forward when its settings open, and ignores requests to minimize them. So the window stays open
/// behind the chat, where it can be read without a further change of focus.
private func openSettings(_ app: NSRunningApplication, ctx: OperationContext) -> AXUIElement? {
    let pid = app.processIdentifier
    func item(_ el: AXUIElement, depth: Int) -> AXUIElement? {
        guard depth <= 4, prepareAX(el, until: ctx.deadline) else { return nil }
        if attr(el, kAXRoleAttribute) as? String == "AXMenuItem" {
            return attr(el, "AXMenuItemCmdChar") as? String == "," ? el : nil
        }
        for child in attr(el, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            if let found = item(child, depth: depth + 1) { return found }
        }
        return nil
    }
    let root = AXUIElementCreateApplication(pid)
    guard prepareAX(root, until: ctx.deadline), let bar = attr(root, kAXMenuBarAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID(),
          let settings = item(bar as! AXUIElement, depth: 0), ctx.deadline.timeIntervalSinceNow > 1.5 else { return nil }
    ctx.rememberUserWindow(besides: pid)
    _ = press(settings)
    var window: AXUIElement?
    _ = ctx.poll(1.6, every: 0.04) { end in
        window = geminiInventory(pid, deadline: end, probeOnly: true).settings
        return window != nil
    }
    // giveFrontBack leaves an active Gemini alone. Here only the press above can have activated it.
    // It is still coming forward at this point, so once is not enough.
    if let user = ctx.userWindow {
        ctx.userWindow = nil
        var settled = 0
        _ = ctx.poll(1.6, every: 0.1) { _ in
            if userInteractedSince(user.inputBaseline) || processStartUs(user.pid) != user.startUs { return true }
            settled = topWindow()?.number == user.number && !app.isActive ? settled + 1 : 0
            if settled == 0 {
                _ = AXUIElementPerformAction(user.element, kAXRaiseAction as CFString)
                _ = NSRunningApplication(processIdentifier: user.pid)?.activate(options: [])
            }
            // The run loop brings isActive up to date.
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
            return settled == 3
        }
    }
    return window
}

/// The value of TZ in an argument block as KERN_PROCARGS2 gives it: count, path, padding, arguments, environment.
func timeZoneVariable(_ block: [UInt8]) -> String? {
    guard block.count > 4 else { return nil }
    let count = block.withUnsafeBytes { Int($0.load(as: Int32.self)) }
    let parts = block.dropFirst(4).split(separator: 0, omittingEmptySubsequences: true).dropFirst(1 + max(0, count))
    let found = parts.first { $0.starts(with: Array("TZ=".utf8)) }.map { String(decoding: $0.dropFirst(3), as: UTF8.self) }
    return found.map { $0.hasPrefix(":") ? String($0.dropFirst()) : $0 }
}

/// The zone Gemini shows its times in: its own, if it was started with one, otherwise that of the system.
/// Ours may differ, because a service inherits the environment of whatever started it.
func shownTimeZone(_ pid: pid_t) -> String {
    var mib = [CTL_KERN, KERN_PROCARGS2, pid], size = 0
    if sysctl(&mib, 3, nil, &size, nil, 0) == 0 {
        var block = [UInt8](repeating: 0, count: size)
        if sysctl(&mib, 3, &block, &size, nil, 0) == 0, let own = timeZoneVariable(Array(block.prefix(size))), !own.isEmpty { return own }
    }
    let link = (try? FileManager.default.destinationOfSymbolicLink(atPath: "/etc/localtime")) ?? ""
    return link.components(separatedBy: "zoneinfo/").dropFirst().last ?? ""
}

func usageLimits(_ args: [String: Any], ctx: OperationContext) -> [String: Any] {
    var result = readUsageLimits(args, ctx: ctx)
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS")
    if apps.count == 1 { result["timeZone"] = shownTimeZone(apps[0].processIdentifier) }
    return result
}

private func readUsageLimits(_ args: [String: Any], ctx: OperationContext) -> [String: Any] {
    func skip(_ code: String) -> [String: Any] { ["ok": true, "skipped": true, "code": code] }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").filter { !$0.isTerminated }
    guard apps.count == 1, let app = apps.first else { return skip("gemini-not-running") }
    guard AXIsProcessTrusted(), sessionBlockCode(readSessionState()) == nil else { return skip("gemini-unavailable") }
    let inventory = geminiInventory(app.processIdentifier, deadline: ctx.deadline)
    let existing = inventory.settings
    func onPage(_ w: AXUIElement) -> Bool { usagePages.contains((attr(w, kAXTitleAttribute) as? String ?? "").lowercased()) }
    let action = usageAction(present: existing != nil, inUse: app.isActive,
                             onPage: existing.map(onPage) ?? false, allowOpen: args["allowOpen"] as? Bool == true,
                             fresh: args["fresh"] as? Bool == true)
    let window: AXUIElement
    switch action {
    case .missing: return skip("settings-closed")
    case .busy: return skip("settings-in-use")
    case .fresh: return skip("quota-fresh")
    case .open:
        guard inventory.complete, !inventory.blocked, !inventory.settingsUncertain,
              inventory.errors[kAXWindowsAttribute] == .success else { return skip("gemini-busy") }
        guard let opened = openSettings(app, ctx: ctx)
            else { return ctx.failure("settings-open-failed", "Settings did not open") }
        window = opened
    case .select, .reload:
        guard let existing else { return skip("settings-closed") }
        window = existing
    }
    func page() -> LiveTree { readTree(window, maxElements: 400, deadline: ctx.deadline, fullWindow: true) }
    if !onPage(window) {
        let tree = page()
        guard let index = tree.first({ $0.role == "AXOutline" }) else { return skip("usage-unavailable") }
        let outline = tree.elements[index]
        let rows = attr(outline, kAXChildrenAttribute) as? [AXUIElement] ?? []
        guard let row = rows.first(where: { row in
            guard prepareAX(row, until: ctx.deadline), attr(row, kAXRoleAttribute) as? String == "AXRow" else { return false }
            return readTree(row, maxElements: 32, deadline: ctx.deadline).nodes.contains { usagePages.contains($0.desc.lowercased()) }
        }) else { return skip("usage-unavailable") }
        guard prepareAX(outline, until: ctx.deadline) else { return skip("usage-unavailable") }
        guard AXUIElementSetAttributeValue(outline, kAXSelectedRowsAttribute as CFString, [row] as CFArray) == .success,
              ctx.poll(0.8, every: 0.08, { _ in onPage(window) }) else { return skip("usage-unavailable") }
    }
    var texts: [String] = []
    var reloaded = false
    _ = ctx.poll(2.6, every: 0.12) { _ in
        guard onPage(window) else { return true }
        let tree = page()
        // The toolbar wraps the button in another of the same name that ignores the press.
        if !reloaded, let index = tree.nodes.lastIndex(where: { $0.role == "AXButton" && reloadLabels.contains($0.desc.lowercased()) }),
           prepareAX(tree.elements[index], until: ctx.deadline), press(tree.elements[index]) {
            reloaded = true
            Thread.sleep(forTimeInterval: min(1.0, max(0, ctx.deadline.timeIntervalSinceNow - 0.3)))
            return false
        }
        texts = tree.nodes.filter { $0.role == "AXStaticText" && !$0.inSidebar }.map(\.value)
        return texts.count >= 6
    }
    guard onPage(window) else { return skip("settings-in-use") }
    return ["ok": true, "texts": texts]
}

func discover(_ ctx: OperationContext) -> [String: Any] {
    guard AXIsProcessTrusted() else {
        return fail("ax-not-trusted", "Accessibility permission is not granted to this helper",
                    ctx: ctx, extra: ["fallbackSafe": true])
    }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS")
        .filter { !$0.isTerminated }
    guard !apps.isEmpty else {
        return ctx.failure("gemini-not-running", "Gemini is not running", fallbackAllowed: true,
                           extra: ["candidates": [], "windowCount": 0, "appCount": 0, "apps": [],
                                   "discoveryComplete": true, "timedOut": false])
    }
    func read(_ element: AXUIElement, _ key: String) -> AnyObject? {
        try? checkedAttribute(element, key, deadline: ctx.deadline)
    }
    var candidates: [[String: Any]] = []
    var appInfos: [[String: Any]] = []
    var tooltipSeen = false
    var appBlocked = false
    var discoveryComplete = true
    var timedOut = false
    for app in apps {
        let pid = app.processIdentifier
        let startUs = processStartUs(pid)
        let inventory: GeminiInventory
        do {
            inventory = try verifiedInventory(pid, deadline: ctx.deadline, allowInitializing: apps.count == 1)
            if inventory.windows.isEmpty {
                guard let startUs, processStartUs(pid) == startUs else {
                    return ctx.failure(incompleteInventory, "Gemini process changed during discovery")
                }
                return ctx.failure(incompleteInventory, "Gemini has no window yet",
                                   extra: ["initializing": true, "pid": Int(pid), "startUs": Int64(startUs)])
            }
        } catch DriverError.code(let code, let message, let extra) {
            return ctx.failure(code, message, extra: extra)
        } catch { return ctx.failure(incompleteInventory, "AX inventory failed") }
        let mainWin = inventory.main
        let focusedWin = inventory.focused
        let windows = inventory.windows
        tooltipSeen = tooltipSeen || inventory.tooltipSeen
        let windowsReadOk = inventory.complete
        if inventory.blocked { appBlocked = true }
        var appInfo: [String: Any] = [
            "pid": Int(pid),
            "windowCount": windows.count,
            "windowsReadOk": windowsReadOk
        ]
        if let startUs { appInfo["startUs"] = Int64(startUs) }
        appInfos.append(appInfo)
        guard windowsReadOk else { continue }
        for (index, w) in windows.enumerated() {
            guard prepareAX(w, until: ctx.deadline) else {
                if Date() >= ctx.deadline { timedOut = true; discoveryComplete = false }
                continue
            }
            var wid: CGWindowID = 0
            guard let fn = getWindowFn, fn(w, &wid) == .success, wid > 0 else {
                return ctx.failure(incompleteInventory, "Cannot verify Gemini window ID")
            }
            let (width, height) = windowSize(read(w, kAXSizeAttribute))
            let title = read(w, kAXTitleAttribute) as? String ?? ""
            let subrole = read(w, kAXSubroleAttribute) as? String ?? ""
            if isTooltip(subrole) { tooltipSeen = true; continue }
            let minimized = inventory.minimized[index]
            if minimized == nil { discoveryComplete = false }
            let isMain = read(w, kAXMainAttribute) as? Bool == true || (mainWin.map { CFEqual(w, $0) } ?? false)
            let isFocused = read(w, kAXFocusedAttribute) as? Bool == true || (focusedWin.map { CFEqual(w, $0) } ?? false)
            var tree = readTree(w, maxElements: 300, deadline: min(ctx.deadline, Date().addingTimeInterval(1.5)))
            if tree.needsCustomizeRescan && windows.count == 1 && !inventory.blocked {
                tree = readTree(w, maxElements: 4000, deadline: min(ctx.deadline, Date().addingTimeInterval(4)), fullWindow: true)
            }
            let hasComposer = tree.nodes.contains(where: isMainInputControl)
            let hasSidebar = hasSidebarNode(tree.nodes)
            let authSeen = isAuthScreen(tree.nodes, hasComposer: hasComposer)
            let connectorPageSeen = !hasComposer && hasCustomizeMarker(tree.nodes)
            var candidate: [String: Any] = [
                "pid": Int(pid),
                "windowId": Int(wid),
                "title": title,
                "width": width,
                "height": height,
                "subrole": subrole,
                "minimized": minimized as Any? ?? NSNull(),
                "main": isMain,
                "focused": isFocused,
                "hasComposer": hasComposer,
                "authSeen": authSeen,
                "connectorPageSeen": connectorPageSeen,
                "safeCustomizePage": connectorPageSeen && isSafeCustomizePage(tree),
                "hasSidebar": hasSidebar
            ]
            if let startUs { candidate["startUs"] = Int64(startUs) }
            candidates.append(candidate)
        }
    }
    if Date() >= ctx.deadline {
        timedOut = true
        discoveryComplete = false
    }
    return [
        "ok": true,
        "candidates": candidates,
        "windowCount": candidates.count,
        "tooltipSeen": tooltipSeen,
        "blocked": appBlocked,
        "appCount": apps.count,
        "apps": appInfos,
        "discoveryComplete": discoveryComplete,
        "timedOut": timedOut
    ]
}

struct DriverWindow {
    let pid: pid_t
    let root: AXUIElement
    let windowId: UInt32
    let startUs: UInt64?
    let maxElements: Int
    let deadline: Date

    init(_ args: [String: Any], ctx: OperationContext, defaultMaxElements: Int = 2400) throws {
        guard let pid = pid_t(exactly: args["pid"] as? Int ?? 0), pid > 0,
              let wid = UInt32(exactly: args["windowId"] as? Int ?? 0), wid > 0 else {
            throw DriverError.code("gemini-window-not-found", "Invalid target")
        }
        self.pid = pid
        windowId = wid
        startUs = processStartUs(pid)
        root = try findWindow(pid: pid, windowId: wid, expectedStartUs: parseExpectedStartUs(args), exact: ctx.media || args["exactStartUs"] as? Bool == true, deadline: ctx.deadline)
        maxElements = clampedMaxElements(args["maxElements"] as? Int ?? defaultMaxElements)
        deadline = ctx.deadline
    }

    func sameWindow() -> Bool {
        var id: CGWindowID = 0
        var currentPid: pid_t = 0
        return AXUIElementGetPid(root, &currentPid) == .success && currentPid == pid
            && startUs != nil && processStartUs(pid) == startUs && prepareAX(root, until: deadline)
            && getWindowFn?(root, &id) == .success && id == windowId
    }

    func canLeaveCustomize(_ tree: LiveTree) -> Bool {
        isSafeCustomizePage(tree) && singleUnblockedWindow()
    }

    func singleUnblockedWindow() -> Bool {
        guard sameWindow(), let inv = try? verifiedInventory(pid, deadline: deadline, checkSheets: true),
              inv.complete, !inv.blocked, inv.windows.count == 1, inv.minimized.first == false,
              CFEqual(inv.windows[0], root) else { return false }
        return true
    }

    func requireInteractive(checkSession: Bool = true) throws {
        if let code = sessionBlockCode(readSessionState(), checkSession: checkSession) {
            throw DriverError.code(code, "macOS session unavailable")
        }
        guard sameWindow() else { throw DriverError.code("window-identity-mismatch", "Window identity changed") }
        if isTooltip(attr(root, kAXSubroleAttribute) as? String ?? "") {
            throw DriverError.code("gemini-window-not-found", "Tooltip is not a chat window")
        }
        // A separate permission dialog is outside the chat window's AX subtree.
        let dialogCap = min(deadline, Date().addingTimeInterval(0.8))
        do {
            let windows = try verifiedInventory(pid, deadline: dialogCap).windows
            for other in windows where !CFEqual(other, root) && Date() < dialogCap && prepareAX(other, until: dialogCap) {
                let subrole = attr(other, kAXSubroleAttribute) as? String ?? ""
                let ident = attr(other, kAXIdentifierAttribute) as? String ?? ""
                guard ["axdialog", "axsystemdialog"].contains(subrole.lowercased()), ident != "open-panel" else { continue }
                let dialog = readTree(other, maxElements: 120, deadline: dialogCap)
                if isBlockingDialogWindow(subrole: subrole, ident: ident, nodes: dialog.nodes) {
                    throw DriverError.code("approval-pending", "A dialog waits for the user")
                }
            }
        }
        let (width, height) = windowSize(attr(root, kAXSizeAttribute))
        let minimized = attr(root, kAXMinimizedAttribute) as? Bool
        // Stage Manager scales visible CGWindow bounds to a ~95×134 strip thumbnail while preserving
        // the full logical AX window size and full background AX interactivity. Gate on logical AX
        // dimensions + minimized state so genuine minimized/collapsed windows stay blocked without
        // breaking background AX dispatch when Stage Manager is enabled.
        guard interactiveWindow(width, height, minimized) else {
            throw DriverError.code("window-thumbnail", "请手动还原 Gemini 主窗口后重试。")
        }
    }

    func read(until end: Date = .distantFuture, beforeSend: Bool = true, targetConvId: String = "",
              allowControlsComplete: Bool = false) -> LiveTree {
        let cap = min(deadline, end)
        func scan(fullWindow: Bool = false) -> LiveTree {
            readTree(root, maxElements: fullWindow ? 4000 : maxElements, deadline: min(cap, Date().addingTimeInterval(4)),
                     targetConvId: targetConvId, fullWindow: fullWindow)
        }
        var tree = scan()
        if beforeSend {
            for delay in [0.08, 0.18] {
                let acceptableTruncated = allowControlsComplete && tree.truncated && tree.controlsComplete
                    && !tree.timedOut && !tree.ioError
                // Large connector lists look like chat history. Retry from the root with the
                // full window budget, without deferral or the unselected-history shortcut.
                let retryCustomize = tree.needsCustomizeRescan
                guard retryCustomize || tree.ioError || tree.timedOut || (tree.truncated && !acceptableTruncated),
                      cap.timeIntervalSinceNow > delay + 0.25 else { break }
                Thread.sleep(forTimeInterval: delay)
                guard Date() < cap else { break }
                tree = scan(fullWindow: retryCustomize)
            }
        }
        return tree
    }
}

/// What a task needs to find in the window. Looked at after an update of Gemini, never used to act.
/// The send button is left out: Gemini shows it only once something is typed.
func recognizedControls(_ nodes: [NodeInfo]) -> [String: Bool] {
    ["composer": nodes.contains { isComposer($0, mode: "reply") }, "model": currentModel(nodes) != nil,
     // With the sidebar put away there is no button to recognize, which says nothing about this version.
     "newChat": nodes.contains(where: isNewChatButton) || collapsedSidebarToggle(nodes) != nil]
}

func snapshotFields(_ t: LiveTree) -> [String: Any] {
    let composer = t.first { isComposer($0, mode: "reply") }
    var fields: [String: Any] = [
        "ok": true, "md": t.markdown, "timedOut": t.timedOut, "truncated": t.truncated,
        "historyTruncated": t.historyTruncated, "controlsComplete": t.controlsComplete,
        "sidebarBounded": t.sidebarBounded,
        "ioError": t.ioError, "complete": t.complete, "selectedConvId": t.selection.id ?? "",
        "selectionState": t.selection.name, "hasStop": t.first(isStopButton) != nil,
        "draftLength": composer.map { draftText(t.nodes[$0]).count } ?? -1,
        "stillUploading": detectUploadBusy(in: t.nodes), "approvalPending": awaitsApproval(t.nodes),
        "attachments": attachmentChipIndices(in: t.nodes).count, "folders": t.nodes.filter(isFolderChip).count,
        "newChat": isNewChatWindow(t.nodes), "leaveBlocked": leaveGuard(t.nodes) ?? "",
        "controls": recognizedControls(t.nodes), "chatPage": composer != nil || !hasCustomizeMarker(t.nodes),
        "safeCustomizePage": isSafeCustomizePage(t)
    ]
    switch t.selection {
    case .selected(_, let source): fields["selectionSource"] = source.rawValue
    case .conflict(let reason), .unknown(let reason): fields["selectionReason"] = reason
    case .none: break
    }
    return fields
}

func resolveComposer(_ tree: LiveTree, mode: String, allowControlsComplete: Bool = false) -> String? {
    guard tree.complete || (allowControlsComplete && tree.controlsComplete) else { return "tree-incomplete" }
    let areas = tree.nodes.filter { $0.role == "AXTextArea" && !$0.inHistory && !$0.inSidebar }
    guard let area = areas.first else { return "composer-not-mounted" }
    guard areas.count == 1 else { return "composer-ambiguous" }
    guard isComposer(area, mode: "reply"), draftText(area).isEmpty else { return "composer-draft-or-unknown" }
    return isComposer(area, mode: mode, in: tree.nodes) ? nil : "composer-wrong-mode"
}

func canNavigate(_ t: LiveTree, deadline: Date, allowControlsComplete: Bool = false) -> Bool {
    let inputs = t.nodes.indices.filter { isComposer(t.nodes[$0], mode: "reply") }
    guard resolveComposer(t, mode: "reply", allowControlsComplete: allowControlsComplete) == nil, inputs.count == 1 else { return false }
    let composer = t.elements[inputs[0]]
    return prepareAX(composer, until: deadline) && (attr(composer, kAXValueAttribute) as? String) == ""
}

func axFrame(_ e: AXUIElement) -> CGRect {
    var point = CGPoint.zero, size = CGSize.zero
    if let v = attr(e, kAXPositionAttribute), CFGetTypeID(v) == AXValueGetTypeID() { AXValueGetValue(v as! AXValue, .cgPoint, &point) }
    if let v = attr(e, kAXSizeAttribute), CFGetTypeID(v) == AXValueGetTypeID() { AXValueGetValue(v as! AXValue, .cgSize, &size) }
    return CGRect(origin: point, size: size)
}

/// Scroll position (0...1) that centres a row, from the current one. Row positions move with the content.
func scrollValue(current: Double, rowMid: Double, viewMid: Double, contentHeight: Double, viewHeight: Double) -> Double? {
    let range = contentHeight - viewHeight
    guard range > 1 else { return nil }
    return min(1, max(0, current + (rowMid - viewMid) / range))
}

// Once the user takes over, even the deferred restoration must leave the scrollbar alone.
final class SidebarScrollGuard {
    private let active: () -> Bool
    private(set) var interrupted = false

    init(active: @escaping () -> Bool) { self.active = active }

    func permitsWrite() -> Bool {
        if active() { interrupted = true }
        return !interrupted
    }

    func write(_ action: () -> Bool) -> Bool { permitsWrite() && action() }
}

/// The sidebar only builds the rows on screen, and long lists are read in part. A row further away is
/// either missing or listed without a frame, and pressing it does nothing. Scrolls it into view and
/// re-reads the tree. Returns how to put the list back, or nil when nothing moved.
func revealSidebarRow(_ w: DriverWindow, tree t: inout LiveTree, target: FocusTarget, allowControlsComplete: Bool,
                      otherTitles: inout Set<String>, scroll: SidebarScrollGuard, ctx: OperationContext) -> (() -> Void)? {
    var restore: (() -> Void)?
    var fromTop = false
    var found: (bar: AXUIElement, position: Double)?
    for _ in 0..<24 {
        guard scroll.permitsWrite() else { return restore }
        let hit = target.rows(t.nodes).first
        let visible = hit.map { axFrame(t.elements[$0]).height >= 1 } == true
        if visible && (!target.needsUniqueTitle() || restore == nil || !t.sidebarBounded) { break }
        // In a virtualized list a namesake can be on either side of the offscreen
        // target. Remember its position and finish the bounded search before pressing.
        let i = visible || found != nil ? nil : hit
        guard ctx.deadline.timeIntervalSinceNow > 4, i != nil || t.sidebarBounded,
              let anchor = i ?? t.nodes.lastIndex(where: isConversationButton) else { break }
        // Nodes are in preorder, so the closest preceding container of each kind is an ancestor.
        func enclosing(_ role: String) -> AXUIElement? {
            t.nodes[..<anchor].lastIndex { $0.role == role }.map { t.elements[$0] }
        }
        guard let row = enclosing("AXRow"), let outline = enclosing("AXOutline"), let area = enclosing("AXScrollArea"),
              prepareAX(outline, until: ctx.deadline), prepareAX(area, until: ctx.deadline),
              let raw = attr(area, kAXVerticalScrollBarAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        let bar = raw as! AXUIElement
        guard prepareAX(bar, until: ctx.deadline),
              let current = (attr(bar, kAXValueAttribute) as? NSNumber)?.doubleValue else { break }
        if visible && found == nil { found = (bar, current) }
        if current <= 0.001 { fromTop = true }
        for node in t.nodes where isConversationButton(node) && node.ident != conversationPrefix + target.convId {
            otherTitles.insert(stripSidebarStatus(node.label))
        }
        if target.ambiguous(t.nodes, otherTitles: otherTitles) { break }
        let rows = (attr(outline, kAXRowsAttribute) as? [AXUIElement]) ?? []
        guard let top = rows.lazy.map(axFrame).first(where: { $0.height > 0 })?.minY,
              let bottom = rows.reversed().lazy.map(axFrame).first(where: { $0.height > 0 })?.maxY else { break }
        let view = axFrame(area)
        // Without a listed row, look one screen further down.
        let rowMid = i == nil ? view.midY + view.height * 0.9 : axFrame(row).midY
        guard i == nil || axFrame(row).height > 0,
              var value = scrollValue(current: current, rowMid: rowMid, viewMid: view.midY,
                                      contentHeight: bottom - top, viewHeight: view.height) else { break }
        if i == nil, abs(value - current) <= 0.001, !fromTop {
            // The user had scrolled past it. Look once more from the top.
            fromTop = true
            value = 0
        }
        guard abs(value - current) > 0.001 else { break }
        if restore == nil {
            restore = {
                if !prepareAX(bar, until: ctx.deadline)
                    || !scroll.write({ AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: current)) == .success }) {
                    ctx.uiMutated = true
                    ctx.nonNavigationMutation = true
                }
            }
        }
        guard scroll.write({ AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: value)) == .success }) else { break }
        Thread.sleep(forTimeInterval: 0.25)
        t = w.read(targetConvId: target.convId, allowControlsComplete: allowControlsComplete)
        guard t.complete || (allowControlsComplete && t.controlsComplete) else { break }
    }
    if let found, t.complete || (allowControlsComplete && t.controlsComplete),
       target.rows(t.nodes).first.map({ axFrame(t.elements[$0]).height < 1 }) ?? true {
        guard prepareAX(found.bar, until: ctx.deadline),
              scroll.write({ AXUIElementSetAttributeValue(found.bar, kAXValueAttribute as CFString, NSNumber(value: found.position)) == .success }) else {
            t.ioError = true
            return restore
        }
        Thread.sleep(forTimeInterval: 0.25)
        t = w.read(targetConvId: target.convId, allowControlsComplete: allowControlsComplete)
    }
    return restore
}

extension OperationContext {
    /// Conversations can only be told apart by their sidebar rows, so a task opens the sidebar and leaves it open.
    /// Changes nothing else in the window. When it does not open, the callers refuse as before.
    func openSidebar(_ w: DriverWindow, tree t: inout LiveTree, targetConvId: String = "", allowControlsComplete: Bool = false) {
        guard !awaitsApproval(t.nodes), let i = collapsedSidebarToggle(t.nodes) else { return }
        if hasCustomizeMarker(t.nodes) && !w.canLeaveCustomize(t) { return }
        guard prepareAX(t.elements[i], until: deadline) else { return }
        if command == "prepare" {
            navigationAttempted = true
            uiMutated = true
        }
        guard press(t.elements[i]) else { return }
        _ = poll(3) { end in
            let now = w.read(until: end, targetConvId: targetConvId, allowControlsComplete: allowControlsComplete)
            guard now.complete || (allowControlsComplete && now.controlsComplete), collapsedSidebarToggle(now.nodes) == nil else { return false }
            t = now
            return true
        }
    }
}

// AXPress can report failure even when SwiftUI accepts the click. Only a verified
// destination ends the wait, and only a fresh, unchanged source permits a second press.
func executeFocusPressFlow(
    initialSelection: SelectionState, fromCustomize: Bool, target: FocusTarget,
    otherTitles: Set<String>, allowControlsComplete: Bool,
    pressFirst: () -> Bool, pollAfterPress: (TimeInterval, (LiveTree) -> Bool) -> Bool,
    refreshTree: () -> LiveTree, canLeave: () -> Bool, attemptSecond: (Int) -> Bool
) -> Bool {
    func usable(_ tree: LiveTree) -> Bool {
        tree.complete || (allowControlsComplete && tree.controlsComplete)
    }
    func confirmed(_ tree: LiveTree) -> Bool {
        usable(tree) && !target.ambiguous(tree.nodes, otherTitles: otherTitles)
            && confirmFocusGate(tree.nodes, selection: tree.selection, target: target)
    }
    _ = pressFirst()
    if pollAfterPress(3, confirmed) { return true }
    let fresh = refreshTree()
    if confirmed(fresh) { return true }
    guard usable(fresh), !fresh.skippedStale, fresh.selection.reliable, fresh.selection == initialSelection,
          hasCustomizeMarker(fresh.nodes) == fromCustomize,
          !target.ambiguous(fresh.nodes, otherTitles: otherTitles),
          fresh.menus.isEmpty, !fresh.nodes.contains(where: { blockingWindow($0.role, "", $0.ident) || isStopButton($0) }),
          !isAuthScreen(fresh.nodes, hasComposer: false),
          fromCustomize ? isSafeCustomizePage(fresh) : !hasPendingApproval(fresh.nodes),
          canLeave() else { return false }
    let hits = target.rows(fresh.nodes)
    guard hits.count == 1, let idx = hits.first, fresh.nodes[idx].enabled, attemptSecond(idx) else { return false }
    return pollAfterPress(2.5, confirmed)
}

func focusConversation(_ w: DriverWindow, tree t: inout LiveTree, target: FocusTarget, allowFocus: Bool,
                       onlyWhenBackground: Bool = false, allowControlsComplete: Bool = false,
                       ctx: OperationContext) -> [String: Any]? {
    guard t.complete || (allowControlsComplete && t.controlsComplete) else {
        return ctx.failure("tree-incomplete", "Incomplete AX tree", fallbackAllowed: true, extra: ["reason": treeReason(t)])
    }
    guard conversationID(conversationPrefix + target.convId) != nil else {
        return ctx.failure("conversation-not-selected", "Missing or invalid conversation ID")
    }
    if allowFocus && !(onlyWhenBackground && NSRunningApplication(processIdentifier: w.pid)?.isActive == true) {
        ctx.openSidebar(w, tree: &t, targetConvId: target.convId, allowControlsComplete: allowControlsComplete)
    }
    if target.ambiguous(t.nodes) { return ctx.failure("conversation-ambiguous", "Duplicate target rows") }
    // Customize can retain the previously selected row while hiding its conversation.
    if !hasCustomizeMarker(t.nodes) {
        if confirmFocusGate(t.nodes, selection: t.selection, target: target) { return nil }
        if t.selection.id == target.convId {
            return ctx.failure("selection-unconfirmed", "Selected conversation identity could not be confirmed")
        }
    }
    guard allowFocus else {
        return ctx.failure("conversation-not-selected", "Target conversation is not selected", fallbackAllowed: true)
    }
    func active() -> Bool {
        onlyWhenBackground && NSRunningApplication(processIdentifier: w.pid)?.isActive == true
    }
    if active() { return ctx.failure("gemini-active-no-focus", "Gemini is active", fallbackAllowed: true) }
    func leaveRefusal() -> [String: Any]? {
        guard t.selection.reliable else { return ctx.failure("selection-unconfirmed", "Source selection is uncertain") }
        if let code = leaveGuard(t.nodes) {
            return ctx.failure(code, "Source composer contains user content")
        }
        if hasCustomizeMarker(t.nodes) {
            return w.canLeaveCustomize(t) ? nil : ctx.failure("composer-unverified", "Cannot safely leave Customize")
        }
        guard canNavigate(t, deadline: ctx.deadline, allowControlsComplete: allowControlsComplete) else {
            return ctx.failure("composer-unverified", "Cannot verify empty source composer")
        }
        return nil
    }
    if !target.rows(t.nodes).isEmpty || t.sidebarBounded, let refusal = leaveRefusal() { return refusal }
    var otherTitles = Set<String>()
    let scroll = SidebarScrollGuard(active: active)
    let restoreScroll = revealSidebarRow(w, tree: &t, target: target, allowControlsComplete: allowControlsComplete,
                                         otherTitles: &otherTitles, scroll: scroll, ctx: ctx)
    // Restore before forming the receipt so failed restoration counts as a mutation.
    func finish(_ result: @autoclosure () -> [String: Any]?) -> [String: Any]? {
        restoreScroll?()
        if scroll.interrupted { return ctx.failure("gemini-active-no-focus", "Gemini is active") }
        return result()
    }
    guard scroll.permitsWrite() else { return finish(nil) }
    guard t.complete || (allowControlsComplete && t.controlsComplete) else {
        return finish(ctx.failure("tree-incomplete", "Incomplete AX tree", fallbackAllowed: true, extra: ["reason": treeReason(t)]))
    }
    let rows = target.rows(t.nodes)
    guard !target.ambiguous(t.nodes, otherTitles: otherTitles) else {
        return finish(ctx.failure("conversation-ambiguous", "Duplicate target rows"))
    }
    guard let i = rows.first, t.nodes[i].enabled else {
        return finish(ctx.failure("conversation-not-visible", "No enabled visible target row", fallbackAllowed: true))
    }
    if let refusal = leaveRefusal() { return finish(refusal) }
    let row = t.elements[i]
    guard prepareAX(row, until: ctx.deadline) else { return finish(ctx.failure("navigation-row-unavailable", "Row unavailable")) }
    guard scroll.permitsWrite() else { return finish(nil) }
    ctx.uiMutated = true
    ctx.navigationAttempted = true
    let initialSelection = t.selection
    let confirmed = executeFocusPressFlow(
        initialSelection: initialSelection, fromCustomize: hasCustomizeMarker(t.nodes), target: target,
        otherTitles: otherTitles, allowControlsComplete: allowControlsComplete,
        pressFirst: { press(row) },
        pollAfterPress: { seconds, confirmed in
            ctx.poll(seconds) { end in
                t = w.read(until: end, targetConvId: target.convId, allowControlsComplete: allowControlsComplete)
                return confirmed(t)
            }
        },
        refreshTree: {
            t = w.read(targetConvId: target.convId, allowControlsComplete: allowControlsComplete)
            return t
        },
        canLeave: {
            // Customize already verifies window identity and external sheets in leaveRefusal.
            !active() && scroll.permitsWrite() && (hasCustomizeMarker(t.nodes) || w.singleUnblockedWindow())
                && leaveRefusal() == nil
        },
        attemptSecond: { idx in
            guard prepareAX(t.elements[idx], until: ctx.deadline), scroll.permitsWrite() else { return false }
            _ = press(t.elements[idx])
            return true
        }
    )
    guard confirmed else { return finish(ctx.failure("selection-unconfirmed", "Could not verify target after navigation")) }
    return finish(nil)
}

func inspect(_ a: [String: Any], ctx: OperationContext) throws -> [String: Any] {
    let w = try DriverWindow(a, ctx: ctx)
    let target = FocusTarget(a)
    // A conversation that is already open needs no switch, but the user may be reading it.
    if a["refuseWhenActive"] as? Bool == true, NSRunningApplication(processIdentifier: w.pid)?.isActive != false {
        return ctx.failure("gemini-active-no-focus", "Gemini is active", fallbackAllowed: true)
    }
    // A question can also open in a window of its own, which the chat tree does not show.
    if a["refuseWhenActive"] as? Bool == true, !w.singleUnblockedWindow() {
        return ctx.failure("approval-pending", "Another window or dialog is open", fallbackAllowed: true)
    }
    var t = w.read(targetConvId: target.convId, allowControlsComplete: true)
    if let error = focusConversation(w, tree: &t, target: target, allowFocus: a["allowFocus"] as? Bool ?? false,
                                     onlyWhenBackground: a["onlyWhenBackground"] as? Bool ?? false,
                                     allowControlsComplete: true, ctx: ctx) { return error }
    return ctx.success(snapshotFields(t))
}

// Channel B only. An incomplete scan cannot establish absence or uniqueness.
func scanPopovers(_ w: DriverWindow, until end: Date) -> [AXUIElement]? {
    let scan = readTree(w.root, maxElements: 240, deadline: min(w.deadline, end), scope: .channelB)
    guard scan.complete else { return nil }
    return scan.nodes.indices.filter { scan.nodes[$0].role == "AXPopover" }.map { scan.elements[$0] }
}

func dismissPopover(_ w: DriverWindow, selector: AXUIElement, ctx: OperationContext) -> Bool {
    ctx.popoverDismissed = false
    guard let before = scanPopovers(w, until: ctx.deadline) else { return false }
    if let popover = before.last {
        guard prepareAX(popover, until: ctx.deadline) else { return false }
        let cancelled = AXUIElementPerformAction(popover, kAXCancelAction as CFString) == .success
        let closedByCancel = cancelled && ctx.poll(0.6, every: 0.1) { end in
            scanPopovers(w, until: end)?.isEmpty == true
        }
        if !closedByCancel {
            guard let afterCancel = scanPopovers(w, until: ctx.deadline) else { return false }
            if !afterCancel.isEmpty {
                // A failed or empty re-read must never toggle a closed menu open.
                guard prepareAX(selector, until: ctx.deadline) else { return false }
                _ = press(selector)
                guard ctx.poll(1.0, every: 0.1, { end in
                    scanPopovers(w, until: end)?.isEmpty == true
                }) else { return false }
            }
        }
    }
    ctx.popoverDismissed = true
    return true
}

func selectModelIfNeeded(_ w: DriverWindow, tree t: inout LiveTree, wantModel: String,
                         mode: String, target: FocusTarget, ctx: OperationContext) -> [String: Any]? {
    if wantModel.isEmpty || modelMatches(currentModel(t.nodes), wantModel) { return nil }
    guard t.complete, !t.nodes.contains(where: { $0.role == "AXPopover" }) else {
        return ctx.failure("model-popover-present", "Cannot open selector over an existing popover")
    }
    let selectors = modelSelectors(t.nodes)
    guard let i = selectors.first else { return ctx.failure("model-selector-missing", "Model selector unavailable", fallbackAllowed: true) }
    guard selectors.count == 1 else { return ctx.failure("model-selector-ambiguous", "Multiple model selectors") }
    let selector = t.elements[i]
    guard t.nodes[i].enabled, prepareAX(selector, until: ctx.deadline) else {
        return ctx.failure("model-selector-disabled", "Model selector is unavailable")
    }
    func menuFailure(_ code: String, alreadyTriedDismissal: Bool = false, extra: [String: Any] = [:]) -> [String: Any] {
        if !alreadyTriedDismissal { _ = dismissPopover(w, selector: selector, ctx: ctx) }
        guard ctx.popoverDismissed == true else {
            return ctx.failure("popover-not-dismissed", "Could not verify popover dismissal", extra: ["causeCode": code])
        }
        return ctx.failure(code, extra["quotaDetail"] as? String ?? "Could not verify the requested model", extra: extra)
    }

    ctx.uiMutated = true
    ctx.modelSwitchAttempted = true
    _ = press(selector)
    var popovers: [AXUIElement] = []
    guard ctx.poll(2.5, { end in
        guard let found = scanPopovers(w, until: end) else { return false }
        popovers = found
        return !found.isEmpty
    }) else { return menuFailure("model-popover-missing") }
    guard popovers.count == 1 else { return menuFailure("model-popover-ambiguous") }
    let menu = readTree(popovers[0], maxElements: 96, deadline: min(ctx.deadline, Date().addingTimeInterval(2)),
                        scope: .menu)
    guard menu.complete else { return menuFailure("tree-incomplete", extra: ["reason": treeReason(menu)]) }
    var clicked = false
    switch findModelMenuOption(menu.nodes, want: wantModel) {
    case .failure(let code): return menuFailure(code)
    case .quotaLimited(let detail): return menuFailure("model-quota-exceeded", extra: ["quotaDetail": detail])
    case .found(let index, let selected):
        if selected {
            guard dismissPopover(w, selector: selector, ctx: ctx) else {
                return menuFailure("model-not-selected", alreadyTriedDismissal: true)
            }
        } else {
            let option = menu.elements[index]
            guard prepareAX(option, until: ctx.deadline) else { return menuFailure("model-option-disabled") }
            clicked = true
            _ = press(option)
        }
    }
    guard ctx.poll(3, { end in
        t = w.read(until: end)
        guard t.complete, !t.nodes.contains(where: { $0.role == "AXPopover" }),
              modelMatches(currentModel(t.nodes), wantModel) else { return false }
        if mode == "new" { return newTaskGate(t.nodes, wantModel: wantModel, selection: t.selection) == nil }
        return confirmFocusGate(t.nodes, selection: t.selection, target: target)
    }) else { return menuFailure("model-not-selected") }
    ctx.popoverDismissed = true
    ctx.modelSwitched = clicked
    return nil
}

// MARK: - Media commands

struct MediaTarget {
    let mode: String
    let focus: FocusTarget
    let model: String

    init(_ args: [String: Any], tree: LiveTree, mode: String, model: String = "") throws {
        guard mode == "new" || mode == "reply" else { throw DriverError.code("usage", "Invalid mode") }
        self.mode = mode
        self.model = model
        var fields = args
        let target = FocusTarget(args)
        if mode == "reply", target.convId.isEmpty, !target.shortTag.isEmpty, !target.taskRoot.isEmpty {
            fields["convId"] = tree.selection.id
        }
        focus = FocusTarget(fields)
    }

    func check(_ t: LiveTree, until end: Date, menuOpen: Bool = false) throws {
        guard t.complete else { throw DriverError.code("tree-incomplete", "Incomplete AX tree", ["reason": treeReason(t)]) }
        if mode == "new" {
            if let code = newTaskGate(t.nodes, wantModel: model, selection: t.selection) {
                throw DriverError.code(code, "New task identity changed")
            }
        } else if !confirmFocusGate(t.nodes, selection: t.selection, target: focus) {
            throw DriverError.code("selection-unconfirmed", "Reply identity changed")
        }
        if t.first(isStopButton) != nil { throw DriverError.code("conversation-busy", "Target is busy") }
        if awaitsApproval(t.nodes) { throw DriverError.code("approval-pending", "A dialog waits for the user") }
        guard t.menus.count == (menuOpen ? 1 : 0) else { throw DriverError.code("menu-unexpected", "Unexpected menu state: \(t.menus.count) open, expected \(menuOpen ? 1 : 0)") }
        if let code = resolveComposer(t, mode: mode) { throw DriverError.code(code, "无法确认唯一的空输入框", preflightExtra(code, t)) }
        guard canNavigate(t, deadline: end) else { throw DriverError.code("composer-unverified", "Cannot verify empty composer") }
    }
}

extension DriverWindow {
    func menuTree(until end: Date) -> LiveTree {
        readTree(root, maxElements: max(3200, maxElements), deadline: min(deadline, end), scope: .menu)
    }
}

struct UserInputBaseline: Equatable {
    let counters: [UInt32]
}

func captureUserInputBaseline() -> UserInputBaseline {
    // Counters preserve even a single click during a blocking AX call.
    let events: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]
    return UserInputBaseline(counters: events.map {
        CGEventSource.counterForEventType(.combinedSessionState, eventType: $0)
    })
}

func userInteractedSince(_ baseline: UserInputBaseline) -> Bool {
    captureUserInputBaseline() != baseline
}

enum FocusTop { case original, gemini, other }

func executeFocusRestore(menuClosed: Bool, isPaste: Bool, startUs: UInt64?,
                         identityMatches: (UInt64) -> Bool, top: () -> FocusTop,
                         geminiActive: () -> Bool, geminiFocused: () -> Bool = { false }, userInteracted: () -> Bool,
                         raise: () -> Bool, activate: () -> Void) {
    guard let startUs, startUs > 0, identityMatches(startUs) else { return }
    let topIsGemini = top() == .gemini
    let focused = geminiFocused()
    let action = decideFocusRestore(menuClosed: menuClosed, isPaste: isPaste,
        windowIdMatched: true, pidAlive: true, topIsGemini: topIsGemini,
        geminiActive: geminiActive(), geminiFocused: focused, userInteracted: userInteracted())
    if !topIsGemini && focused {
        guard action == .restoreFocus, identityMatches(startUs), top() == .original, !userInteracted() else { return }
        activate()
        return
    }
    guard action != .none, raise(), action == .restoreFocus else { return }
    // AXRaise can block. Only the original window may have replaced Gemini.
    guard identityMatches(startUs), top() == .original, !geminiActive(), !userInteracted() else { return }
    activate()
}

/// The window the user is looking at, unless that is Gemini itself.
struct UserWindow {
    let pid: pid_t
    let startUs: UInt64?
    let number: Int
    let element: AXUIElement
    let inputBaseline: UserInputBaseline
}

func topWindow() -> (pid: pid_t, number: Int)? {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for w in list where w[kCGWindowLayer as String] as? Int == 0 && w[kCGWindowOwnerName as String] as? String != "WindowManager" {
        guard let pid = w[kCGWindowOwnerPID as String] as? pid_t, let number = w[kCGWindowNumber as String] as? Int else { return nil }
        return (pid, number)
    }
    return nil
}

func axElementWindowId(_ el: AXUIElement) -> CGWindowID? {
    guard let fn = getWindowFn else { return nil }
    var wid: CGWindowID = 0
    return fn(el, &wid) == .success && wid > 0 ? wid : nil
}

extension OperationContext {
    /// Gemini works in the background, but an open menu makes Stage Manager bring its whole window forward.
    func rememberUserWindow(besides gemini: pid_t) {
        userWindow = nil
        let baseline = captureUserInputBaseline()
        guard let top = topWindow(), top.pid != gemini else { return }
        let startUs = processStartUs(top.pid)
        let app = AXUIElementCreateApplication(top.pid)
        guard AXUIElementSetMessagingTimeout(app, 0.4) == .success else { return }
        let wantWid = CGWindowID(top.number)
        var candidates: [AXUIElement] = []
        if let f = attr(app, kAXFocusedWindowAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() {
            candidates.append(f as! AXUIElement)
        }
        if let m = attr(app, kAXMainWindowAttribute), CFGetTypeID(m) == AXUIElementGetTypeID() {
            let elem = m as! AXUIElement
            if !candidates.contains(where: { CFEqual($0, elem) }) { candidates.append(elem) }
        }
        if let wins = attr(app, kAXWindowsAttribute) as? [AXUIElement] {
            for w in wins where !candidates.contains(where: { CFEqual($0, w) }) {
                candidates.append(w)
            }
        }
        guard let matched = candidates.first(where: { axElementWindowId($0) == wantWid }) else {
            return
        }
        userWindow = UserWindow(
            pid: top.pid,
            startUs: startUs,
            number: top.number,
            element: matched,
            inputBaseline: baseline
        )
    }

    private func restore(_ user: UserWindow, over gemini: pid_t, menuClosed: Bool, isPaste: Bool) {
        sampleFolderForeground(gemini: gemini)
        defer { sampleFolderForeground(gemini: gemini) }
        executeFocusRestore(menuClosed: menuClosed, isPaste: isPaste, startUs: user.startUs,
            identityMatches: { start in
                AXUIElementSetMessagingTimeout(user.element, 0.4) == .success &&
                axElementWindowId(user.element) == CGWindowID(user.number) &&
                processStartUs(user.pid) == start
            },
            top: {
                guard let top = topWindow(),
                      let active = NSWorkspace.shared.frontmostApplication?.processIdentifier,
                      active == user.pid || active == gemini else { return .other }
                if top.pid == user.pid && top.number == user.number { return .original }
                return top.pid == gemini ? .gemini : .other
            },
            geminiActive: { NSRunningApplication(processIdentifier: gemini)?.isActive != false },
            geminiFocused: {
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == gemini { return true }
                let system = AXUIElementCreateSystemWide()
                var pid: pid_t = 0
                guard prepareAX(system, until: min(self.deadline, Date().addingTimeInterval(0.2))),
                      let app = attr(system, kAXFocusedApplicationAttribute),
                      CFGetTypeID(app) == AXUIElementGetTypeID() else { return false }
                return AXUIElementGetPid(app as! AXUIElement, &pid) == .success && pid == gemini
            },
            userInteracted: { userInteractedSince(user.inputBaseline) },
            raise: { AXUIElementPerformAction(user.element, kAXRaiseAction as CFString) == .success },
            activate: { _ = NSRunningApplication(processIdentifier: user.pid)?.activate(options: []) })
    }

    func raiseUserWindow(over gemini: pid_t) {
        guard let user = userWindow else { return }
        restore(user, over: gemini, menuClosed: false, isPaste: false)
    }

    func giveFrontBack(from gemini: pid_t, allowActivate: Bool, menuClosed verifiedClosed: Bool, isPaste: Bool) {
        guard let user = userWindow else { finishFolderForeground(); return }
        userWindow = nil
        let start = DispatchTime.now().uptimeNanoseconds
        defer {
            finishFolderForeground()
            if !isPaste {
                folderRestoreMs = Int((DispatchTime.now().uptimeNanoseconds - start + 500_000) / 1_000_000)
            }
        }
        guard Date() < deadline else { return }
        restore(user, over: gemini, menuClosed: allowActivate && verifiedClosed, isPaste: isPaste)
    }

    func recordMedia(_ t: LiveTree) {
        readComplete = t.complete
        guard t.complete else { return }
        let f = t.folder
        folderState = f.state
        folderConnected = f.state == "connected"
        if !folderConnected || !folderNames(connectedFolder).contains(folderBaseName(f.chipLabel)) {
            connectedFolder = ""
        }
        menuClosed = t.menus.isEmpty
        let keys = attachmentIdentityKeys(in: t.nodes, folder: f)
        attachmentCount = keys.count
        attachmentKeys = keys
        stillUploading = attachmentStatus(in: t.nodes).busy
    }

    // Record the pre-existing chips before navigation or a busy/upload refusal can lose the baseline.
    func preflightRefusal(_ t: LiveTree) -> String? {
        guard t.complete else { return "tree-incomplete" }
        if awaitsApproval(t.nodes) { return "approval-pending" }
        if !attachmentChipIndices(in: t.nodes).isEmpty {
            recordMedia(t)
            baselineAttachments = attachmentCount
            return "attachment-present"
        }
        return nil
    }

    func checkEmpty(_ t: LiveTree, target: MediaTarget, until end: Date, menuOpen: Bool = false) throws {
        recordMedia(t)
        if let code = preflightRefusal(t) { throw DriverError.code(code, "Composer is protected", preflightExtra(code, t)) }
        try target.check(t, until: end, menuOpen: menuOpen)
        let status = attachmentStatus(in: t.nodes)
        if status.error != nil { throw DriverError.code("attachment-error", "Attachment rejected") }
        if status.busy { throw DriverError.code("attachment-uploading", "Upload in progress") }
        if t.folder.hasDisabledRemove { throw DriverError.code("folder-remove-disabled", "Folder removal disabled") }
        if attachmentCount != 0 { throw DriverError.code("attachment-present", "Unexpected attachment") }
    }

    /// Empties a composer that holds nothing but blanks. It looks empty to the user, yet every task would
    /// be refused until somebody deletes them. Anything visible stays.
    @discardableResult
    func clearStrayBlank(_ w: DriverWindow, tree t: inout LiveTree) -> Bool {
        let inputs = t.nodes.indices.filter { isComposer(t.nodes[$0], mode: "reply") }
        guard mayClearBlank(t), inputs.count == 1 else { return false }
        let composer = t.elements[inputs[0]]
        func blank() -> Bool { prepareAX(composer, until: deadline) && isStrayBlank(attr(composer, kAXValueAttribute) as? String) }
        guard blank() else { return false }
        // Somebody may be typing right now, then more than blanks follows.
        Thread.sleep(forTimeInterval: min(0.35, max(0, deadline.timeIntervalSinceNow)))
        // The last look comes right before the write, with nothing in between that takes time.
        t = w.read()
        guard mayClearBlank(t), let i = t.first({ isComposer($0, mode: "reply") }),
              CFEqual(t.elements[i], composer), w.sameWindow(), blank() else { return false }
        uiMutated = true
        nonNavigationMutation = true
        composerCleared = true
        _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
        t = w.read()
        return true
    }

    /// A click or a key anywhere can close an open menu, or land in it, so wait for a short pause. Never waits long.
    /// Returns false if the user is still actively typing/clicking when the pause budget expires.
    @discardableResult
    func waitForInputPause(maxWait: TimeInterval = 1.2) -> Bool {
        let end = min(deadline.addingTimeInterval(-12), Date().addingTimeInterval(maxWait))
        while Date() < end, inputActive(within: 0.8) {
            Thread.sleep(forTimeInterval: 0.1)
        }
        return !inputActive(within: 0.8)
    }

    // Only cancel an unambiguous menu on this window. Absence requires a complete re-read.
    @discardableResult
    func closeMenu(_ w: DriverWindow, known: LiveTree? = nil, isPaste: Bool = false) -> Bool {
        menuClosed = false
        let end = min(deadline, Date().addingTimeInterval(0.8))
        var cancelled = false
        var scan = known
        while Date() < end {
            sampleFolderForeground(gemini: w.pid)
            let tree = scan ?? w.menuTree(until: end)
            scan = nil
            if tree.complete {
                let menus = tree.menus
                if menus.isEmpty {
                    menuClosed = true
                    giveFrontBack(from: w.pid, allowActivate: !isPaste, menuClosed: true, isPaste: isPaste)
                    return true
                }
                if !cancelled, menus.count == 1, let i = menus.first, prepareAX(tree.elements[i], until: end) {
                    cancelled = true
                    _ = AXUIElementPerformAction(tree.elements[i], kAXCancelAction as CFString)
                    continue
                }
            }
            Thread.sleep(forTimeInterval: max(0, min(0.06, end.timeIntervalSinceNow)))
        }
        return false
    }

    func openMenu(_ w: DriverWindow, control: AXUIElement, folder: Bool) throws -> LiveTree {
        let kind = folder ? "folder" : "paste"
        try checkMenuInput(folder: folder, quiet: waitForInputPause(maxWait: folder && command == "prepare" ? 1.2 : 5))
        rememberUserWindow(besides: w.pid)
        let openBudget = menuOpenTimeout(folder: folder)
        guard prepareAX(control, until: min(deadline, Date().addingTimeInterval(openBudget))) else {
            throw DriverError.code(kind + "-menu-missing", "Menu control unavailable")
        }
        let action = folder ? kAXPressAction : kAXShowMenuAction
        let openStartNs = DispatchTime.now().uptimeNanoseconds
        if folder { beginFolderForeground(gemini: w.pid) }
        let result = try withMenuSession(readSessionState()) {
            uiMutated = true
            nonNavigationMutation = true
            menuClosed = false
            contextStable = false
            return AXUIElementPerformAction(control, action as CFString)
        }
        if folder { sampleFolderForeground(gemini: w.pid) }
        // Tracking an NSMenu can block the caller until the per-element AX timeout.
        var menu: LiveTree?
        if result == .success || result == .cannotComplete {
            _ = poll(1.2, every: menuPollInterval(folder: folder)) { end in
                if folder { sampleFolderForeground(gemini: w.pid) }
                let scan = w.menuTree(until: end)
                guard scan.complete, !scan.menus.isEmpty else { return false }
                menu = scan
                return true
            }
        }
        if folder {
            let elapsedNs = DispatchTime.now().uptimeNanoseconds - openStartNs
            folderMenuOpenMs = Int((elapsedNs + 500_000) / 1_000_000)
        }
        guard let menu else {
            closeMenu(w, isPaste: !folder)
            throw DriverError.code(kind + "-menu-missing", "Menu did not appear")
        }
        guard menu.menus.count == 1 else {
            closeMenu(w, known: menu, isPaste: !folder)
            throw DriverError.code(kind + "-menu-ambiguous", "Multiple menus")
        }
        return menu
    }

    func removeFolder(_ w: DriverWindow, tree t: inout LiveTree, target: MediaTarget, folder: String) throws {
        let f = t.folder
        if f.hasDisabledRemove { throw DriverError.code("folder-remove-disabled", "Folder removal disabled") }
        guard !folder.isEmpty, f.refusal(expecting: folder) == nil, let i = f.removeIndex else {
            throw DriverError.code("folder-mismatch", "Refusing to remove another folder")
        }
        guard prepareAX(t.elements[i], until: deadline) else {
            throw DriverError.code("folder-detach-unconfirmed", "Remove unavailable")
        }
        folderMutationAttempted = true
        uiMutated = true
        contextStable = false
        folderState = "unknown"
        folderConnected = false
        connectedFolder = ""
        _ = press(t.elements[i])
        guard poll(4.0, { end in
            t = w.read(until: end)
            guard t.complete else { return false }
            clearStrayBlank(w, tree: &t)
            recordMedia(t)
            return t.folder.state == "absent" && (try? target.check(t, until: end)) != nil
        }) else { throw DriverError.code("folder-detach-unconfirmed", "Folder removal not confirmed") }
        contextStable = true
    }

    func detachFolder(_ a: [String: Any]) throws -> [String: Any] {
        let w = try DriverWindow(a, ctx: self)
        var t = w.read()
        // "new" cleans the blank page after a task that never got sent. It never navigates.
        let mode = a["mode"] as? String ?? "reply"
        let target = try MediaTarget(a, tree: t, mode: mode)
        if mode == "reply", let error = focusConversation(w, tree: &t, target: target.focus,
                                                          allowFocus: a["allowFocus"] as? Bool ?? true, ctx: self) { return error }
        clearStrayBlank(w, tree: &t)
        if mode == "new" { try checkEmpty(t, target: target, until: deadline) }
        try target.check(t, until: deadline)
        recordMedia(t)
        let absent = t.folder.state == "absent"
        let folders = a["folders"] as? [String] ?? [a["folder"] as? String ?? ""]
        if !absent {
            try removeFolder(w, tree: &t, target: target,
                             folder: folders.first { t.folder.refusal(expecting: $0) == nil } ?? "")
        }
        contextStable = true
        return success(["detached": true, "alreadyAbsent": absent])
    }

    /// Connects the first authorised candidate and returns its path.
    func connect(_ w: DriverWindow, tree t: inout LiveTree, target: MediaTarget, candidates: [String],
                 optional: Bool) throws -> String {
        guard let picker = t.folder.pickerIndex else { throw DriverError.code("folder-picker-missing", "Folders unavailable") }
        var menu = try openMenu(w, control: t.elements[picker], folder: true)
        var (match, folder) = pickFolder(in: menu.nodes, candidates: candidates)
        // SwiftUI initially exposes unpressable or still-populating menu rows during NSMenu opening
        // transition. Only the preferred folder ends the wait early, a later one needs a settled menu.
        func settled() -> Bool { if case .found = match { return folder == candidates.first }; return false }
        func settle() {
            if settled() { return }
            func rows(_ tree: LiveTree) -> [String] {
                tree.nodes.filter { $0.role == "AXMenuItem" }
                    .map { "\($0.title)|\($0.value)|\($0.enabled && $0.actions.contains("AXPress"))" }
            }
            let settleWindow: TimeInterval
            if case .disabled = match { settleWindow = 2.0 } else { settleWindow = 1.5 }
            let settleEnd = min(deadline, Date().addingTimeInterval(settleWindow))
            var last = rows(menu), since = Date()
            while Date() < settleEnd {
                sampleFolderForeground(gemini: w.pid)
                let scan = w.menuTree(until: settleEnd)
                if scan.complete && scan.menus.count == 1 {
                    menu = scan
                    (match, folder) = pickFolder(in: menu.nodes, candidates: candidates)
                    if settled() { break }
                    if case .ambiguous = match { break }
                    let now = rows(scan)
                    if now != last { last = now; since = Date() }
                    if case .found = match, Date().timeIntervalSince(since) >= 0.6 { break }
                }
                let rem = settleEnd.timeIntervalSinceNow
                if rem > 0 { Thread.sleep(forTimeInterval: min(0.12, rem)) }
            }
        }
        settle()
        folderMenuRows = folderMenuRowCount(menu.nodes)
        // Gemini can show an empty list the first time the menu opens after a while.
        if optional, match == .notFound, folderMenuRows == 0, closeMenu(w, known: menu) {
            Thread.sleep(forTimeInterval: min(1.0, max(0, deadline.timeIntervalSinceNow)))
            t = w.read()
            try checkEmpty(t, target: target, until: deadline)
            // If it does not open again, the clean-page check below still decides whether to go on without.
            if let picker = t.folder.pickerIndex {
                do {
                    menu = try openMenu(w, control: t.elements[picker], folder: true)
                    (match, folder) = pickFolder(in: menu.nodes, candidates: candidates)
                    settle()
                    folderMenuRows = folderMenuRowCount(menu.nodes)
                } catch DriverError.code(let code, let message, let extra)
                    where ["input-busy", "screen-locked", "display-asleep", "session-state-unknown"].contains(code) {
                    throw DriverError.code(code, message, extra)
                } catch {
                    // Optional folder: the clean-page checks below still apply.
                }
            }
        }
        switch match {
        case .notFound,
             .disabled where optional:
            guard closeMenu(w, known: menu) else {
                throw DriverError.code("folder-menu-not-dismissed", "Cannot verify folder menu dismissal")
            }
            t = w.read()
            try checkEmpty(t, target: target, until: deadline)
            guard t.folder.state == "absent", menuClosed == true else {
                throw DriverError.code("folder-mismatch", "Folder state changed")
            }
            contextStable = true
            let code = folderFallbackCode(match)
            throw DriverError.code(code, code == "folder-unavailable"
                ? "Authorized folder is disabled" : "Folder missing from authorized folders")
        case .disabled, .ambiguous:
            guard closeMenu(w, known: menu) else {
                throw DriverError.code("folder-menu-not-dismissed", "Cannot verify folder menu dismissal")
            }
            throw DriverError.code(match == .ambiguous ? "folder-item-ambiguous" : "folder-item-disabled",
                                   "Folder menu item unavailable")
        case .found(let i):
            do {
                raiseUserWindow(over: w.pid)
                // SwiftUI NSMenu rows expose AXPress slightly before the menu action handler settles.
                // Compressed settle window (150ms) polled in short slices while background 20ms CGWindow sampler runs.
                let settleStartNs = DispatchTime.now().uptimeNanoseconds
                let settleEnd = min(deadline, Date().addingTimeInterval(folderSettlePause()))
                while Date() < settleEnd {
                    let rem = settleEnd.timeIntervalSinceNow
                    if rem > 0 { Thread.sleep(forTimeInterval: min(0.03, rem)) }
                }
                folderSettleMs = Int((DispatchTime.now().uptimeNanoseconds - settleStartNs + 500_000) / 1_000_000)
                t = w.read()
                try checkEmpty(t, target: target, until: deadline, menuOpen: true)
                guard t.folder.state == "absent" else { throw DriverError.code("folder-present", "Folder changed") }
                let fresh = w.menuTree(until: min(deadline, Date().addingTimeInterval(1.2)))
                guard fresh.complete, fresh.menus.count == 1,
                      case .found(let j) = findFolderMenuItem(in: fresh.nodes, folderName: folder),
                      CFEqual(menu.elements[i], fresh.elements[j]), menu.nodes[i].value == fresh.nodes[j].value,
                      menu.nodes[i].title == fresh.nodes[j].title,
                      prepareAX(fresh.elements[j], until: min(deadline, Date().addingTimeInterval(folderPressTimeout()))) else {
                    throw DriverError.code("folder-menu-ambiguous", "Folder menu changed")
                }
                try withMenuSession(readSessionState()) {
                    folderSelectionAttempted = true
                    selectedFolder = folder
                    folderMutationAttempted = true
                    uiMutated = true
                    folderState = "unknown"
                    let pressStartNs = DispatchTime.now().uptimeNanoseconds
                    _ = press(fresh.elements[j])
                    folderItemPressMs = Int((DispatchTime.now().uptimeNanoseconds - pressStartNs + 500_000) / 1_000_000)
                }
                // Menu may still be dismissing right after Press; visually raise only here, and defer focus
                // restoration until the complete tree proves menus.isEmpty.
                raiseUserWindow(over: w.pid)
            } catch {
                closeMenu(w)
                throw error
            }
        }
        guard poll(4.0, { end in
            t = w.read(until: end)
            guard t.complete else { return false }
            clearStrayBlank(w, tree: &t)
            recordMedia(t)
            if t.complete && t.menus.isEmpty && userWindow != nil {
                giveFrontBack(from: w.pid, allowActivate: true, menuClosed: true, isPaste: false)
            }
            return t.folder.refusal(expecting: folder) == nil && (try? target.check(t, until: end)) != nil
        }) else {
            closeMenu(w)
            throw DriverError.code("folder-connect-unconfirmed", "Could not confirm connected folder")
        }
        if userWindow != nil {
            giveFrontBack(from: w.pid, allowActivate: t.complete && t.menus.isEmpty, menuClosed: t.complete && t.menus.isEmpty, isPaste: false)
        }
        return folder
    }

    func prepare(_ a: [String: Any]) throws -> [String: Any] {
        let w = try DriverWindow(a, ctx: self)
        try w.requireInteractive()
        var t = w.read()
        guard t.complete else {
            return failure("tree-incomplete", "Incomplete AX tree", extra: ["reason": treeReason(t)])
        }
        if let code = preflightRefusal(t) { return failure(code, "Composer is protected", extra: preflightExtra(code, t)) }
        let mode = a["mode"] as? String ?? ""
        let model = (a["model"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let want = mode == "new" && norm(model) != "active" ? model : ""
        let prior = normalizedFolderPath(a["priorFolder"] as? String ?? "")
        let single = a["connectFolder"] as? String ?? ""
        let candidates = (a["connectFolders"] as? [String] ?? (single.isEmpty ? [] : [single])).map(normalizedFolderPath)
        guard (!candidates.isEmpty || a["requireFolder"] as? Bool != true),
              candidates.allSatisfy({ $0.hasPrefix("/") && !folderBaseName($0).isEmpty }) else {
            throw DriverError.code("folder-mismatch", "Missing requested folder")
        }
        func avoidActiveInput(_ tree: LiveTree) throws {
            guard !candidates.isEmpty else { return }
            recordMedia(tree)
            try checkMenuInput(folder: true, quiet: waitForInputPause(maxWait: 0))
        }
        // A new task cannot reuse a conversation's folder. Replies must inspect the target first.
        if mode == "new" && t.folder.count == 0 { try avoidActiveInput(t) }
        openSidebar(w, tree: &t)
        clearStrayBlank(w, tree: &t)
        sidebarBefore = t.nodes.filter(isConversationButton).compactMap { conversationID($0.ident) }
        let initial = try MediaTarget(a, tree: t, mode: mode)
        if mode == "new" {
            waitIfNewChatBusy(w, tree: &t)
            let afterWait = t.nodes.filter(isConversationButton).compactMap { conversationID($0.ident) }
            sidebarBefore = Array(Set((sidebarBefore ?? []) + afterWait))
            guard t.selection.reliable else { throw DriverError.code("selection-unconfirmed", "Uncertain selection") }
            if isNewChatWindow(t.nodes) && t.first(isStopButton) != nil {
                return failure("conversation-busy", "Conversation is still running", fallbackAllowed: true)
            }
            if let error = prepareNewTask(w, tree: &t, forceNewChat: a["forceNewChat"] as? Bool ?? false,
                                          detourConvId: a["detourConvId"] as? String ?? "") { return error }
            if !want.isEmpty && currentModel(t.nodes) == nil {
                _ = poll(2.5) { end in
                    let candidate = w.read(until: end)
                    guard candidate.complete else { return false }
                    t = candidate
                    return currentModel(t.nodes) != nil
                }
            }
        } else if let error = focusConversation(w, tree: &t, target: initial.focus,
                                                 allowFocus: a["allowFocus"] as? Bool ?? true, ctx: self) { return error }
        clearStrayBlank(w, tree: &t)
        try checkEmpty(t, target: initial, until: deadline)
        if t.folder.count == 0 { try avoidActiveInput(t) }
        if mode == "new" && !modelMatches(currentModel(t.nodes), want) {
            guard a["allowModelSwitch"] as? Bool ?? true else {
                throw DriverError.code("model-mismatch", "Model switching disabled")
            }
            if let error = selectModelIfNeeded(w, tree: &t, wantModel: want, mode: mode, target: initial.focus, ctx: self) {
                return error
            }
        }
        let target = try MediaTarget(a, tree: t, mode: mode, model: want.isEmpty ? currentModel(t.nodes) ?? "" : want)
        if modelSwitchAttempted { try checkEmpty(t, target: target, until: deadline) }
        observedModel = currentModel(t.nodes) ?? ""
        baselineAttachments = attachmentCount
        baselineAttachmentKeys = attachmentKeys
        var folder = ""
        if t.folder.count > 0 || t.folder.hasDisabledRemove {
            // A chip only exposes a label. Its path must come from this verified conversation, or be one that an
            // earlier task of ours selected on this blank page and could not take off again.
            // After the user chose a folder in Gemini's own window, whatever they chose is on the page.
            let leftovers = mode != "new" ? [] : a["dropFolder"] as? Bool == true ? [t.folder.chipLabel] : a["leftoverFolders"] as? [String] ?? []
            if let own = t.folder.matchingLeftover(leftovers) {
                try avoidActiveInput(t)
                try removeFolder(w, tree: &t, target: target, folder: own)
                try checkEmpty(t, target: target, until: deadline)
            } else if mode == "new" {
                throw DriverError.code(t.folder.hasDisabledRemove ? "folder-remove-disabled" : "folder-present",
                                       "Existing folder on New chat page is not ours")
            } else {
                guard prior.hasPrefix("/"), t.folder.refusal(expecting: prior) == nil else {
                    throw DriverError.code(t.folder.hasDisabledRemove ? "folder-remove-disabled" : "folder-mismatch",
                                           "Existing folder has no verified binding")
                }
                if candidates.contains(prior) && a["reselectFolder"] as? Bool != true {
                    folder = prior
                } else {
                    try avoidActiveInput(t)
                    try removeFolder(w, tree: &t, target: target, folder: prior)
                    try checkEmpty(t, target: target, until: deadline)
                }
            }
        }
        if !candidates.isEmpty && t.folder.count == 0 {
            let optional = a["connectFolders"] != nil
            let mutatedBefore = nonNavigationMutation
            for attempt in 1... {
                do {
                    folder = try connect(w, tree: &t, target: target, candidates: candidates, optional: optional)
                    break
                } catch DriverError.code(let code, let message, let extra) {
                    // The menu closed or changed before anything was picked, usually because the user clicked or typed.
                    guard mayReopenMenu(attempt: attempt, picked: folderSelectionAttempted, code: code, retryCodes: folderMenuRetryCodes), closeMenu(w) else {
                        throw DriverError.code(code, message, extra)
                    }
                    Thread.sleep(forTimeInterval: min(0.6, max(0, deadline.timeIntervalSinceNow)))
                    t = w.read()
                    clearStrayBlank(w, tree: &t)
                    try checkEmpty(t, target: target, until: deadline)
                    guard t.folder.state == "absent" else { throw DriverError.code(code, message, extra) }
                    // The menu is closed, nothing was picked and the page is as it was.
                    recordMedia(t)
                    nonNavigationMutation = mutatedBefore
                }
            }
            try checkEmpty(t, target: target, until: deadline)
        }
        if let code = t.folder.refusal(expecting: folder) { throw DriverError.code(code, "Folder mismatch") }
        let finalSidebar = t.nodes.filter(isConversationButton).compactMap { conversationID($0.ident) }
        sidebarBefore = Array(Set((sidebarBefore ?? []) + finalSidebar))
        observedModel = currentModel(t.nodes) ?? ""
        contextStable = true
        connectedFolder = folder
        return success(["phase": "prepared"])
    }

    /// Gemini's window for choosing a folder, a standard macOS open panel.
    func openPanel(_ pid: pid_t) -> AXUIElement? {
        return geminiInventory(pid, deadline: deadline).windows.first { attr($0, kAXIdentifierAttribute) as? String == "open-panel" }
    }

    /// Opens that window for the user, who chooses and confirms. With `check` it only tells whether it is still open.
    func chooseFolder(_ a: [String: Any]) throws -> [String: Any] {
        let w = try DriverWindow(a, ctx: self)
        if a["check"] as? Bool == true { return success(["open": openPanel(w.pid) != nil]) }
        try w.requireInteractive()
        if openPanel(w.pid) == nil {
            var t = w.read()
            guard t.complete else { throw DriverError.code("tree-incomplete", "Incomplete AX tree", ["reason": treeReason(t)]) }
            clearStrayBlank(w, tree: &t)
            if let error = prepareNewTask(w, tree: &t) { return error }
            let target = try MediaTarget(a, tree: t, mode: "new")
            try checkEmpty(t, target: target, until: deadline)
            guard let picker = t.folder.pickerIndex else { throw DriverError.code("folder-picker-missing", "Folders unavailable") }
            var menu = try openMenu(w, control: t.elements[picker], folder: true)
            func addRow() -> Int? {
                let rows = menu.nodes.indices.filter { menu.nodes[$0].role == "AXMenuItem" && menu.nodes[$0].ident == "performAction" && menu.nodes[$0].enabled }
                return rows.count == 1 ? rows[0] : nil
            }
            _ = poll(1.5, every: 0.12) { end in
                let scan = w.menuTree(until: end)
                if scan.complete && scan.menus.count == 1 { menu = scan }
                return addRow() != nil
            }
            Thread.sleep(forTimeInterval: 0.45)
            guard let i = addRow(), prepareAX(menu.elements[i], until: deadline) else {
                closeMenu(w, known: menu)
                throw DriverError.code("folder-picker-missing", "No way to add a folder")
            }
            // The user is about to work in Gemini, so it may stay in front.
            // Stop the 20ms background foreground sampler before clearing userWindow so it cannot leak.
            finishFolderForeground()
            userWindow = nil
            uiMutated = true
            _ = press(menu.elements[i])
            guard poll(5, { _ in openPanel(w.pid) != nil }) else { throw DriverError.code("folder-panel-missing", "The folder window did not open") }
        }
        return success(["open": true, "preselected": preselectFolder(a["path"] as? String ?? "", pid: w.pid)])
    }

    /// Shows the wanted folder in the panel if its sidebar lists it. Confirming stays with the user.
    func preselectFolder(_ path: String, pid: pid_t) -> Bool {
        let folder = normalizedFolderPath(path)
        let names = folderNames(folder)
        guard isSidebarFolder(folder), let panel = openPanel(pid) else { return false }
        func find(_ e: AXUIElement, _ depth: Int, _ ok: (AXUIElement) -> Bool) -> AXUIElement? {
            guard depth >= 0, Date() < deadline else { return nil }
            if ok(e) { return e }
            for c in attr(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] { if let hit = find(c, depth - 1, ok) { return hit } }
            return nil
        }
        func role(_ e: AXUIElement) -> String { attr(e, kAXRoleAttribute) as? String ?? "" }
        func named(_ e: AXUIElement) -> Bool { names.contains((attr(e, kAXValueAttribute) as? String ?? "").trimmingCharacters(in: .whitespaces)) }
        func shown() -> Bool {
            find(panel, 4) { attr($0, kAXIdentifierAttribute) as? String == "where popup" }.map(named) ?? false
        }
        // The panel names only the last part, so a folder it happens to show may be another one of that name.
        guard let sidebar = find(panel, 5, { role($0) == "AXOutline" }) else { return false }
        let rows = (attr(sidebar, kAXRowsAttribute) as? [AXUIElement] ?? []).filter { find($0, 4) { role($0) == "AXStaticText" && named($0) } != nil }
        guard rows.count == 1, AXUIElementSetAttributeValue(rows[0], kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success else { return false }
        return poll(1.5) { _ in shown() }
    }

    func pasteImage(_ a: [String: Any]) throws -> [String: Any] {
        let w = try DriverWindow(a, ctx: self)
        try w.requireInteractive()
        var t = w.read()
        let target = try MediaTarget(a, tree: t, mode: a["mode"] as? String ?? "")
        let folder = a["expectFolder"] as? String ?? ""
        guard let baseline = a["baselineAttachments"] as? Int, baseline >= 0 else {
            throw DriverError.code("usage", "Missing attachment baseline")
        }
        baselineAttachments = baseline
        baselineAttachmentKeys = a["baselineAttachmentKeys"] as? [String]
        func checkBaseline(_ tree: LiveTree, menuOpen: Bool) throws {
            recordMedia(tree)
            try target.check(tree, until: deadline, menuOpen: menuOpen)
            if let code = composerGuard(tree.nodes, expectAttachments: baseline, expectFolder: folder) {
                throw DriverError.code(code, "Unexpected composer content")
            }
            guard let keys = attachmentKeys, keys.count == baseline,
                  containsAllAttachmentKeys(baseline: baselineAttachmentKeys ?? [], current: keys) else {
                throw DriverError.code("attachments-changed", "Attachment baseline changed")
            }
        }
        try checkBaseline(t, menuOpen: false)
        let originalKeys = attachmentKeys ?? []
        baselineAttachmentKeys = originalKeys
        let expected = a["expectedPasteboardChangeCount"] as? Int
        let name = a["pasteboardName"] as? String ?? ""
        func verifyClipboard() throws {
            guard let expected else { return }
            let board = name.isEmpty ? NSPasteboard.general : NSPasteboard(name: NSPasteboard.Name(rawValue: name))
            guard board.changeCount == expected else {
                throw DriverError.code("clipboard-changed", "Pasteboard changed before Paste")
            }
        }
        try verifyClipboard()
        func pasteOnce() throws {
            guard let ci = t.first({ isComposer($0, mode: target.mode, in: t.nodes) }) else {
                throw DriverError.code("no-textarea", "Input unavailable")
            }
            let menu = try openMenu(w, control: t.elements[ci], folder: false)
            do {
                let item: AXUIElement
                switch findContextPasteItem(in: menu.nodes) {
                case .notFound: throw DriverError.code("paste-item-missing", "Paste unavailable")
                case .ambiguous: throw DriverError.code("paste-item-ambiguous", "Multiple Paste items")
                case .disabled: throw DriverError.code("paste-item-disabled", "Paste disabled")
                case .found(let i): item = menu.elements[i]
                }
                let fresh = w.read()
                try checkBaseline(fresh, menuOpen: true)
                guard let input = fresh.first({ isComposer($0, mode: target.mode, in: fresh.nodes) }),
                      CFEqual(t.elements[ci], fresh.elements[input]),
                      let originalMenu = menu.menus.first, let currentMenu = fresh.menus.first,
                      CFEqual(menu.elements[originalMenu], fresh.elements[currentMenu]),
                      let currentItem = fresh.elements.firstIndex(where: { CFEqual($0, item) }),
                      fresh.nodes[currentItem].inMenu, fresh.nodes[currentItem].enabled,
                      isPasteTitle(fresh.nodes[currentItem]), prepareAX(item, until: deadline) else {
                    throw DriverError.code("paste-context-drifted", "Paste target changed")
                }
                // Window scans omit actions. Recheck the same item with explicit AXEnabled and AXPress.
                let finalMenu = w.menuTree(until: min(deadline, Date().addingTimeInterval(1.5)))
                guard finalMenu.complete, finalMenu.menus.count == 1, let menuIndex = finalMenu.menus.first,
                      CFEqual(menu.elements[originalMenu], finalMenu.elements[menuIndex]),
                      case .found(let j) = findContextPasteItem(in: finalMenu.nodes),
                      CFEqual(item, finalMenu.elements[j]), prepareAX(finalMenu.elements[j], until: deadline) else {
                    throw DriverError.code("paste-context-drifted", "Paste action changed or disabled")
                }
                try verifyClipboard()
                try w.requireInteractive()
                pasteAttempted = true
                pasteState = "unknown"
                uiMutated = true
                // Reset post-paste observation fields so failure receipts never carry stale pre-paste values.
                attachmentCount = nil
                readComplete = nil
                stillUploading = nil
                _ = press(finalMenu.elements[j])
                giveFrontBack(from: w.pid, allowActivate: false, menuClosed: false, isPaste: true)
            } catch {
                closeMenu(w, known: menu, isPaste: true)
                throw error
            }
        }
        for attempt in 1... {
            do { try pasteOnce(); break } catch DriverError.code(let code, let message, let extra) {
                // A click anywhere closes an open menu. Nothing was picked yet, so start over with a fresh read.
                guard mayReopenMenu(attempt: attempt, picked: pasteAttempted, code: code, retryCodes: pasteMenuRetryCodes), closeMenu(w, isPaste: true) else {
                    throw DriverError.code(code, message, extra)
                }
                Thread.sleep(forTimeInterval: min(0.6, max(0, deadline.timeIntervalSinceNow)))
                t = w.read()
                try checkBaseline(t, menuOpen: false)
            }
        }

        // An AX timeout is still an attempt. Only observe from here, even on an unchanged count.
        let start = Date()
        let cap = deadline.addingTimeInterval(-0.85) // leave one cancellation window
        var end = min(cap, start.addingTimeInterval(8.0))
        var code = "paste-unconfirmed"
        var obs = PasteObservationState()
        while Date() < end {
            let now = w.read(until: end)
            if !now.complete {
                obs.recordIncomplete()
                Thread.sleep(forTimeInterval: max(0, min(0.15, end.timeIntervalSinceNow)))
                continue
            }
            if !now.menus.isEmpty {
                menuClosed = false
                obs.recordIncomplete()
                guard closeMenu(w, known: now, isPaste: true) else {
                    break
                }
                continue // require fresh identity, counts and no menus in the same snapshot
            }
            guard now.folder.refusal(expecting: folder) == nil, (try? target.check(now, until: end)) != nil else {
                obs.recordDrifted()
                code = "paste-context-drifted"
                break
            }
            recordMedia(now)
            let status = attachmentStatus(in: now.nodes)
            let keys = attachmentKeys ?? []
            obs.recordVerified(attachmentCount: keys.count, uploading: status.busy)
            if status.error != nil { code = "attachment-error"; break }
            if status.busy { end = min(cap, start.addingTimeInterval(25.0)) }
            guard keys.count <= baseline + 1, containsAllAttachmentKeys(baseline: originalKeys, current: keys) else {
                code = "paste-count-unexpected"
                break
            }
            if !status.busy && keys.count == baseline + 1 && Date() <= end {
                pasteState = "confirmed"
                contextStable = true
                readComplete = true
                attachmentCount = keys.count
                stillUploading = false
                return success(["phase": "pasted"])
            }
            Thread.sleep(forTimeInterval: max(0, min(0.15, end.timeIntervalSinceNow)))
        }
        obs.finalizeNoSample()
        readComplete = obs.readComplete
        attachmentCount = obs.attachmentCount
        stillUploading = obs.stillUploading
        closeMenu(w, isPaste: true)
        return failure(code, "Paste attempted, attachment not confirmed", phase: "after-paste")
    }

    func send(_ a: [String: Any]) throws -> [String: Any] {
        let mode = (a["mode"] as? String) == "new" ? "new" : "reply"
        let rawModelLabel = ((a["modelLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let wantModel = norm(rawModelLabel) == "active" ? "" : rawModelLabel
        let skipPrep = a["skipPrep"] as? Bool ?? false
        let expectFolder = skipPrep ? (a["expectFolder"] as? String ?? "") : ""
        let switchModel = !skipPrep && (a["switchModel"] as? Bool ?? false)
        let text = a["text"] as? String ?? ""
        let expectAttachments = a["expectAttachments"] as? Int ?? 0
        let expectAttachmentKeys = skipPrep ? (a["expectAttachmentKeys"] as? [String]) : nil
        if skipPrep { baselineAttachments = expectAttachments }
        if text.isEmpty {
            if skipPrep { _ = try DriverWindow(a, ctx: self) }
            return failure("empty-text", "Prompt text is empty")
        }
        let w = try DriverWindow(a, ctx: self, defaultMaxElements: 4000)
        try w.requireInteractive()
        var t = w.read()
        guard t.complete else {
            if skipPrep {
                readComplete = false
                attachmentCount = nil
                stillUploading = nil
            }
            if t.controlsComplete {
                return failure("conversation-too-long", "Conversation exceeds AX element limit for send", fallbackAllowed: false)
            }
            return failure("tree-incomplete", "Incomplete AX tree", fallbackAllowed: true, extra: ["reason": treeReason(t)])
        }
        if !skipPrep, let code = preflightRefusal(t) { return failure(code, "Composer is protected", extra: preflightExtra(code, t)) }
        clearStrayBlank(w, tree: &t)
        let target = skipPrep ? try MediaTarget(a, tree: t, mode: a["mode"] as? String ?? "").focus : FocusTarget(a)
        if skipPrep {
            if mode == "new" { waitIfNewChatBusy(w, tree: &t) }
            guard t.complete else {
                readComplete = false
                attachmentCount = nil
                stillUploading = nil
                return failure("tree-incomplete", "Incomplete AX tree", fallbackAllowed: true, extra: ["reason": treeReason(t)])
            }
            let sameIdentity = mode == "new"
                ? (isNewChatWindow(t.nodes) && t.selection == .none)
                : confirmFocusGate(t.nodes, selection: t.selection, target: target)
            guard sameIdentity, t.folder.refusal(expecting: expectFolder) == nil else {
                readComplete = true
                attachmentCount = nil
                stillUploading = nil
                menuClosed = t.menus.isEmpty
                return failure(mode == "new" ? "not-new-task" : "selection-unconfirmed", "Target changed before write")
            }
            guard t.menus.isEmpty else {
                menuClosed = false
                readComplete = false
                attachmentCount = nil
                stillUploading = nil
                return failure("menu-unexpected", "Menu still visible")
            }
            recordMedia(t)
            if let expectedKeys = expectAttachmentKeys, !sameAttachmentKeys(expectedKeys, attachmentKeys ?? []) {
                return failure("attachments-changed", "Attachments changed before write")
            }
        } else if mode == "reply" {
            if let error = focusConversation(w, tree: &t, target: target, allowFocus: a["allowFocus"] as? Bool ?? false,
                                             ctx: self) { return error }
            clearStrayBlank(w, tree: &t)
        } else {
            waitIfNewChatBusy(w, tree: &t)
            guard t.selection.reliable else { return failure("selection-unconfirmed", "Uncertain source selection") }
            if isNewChatWindow(t.nodes) && t.first(isStopButton) != nil {
                return failure("conversation-busy", "Conversation is still running", fallbackAllowed: true)
            }
            if !switchModel, let cur = currentModel(t.nodes), !modelMatches(cur, wantModel) {
                return failure("model-mismatch", "Model differs before New chat", fallbackAllowed: true,
                               extra: ["currentModel": cur])
            }
            if let error = prepareNewTask(w, tree: &t, forceNewChat: a["forceNewChat"] as? Bool ?? false,
                                          detourConvId: a["detourConvId"] as? String ?? "") { return error }
            if !wantModel.isEmpty && currentModel(t.nodes) == nil {
                _ = poll(2.5) { end in
                    let candidate = w.read(until: end)
                    guard candidate.complete else { return false }
                    t = candidate
                    return currentModel(t.nodes) != nil
                }
            }
        }

        // Run the same checks on the newly read tree after a model change.
        func checkComposer(_ tree: LiveTree) -> [String: Any]? {
            guard tree.complete else {
                if tree.controlsComplete {
                    return failure("conversation-too-long", "Conversation exceeds AX element limit for send", fallbackAllowed: false)
                }
                return failure("tree-incomplete", "Incomplete AX tree", fallbackAllowed: true, extra: ["reason": treeReason(tree)])
            }
            if tree.first(isStopButton) != nil {
                return failure("conversation-busy", "Target conversation is running", fallbackAllowed: mode == "new")
            }
            if awaitsApproval(tree.nodes) {
                return failure("approval-pending", "A dialog waits for the user")
            }
            if let code = resolveComposer(tree, mode: mode) {
                return failure(code, "无法确认唯一的空输入框", fallbackAllowed: !protectionCodes.contains(code), extra: preflightExtra(code, tree))
            }
            if mode == "new", let reason = newTaskGate(tree.nodes, wantModel: "", selection: tree.selection) {
                return failure("not-new-task", "Unconfirmed new task", fallbackAllowed: tree.selection.reliable,
                               extra: ["reason": reason])
            }
            if mode == "reply", target.ambiguous(tree.nodes) { return failure("conversation-ambiguous", "Duplicate target rows") }
            if mode == "reply", !confirmFocusGate(tree.nodes, selection: tree.selection, target: target) {
                return failure("selection-unconfirmed", "Target changed before write")
            }
            if let code = composerGuard(tree.nodes, expectAttachments: expectAttachments, expectFolder: expectFolder) {
                return failure(code, "Composer contains unexpected user content")
            }
            guard canNavigate(tree, deadline: deadline) else {
                return failure("composer-unverified", "Cannot verify a unique empty composer")
            }
            return nil
        }
        if let error = checkComposer(t) { return error }
        if switchModel {
            if let error = selectModelIfNeeded(w, tree: &t, wantModel: wantModel, mode: mode,
                                               target: target, ctx: self) { return error }
            if modelSwitchAttempted, let error = checkComposer(t) { return error }
        }
        let actualModel = currentModel(t.nodes)
        guard modelMatches(actualModel, wantModel) else {
            return failure(actualModel == nil && mode == "new" ? "model-selector-missing" : "model-mismatch",
                           "Model selector differs", fallbackAllowed: true, extra: ["currentModel": actualModel ?? ""])
        }
        guard let ci = t.first({ isComposer($0, mode: mode, in: t.nodes) }) else { return failure("no-textarea", "Composer unavailable") }
        var composer = t.elements[ci]
        guard prepareAX(composer, until: deadline) else { return failure("composer-unverified", "Composer unavailable") }
        try w.requireInteractive()
        let originalSelection = t.selection.id
        let original = attr(composer, kAXValueAttribute) as? String
        guard original == "" else { return failure("composer-unverified", "Composer no longer empty") }
        // Even a timed-out write may have changed the user's composer.
        uiMutated = true
        let wrote = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, text as CFTypeRef) == .success
        let verified = wrote && prepareAX(composer, until: deadline)
            && (attr(composer, kAXValueAttribute) as? String)?.utf8.elementsEqual(text.utf8) == true
        guard verified else {
            return failure("composer-write-failed", "Composer did not match after write, left as is",
                           extra: wrote ? ["textWritten": true] : [:])
        }
        var gate: String? = "not-checked"
        let ready = poll(4.5) { end in
            t = w.read(until: end)
            let matches = t.complete ? t.nodes.indices.filter({ isComposer(t.nodes[$0], mode: mode, in: t.nodes) }) : []
            let fresh = matches.count == 1 ? matches[0] : (t.complete ? t.first({ isComposer($0, mode: mode, in: t.nodes) }) : nil)
            var same = fresh.map { CFEqual(t.elements[$0], composer) } ?? false
            // SwiftUI can recreate the underlying AXTextArea when transitioning from empty placeholder
            // to populated text. Accept a re-bound unique composer in the same window/selection only when
            // its live AXValue is byte-for-byte identical to our tagged write.
            if !same, let idx = fresh, matches.count == 1, promptMarker(text) != nil, w.sameWindow(),
               t.selection.id == originalSelection, t.selection.reliable {
                let candidate = t.elements[idx]
                if prepareAX(candidate, until: end),
                   (attr(candidate, kAXValueAttribute) as? String)?.utf8.elementsEqual(text.utf8) == true {
                    composer = candidate
                    same = true
                }
            }
            gate = sendGate(t.nodes, complete: t.complete, selection: t.selection, mode: mode, convId: target.convId,
                            text: text, expectAttachments: expectAttachments, expectFolder: expectFolder,
                            composerIndex: fresh, sameComposer: same, controlsComplete: t.controlsComplete)
            if skipPrep {
                let sameTarget = t.complete && t.menus.isEmpty && t.folder.refusal(expecting: expectFolder) == nil
                    && (mode == "new"
                        ? (isNewChatWindow(t.nodes) && t.selection == .none)
                        : confirmFocusGate(t.nodes, selection: t.selection, target: target))
                readComplete = t.complete
                if sameTarget {
                    attachmentCount = attachmentIdentityKeys(in: t.nodes, folder: t.folder).count
                    stillUploading = attachmentStatus(in: t.nodes).busy
                } else {
                    attachmentCount = nil
                    stillUploading = nil
                }
            }
            if skipPrep && gate == nil {
                let keys = attachmentIdentityKeys(in: t.nodes)
                let expectedKeys = expectAttachmentKeys ?? attachmentKeys ?? []
                if !t.menus.isEmpty { gate = "menu-unexpected" }
                else if !sameAttachmentKeys(expectedKeys, keys) { gate = "attachments-changed" }
            }
            if gate == nil, mode == "new" { gate = newTaskGate(t.nodes, wantModel: wantModel, selection: t.selection) }
            if gate == nil, mode == "reply" {
                if target.ambiguous(t.nodes) { gate = "conversation-ambiguous" }
                else if !confirmFocusGate(t.nodes, selection: t.selection, target: target) { gate = "selection-unconfirmed" }
                else if !modelMatches(currentModel(t.nodes), wantModel) { gate = "model-mismatch" }
            }
            if gate == nil, !prepareAX(composer, until: end) || (attr(composer, kAXValueAttribute) as? String)?.utf8.elementsEqual(text.utf8) != true {
                gate = "text-changed"
            }
            return gate == nil
        }
        var sendAttempted = false
        func rollbackDraft() -> (attempted: Bool, verified: Bool) {
            guard promptMarker(text) != nil, w.sameWindow() else { return (false, false) }
            let fresh = w.read(beforeSend: false)
            let inputs = fresh.nodes.indices.filter { isComposer(fresh.nodes[$0], mode: "reply") }
            guard fresh.complete, inputs.count == 1,
                  fresh.selection.id == originalSelection, fresh.selection.reliable,
                  (try? w.requireInteractive(checkSession: false)) != nil else { return (false, false) }
            let targetComposer = fresh.elements[inputs[0]]
            guard prepareAX(targetComposer, until: deadline),
                  ownsDraft(original: original, written: text, current: attr(targetComposer, kAXValueAttribute) as? String,
                            verified: verified, sendAttempted: sendAttempted) else { return (false, false) }
            _ = AXUIElementSetAttributeValue(targetComposer, kAXValueAttribute as CFString, "" as CFTypeRef)
            let cleared = w.sameWindow() && prepareAX(targetComposer, until: deadline)
                && (attr(targetComposer, kAXValueAttribute) as? String) == ""
            return (true, cleared)
        }
        do {
            try w.requireInteractive()
        } catch DriverError.code(let code, let msg, let extra) {
            let rollback = code == "approval-pending" ? (attempted: false, verified: false) : rollbackDraft()
            var merged = extra
            merged["textWritten"] = true
            merged["submitted"] = false
            merged["rollbackAttempted"] = rollback.attempted
            merged["rollbackVerified"] = rollback.verified
            return failure(code, msg, extra: merged)
        }
        guard ready, let si = t.first(isSendButton), prepareAX(t.elements[si], until: deadline),
              prepareAX(composer, until: deadline),
              (attr(composer, kAXValueAttribute) as? String)?.utf8.elementsEqual(text.utf8) == true else {
            let rollback = rollbackDraft()
            let refusal = gate ?? "send-not-ready"
            let code = ["approval-pending", "conversation-ambiguous"].contains(refusal) ? refusal : "send-not-ready"
            return failure(code, "Send not safely ready",
                           extra: ["reason": gate ?? "unknown", "textWritten": true, "submitted": false,
                                   "rollbackAttempted": rollback.attempted, "rollbackVerified": rollback.verified])
        }
        let sentModel = currentModel(t.nodes) ?? ""
        let beforeIds = Set(t.nodes.filter(isConversationButton).compactMap { conversationID($0.ident) })
        let marker = promptMarker(text)
        // Final check after the last AX read. Never reinterpret a failure after AXPress.
        if let code = sessionBlockCode(readSessionState()) {
            let rollback = rollbackDraft()
            return failure(code, "macOS session unavailable before Send",
                           extra: ["textWritten": true, "submitted": false,
                                   "rollbackAttempted": rollback.attempted, "rollbackVerified": rollback.verified])
        }
        sendAttempted = true
        let pressed = press(t.elements[si])
        let sentAt = Date()
        var started = false
        var confirmedIdentity: [String: Any]?
        let confirmed = poll(8) { end in
            let now = w.read(until: end, beforeSend: false)
            if mode == "reply" && !confirmFocusGate(now.nodes, selection: now.selection, target: target) { return false }
            let ev = sendEvidence(now.nodes, complete: now.complete)
            guard now.complete, w.sameWindow() else { return false }
            let (tagged, newSelected) = newTaskEvidence(now.nodes, marker: marker, beforeIds: beforeIds,
                                                        selectedId: now.selection.id)
            let emptied = ev.emptied && now.first { isComposer($0, mode: "reply") }.map {
                (attr(now.elements[$0], kAXValueAttribute) as? String) == ""
            } == true
            started = started || (ev.started && (mode == "reply" || tagged || (pressed && emptied && newSelected)))
            let okNow = sendConfirmed(pressed: pressed, started: started, emptied: emptied,
                                      elapsed: Date().timeIntervalSince(sentAt), newTask: mode == "new",
                                      tagged: tagged, newConversationSelected: newSelected)
            if okNow && mode == "new" {
                confirmedIdentity = sendIdentityProof(now.nodes, complete: now.complete, selection: now.selection, marker: marker)
            }
            return okNow
        }
        if confirmed {
            var payload: [String: Any] = [
                "submitted": true, "sendState": "confirmed", "started": started, "pressReported": pressed,
                "actualModelLabel": sentModel, "currentModel": sentModel, "modelSwitched": modelSwitched,
                "sidebarBefore": Array(beforeIds)
            ]
            if let proof = confirmedIdentity, let cid = proof["convId"] as? String, !cid.isEmpty {
                payload["confirmedConvId"] = cid
                payload["identityProof"] = proof
            }
            return success(payload)
        }
        return failure("send-unknown", "Send attempted but submission not confirmed, never retried", phase: "after-send",
                       extra: ["sendState": "unknown", "submissionUnconfirmed": true, "pressReported": pressed,
                               "sidebarBefore": Array(beforeIds)])
    }

    /// When Gemini is on the New chat page and momentarily shows a Stop button (e.g. right after
    /// a previous task finished or transitioned), wait briefly before concluding the page is busy.
    func waitIfNewChatBusy(_ w: DriverWindow, tree t: inout LiveTree, timeout: TimeInterval = 3.0) {
        runNewChatBusyWait(tree: &t) { accept in
            poll(timeout) { end in
                accept(w.read(until: end))
            }
        }
    }

    /// Detours from a zombie New chat page (where pressing New chat directly is a no-op in Gemini 1.159.5)
    /// to an existing inactive sidebar conversation, then verifies the detour page is clean to leave.
    func detourFromZombieNewChat(_ w: DriverWindow, tree t: inout LiveTree, preferredConvId: String = "") -> Bool {
        guard t.complete, isNewChatWindow(t.nodes), t.selection == .none,
              preflightRefusal(t) == nil, canNavigate(t, deadline: deadline) else { return false }
        if !t.nodes.contains(where: isConversationButton) {
            openSidebar(w, tree: &t)
            guard t.complete, isNewChatWindow(t.nodes), t.selection == .none,
                  preflightRefusal(t) == nil, canNavigate(t, deadline: deadline) else { return false }
        }
        guard let idx = pickDetourRowIndex(t.nodes, preferredConvId: preferredConvId),
              prepareAX(t.elements[idx], until: deadline),
              w.sameWindow() else { return false }
        uiMutated = true
        guard press(t.elements[idx]) else { return false }
        let leftNewChat = poll(2.5) { end in
            t = w.read(until: end)
            return t.complete && t.selection != .none && !isNewChatWindow(t.nodes)
        }
        guard leftNewChat, w.sameWindow(),
              leaveGuard(t.nodes) == nil,
              resolveComposer(t, mode: "reply") == nil,
              canNavigate(t, deadline: deadline) else { return false }
        return true
    }

    /// Explicitly presses New chat after an early-stop rollback cleared the composer, breaking Gemini's
    /// internal SwiftUI binding to the rolled-back conversation so the next task cannot write into it.
    func resetToFreshNewChat(_ w: DriverWindow, preferredConvId: String = "") -> Bool {
        var t = w.read()
        guard t.complete, preflightRefusal(t) == nil, canNavigate(t, deadline: deadline) else { return false }
        if isNewChatWindow(t.nodes) && t.selection == .none {
            guard detourFromZombieNewChat(w, tree: &t, preferredConvId: preferredConvId) else { return false }
        }
        let idx = t.first { isNewChatButton($0) && !$0.ident.hasPrefix("sidebar.") } ?? t.first(isNewChatButton)
        guard let nc = idx, t.nodes[nc].enabled, prepareAX(t.elements[nc], until: deadline),
              w.sameWindow() else { return false }
        uiMutated = true
        let pressed = press(t.elements[nc])
        guard pressed else { return false }
        return poll(2.5) { end in
            t = w.read(until: end)
            return t.complete && t.selection == .none && isNewChatWindow(t.nodes)
        }
    }

    func prepareNewTask(_ w: DriverWindow, tree t: inout LiveTree, forceNewChat: Bool = false,
                        detourConvId: String = "") -> [String: Any]? {
        if let code = preflightRefusal(t) { return failure(code, "Composer is protected", extra: preflightExtra(code, t)) }
        if !isNewChatWindow(t.nodes) || forceNewChat {
            if hasCustomizeMarker(t.nodes) {
                guard w.canLeaveCustomize(t) else { return failure("composer-unverified", "Cannot safely leave Customize") }
            } else {
                if let code = resolveComposer(t, mode: "reply") ?? leaveGuard(t.nodes) {
                    return failure(code, "Current composer holds user content", extra: preflightExtra(code, t))
                }
                guard canNavigate(t, deadline: deadline) else { return failure("composer-unverified", "Cannot verify empty composer") }
            }
            if forceNewChat && isNewChatWindow(t.nodes) && t.selection == .none {
                if media { navigationAttempted = true }
                guard detourFromZombieNewChat(w, tree: &t, preferredConvId: detourConvId) else {
                    return failure("new-chat-failed", "Could not leave zombie New chat before reset")
                }
            }
            func findNewChatIndex(_ tree: LiveTree) -> Int? {
                tree.first { isNewChatButton($0) && !$0.ident.hasPrefix("sidebar.") } ?? tree.first(isNewChatButton)
            }
            guard let nc = findNewChatIndex(t), t.nodes[nc].enabled, prepareAX(t.elements[nc], until: deadline) else {
                return failure("no-new-chat", "New chat control unavailable", fallbackAllowed: true)
            }
            uiMutated = true
            if media { navigationAttempted = true }
            let wasAlreadyNewChat = isNewChatWindow(t.nodes)
            let initialSelection = t.selection
            let initialFolder = t.folder
            let isReadyNewChat: (LiveTree) -> Bool = { tree in
                tree.complete && tree.selection == .none && isNewChatWindow(tree.nodes)
            }
            let outcome = executeNewChatPressFlow(
                initialSelection: initialSelection,
                initialFolder: initialFolder,
                forceNewChat: forceNewChat && wasAlreadyNewChat,
                pressFirst: {
                    let ok = press(t.elements[nc])
                    if ok && wasAlreadyNewChat { Thread.sleep(forTimeInterval: 0.25) }
                    return ok
                },
                pollAfterPress: { wait in
                    poll(wait) { end in
                        t = w.read(until: end)
                        return isReadyNewChat(t)
                    }
                },
                refreshTree: {
                    t = w.read()
                    return t
                },
                canNavigateCurrent: { fresh in
                    hasCustomizeMarker(fresh.nodes) ? w.canLeaveCustomize(fresh) : canNavigate(fresh, deadline: deadline)
                },
                pressSecond: { fresh in
                    guard let nc2 = findNewChatIndex(fresh), fresh.nodes[nc2].enabled,
                          prepareAX(fresh.elements[nc2], until: deadline) else { return nil }
                    let ok = press(fresh.elements[nc2])
                    if ok && wasAlreadyNewChat { Thread.sleep(forTimeInterval: 0.25) }
                    return ok
                }
            )
            switch outcome {
            case .opened: break
            case .refuse(let code): return failure(code, "Current composer holds user content")
            case .pressFailed: return failure("no-new-chat", "New chat press failed")
            case .didNotAppear: return failure("new-chat-failed", "New chat window did not appear")
            }
            if forceNewChat && !w.sameWindow() {
                return failure("window-changed", "Gemini window changed during forced New chat reset")
            }
            clearStrayBlank(w, tree: &t)
        }
        waitIfNewChatBusy(w, tree: &t)
        func hasTask(_ tree: LiveTree) -> Bool {
            tree.complete && tree.first { isComposer($0, mode: "new", in: tree.nodes) } != nil
        }
        if !hasTask(t) && t.first(isTaskModeButton) == nil {
            _ = poll(2.5) { end in
                t = w.read(until: end)
                return hasTask(t) || (t.complete && t.first(isTaskModeButton) != nil)
            }
        }
        if let code = preflightRefusal(t) { return failure(code, "Composer is protected", extra: preflightExtra(code, t)) }
        if let code = resolveComposer(t, mode: "reply") { return failure(code, "无法确认唯一的空输入框", extra: preflightExtra(code, t)) }
        if hasTask(t) { return nil }
        if let code = taskSwitchGate(t.nodes, complete: t.complete, selection: t.selection) {
            return failure(code, "Task mode not safely available", fallbackAllowed: !protectionCodes.contains(code))
        }
        guard canNavigate(t, deadline: deadline) else { return failure("composer-unverified", "Cannot verify empty composer") }
        guard let tb = t.first(isTaskModeButton), prepareAX(t.elements[tb], until: deadline) else {
            return failure("task-mode-missing", "Task mode button unavailable", fallbackAllowed: true)
        }
        markTaskSwitch()
        guard press(t.elements[tb]) else { return failure("task-mode-missing", "Task button press failed") }
        guard poll(5.0, { end in
            t = w.read(until: end)
            return hasTask(t) && isNewChatWindow(t.nodes) && t.selection == .none
        }) else {
            let code = resolveComposer(t, mode: "new") ?? "selection-unconfirmed"
            return failure(code, "任务输入框尚未就绪", extra: preflightExtra(code, t))
        }
        return nil
    }

    /// Reads the live composer AXValue when the tree has a single reply/new-chat composer.
    func readUniqueComposerDraft(_ w: DriverWindow, tree t: LiveTree) -> (composer: AXUIElement, draft: String)? {
        let inputs = t.nodes.indices.filter { isComposer(t.nodes[$0], mode: "reply") }
        guard inputs.count == 1 else { return nil }
        let composer = t.elements[inputs[0]]
        guard prepareAX(composer, until: deadline),
              let draft = attr(composer, kAXValueAttribute) as? String else { return nil }
        return (composer, draft)
    }

    /// Centralized TOCTOU-safe clear: checks window identity first, then re-reads AXValue on the same
    /// composer immediately before byte-for-byte comparison and mutation.
    func clearExactRestoredDraft(_ w: DriverWindow, composer: AXUIElement, expectedDraft: String, sent: [String]) -> Bool {
        guard w.sameWindow(), prepareAX(composer, until: deadline) else { return false }
        let current = attr(composer, kAXValueAttribute) as? String
        guard restoredDraftUnchanged(expected: expectedDraft, current: current, sent: sent) else { return false }
        uiMutated = true
        nonNavigationMutation = true
        composerCleared = true
        _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
        return w.sameWindow() && (attr(composer, kAXValueAttribute) as? String) == ""
    }

    /// Clears only this task's own prompt. Left there it would look like a user draft and block every later task.
    /// Reports both whether the restored prompt was cleared and whether a delayed New-chat rollback was observed.
    func clearRestoredPrompt(_ w: DriverWindow, target: FocusTarget, sent: [String], wait: TimeInterval,
                             newChatSent: [String] = []) -> (cleared: Bool, observedNewChatRollback: Bool) {
        guard !sent.isEmpty || !newChatSent.isEmpty else { return (false, false) }
        var cleared = false
        var observedNewChatRollback = false
        _ = poll(wait) { end in
            let t = w.read(until: end, targetConvId: target.convId, allowControlsComplete: true)
            guard t.complete || t.controlsComplete else { return false }
            let onTarget = !sent.isEmpty && confirmFocusGate(t.nodes, selection: t.selection, target: target)
            guard let (composer, draft) = readUniqueComposerDraft(w, tree: t), !draft.isEmpty else { return false }
            if onTarget {
                guard isRestoredPrompt(draft, sent: sent) else { return true }
                cleared = clearExactRestoredDraft(w, composer: composer, expectedDraft: draft, sent: sent)
                return true
            }
            guard isRestoredToNewChat(t.nodes, complete: t.complete, selection: t.selection, target: target, sent: newChatSent, draft: draft) else {
                return false
            }
            observedNewChatRollback = true
            cleared = clearExactRestoredDraft(w, composer: composer, expectedDraft: draft, sent: newChatSent)
            return true
        }
        return (cleared, observedNewChatRollback)
    }

    func stop(_ a: [String: Any]) throws -> [String: Any] {
        let w = try DriverWindow(a, ctx: self)
        let target = FocusTarget(a)
        let sent = a["sentTexts"] as? [String] ?? []
        let newChatSent = a["newChatSentTexts"] as? [String] ?? []
        var t = w.read(targetConvId: target.convId, allowControlsComplete: true)
        // Stopping a newly sent chat within ~1s can cause Gemini to roll back to New chat with THIS run's
        // exact mode:new prompt restored in the composer. Clear only our exact restored prompt before focusConversation.
        if (t.complete || t.controlsComplete),
           let (composer, draft) = readUniqueComposerDraft(w, tree: t),
           isRestoredToNewChat(t.nodes, complete: t.complete, selection: t.selection, target: target, sent: newChatSent, draft: draft) {
            let cleared = clearExactRestoredDraft(w, composer: composer, expectedDraft: draft, sent: newChatSent)
            guard cleared else {
                return failure("stop-unconfirmed", "Restored prompt could not be cleared from New chat",
                               phase: "after-stop")
            }
            let freshPressed = resetToFreshNewChat(w, preferredConvId: target.convId)
            return success(["stopped": true, "alreadyStopped": true, "restoredPromptCleared": true,
                            "rolledBackToNewChat": true, "freshChatPressed": freshPressed,
                            "hasPendingApproval": false])
        }
        if let error = focusConversation(w, tree: &t, target: target, allowFocus: a["allowFocus"] as? Bool ?? false,
                                         allowControlsComplete: true, ctx: self) { return error }
        // An unanswered folder request counts as idle, and only Cancel closes it. Allow is never pressed.
        if target.tagOnly, let cancel = folderDialogCancel(t.nodes) {
            guard prepareAX(t.elements[cancel], until: deadline) else { return failure("dialog-not-closed", "Cancel unavailable") }
            uiMutated = true
            _ = press(t.elements[cancel])
            guard poll(4, { end in
                t = w.read(until: end, targetConvId: target.convId, allowControlsComplete: true)
                return (t.complete || t.controlsComplete) && folderDialogCancel(t.nodes) == nil
                    && confirmFocusGate(t.nodes, selection: t.selection, target: target)
            }) else { return failure("dialog-not-closed", "Folder dialog is still open") }
        }
        switch stopDecision(t.nodes, complete: t.complete, selection: t.selection,
                            convId: target.convId, controlsComplete: t.controlsComplete) {
        case "already-stopped":
            if t.complete {
                let res = clearRestoredPrompt(w, target: target, sent: sent, wait: 0.3, newChatSent: newChatSent)
                if res.observedNewChatRollback && !res.cleared {
                    return failure("stop-unconfirmed", "Restored prompt could not be cleared from New chat", phase: "after-stop")
                }
                let freshPressed = res.observedNewChatRollback && res.cleared ? resetToFreshNewChat(w, preferredConvId: target.convId) : false
                return success(["stopped": true, "alreadyStopped": true, "restoredPromptCleared": res.cleared,
                                "rolledBackToNewChat": res.observedNewChatRollback,
                                "freshChatPressed": freshPressed, "hasPendingApproval": false])
            }
            // Truncated tree with controlsComplete: require >= 800ms dual sampling and no pending approval controls.
            guard !hasPendingApproval(t.nodes) else {
                return failure("idle-unverified", "Pending approval control visible on truncated tree")
            }
            let firstSampleAt = Date()
            let waitRem = min(0.85, max(0, deadline.timeIntervalSinceNow - 0.5))
            if waitRem > 0 { Thread.sleep(forTimeInterval: waitRem) }
            let t2 = w.read(targetConvId: target.convId, allowControlsComplete: true)
            let elapsedMs = Int(Date().timeIntervalSince(firstSampleAt) * 1000)
            if stopIdleConfirmed(first: t, second: t2, elapsedMs: elapsedMs, convId: target.convId) {
                let res = clearRestoredPrompt(w, target: target, sent: sent, wait: 0.3, newChatSent: newChatSent)
                if res.observedNewChatRollback && !res.cleared {
                    return failure("stop-unconfirmed", "Restored prompt could not be cleared from New chat", phase: "after-stop")
                }
                let freshPressed = res.observedNewChatRollback && res.cleared ? resetToFreshNewChat(w, preferredConvId: target.convId) : false
                return success(["stopped": true, "alreadyStopped": true, "restoredPromptCleared": res.cleared,
                                "rolledBackToNewChat": res.observedNewChatRollback,
                                "freshChatPressed": freshPressed, "hasPendingApproval": false])
            }
            return failure("idle-unverified", "Could not verify idle conversation on truncated tree")
        case "press": break
        default: return failure("idle-unverified", "Could not verify idle conversation")
        }
        guard let si = t.first(isStopButton), t.nodes[si].enabled, prepareAX(t.elements[si], until: deadline) else {
            return failure("idle-unverified", "Stop unavailable")
        }
        uiMutated = true
        _ = press(t.elements[si])
        var firstIdleSample: (LiveTree, Date)?
        var rolledBackToNewChat = false
        let ok = poll(4) { end in
            t = w.read(until: end, targetConvId: target.convId, allowControlsComplete: true)
            let usable = t.complete || t.controlsComplete
            guard usable else {
                firstIdleSample = nil
                return false
            }
            if let (_, draft) = readUniqueComposerDraft(w, tree: t),
               isRestoredToNewChat(t.nodes, complete: t.complete, selection: t.selection, target: target, sent: newChatSent, draft: draft) {
                firstIdleSample = nil
                rolledBackToNewChat = true
                return true
            }
            guard confirmFocusGate(t.nodes, selection: t.selection, target: target) else {
                firstIdleSample = nil
                return false
            }
            let dec = stopDecision(t.nodes, complete: t.complete, selection: t.selection,
                                   convId: target.convId, controlsComplete: t.controlsComplete)
            guard dec == "already-stopped" else {
                firstIdleSample = nil
                return false
            }
            if t.complete { return true }
            guard !hasPendingApproval(t.nodes) else {
                firstIdleSample = nil
                return false
            }
            if let (first, at) = firstIdleSample {
                let elapsedMs = Int(Date().timeIntervalSince(at) * 1000)
                return stopIdleConfirmed(first: first, second: t, elapsedMs: elapsedMs, convId: target.convId)
            }
            firstIdleSample = (t, Date())
            return false
        }
        if ok {
            let res = clearRestoredPrompt(w, target: target, sent: sent, wait: 1.5, newChatSent: newChatSent)
            let observedRollback = rolledBackToNewChat || res.observedNewChatRollback
            if observedRollback && !res.cleared {
                return failure("stop-unconfirmed",
                               "Stop rolled back to New chat but restored prompt could not be cleared",
                               phase: "after-stop", extra: ["clickedStop": true, "rolledBackToNewChat": true])
            }
            let freshPressed = observedRollback && res.cleared ? resetToFreshNewChat(w, preferredConvId: target.convId) : false
            return success(["stopped": true, "clickedStop": true, "restoredPromptCleared": res.cleared,
                            "rolledBackToNewChat": observedRollback, "freshChatPressed": freshPressed,
                            "hasPendingApproval": false])
        }
        return failure("stop-unconfirmed", "Stop attempted but target idle state unconfirmed",
                       phase: "after-stop", extra: ["clickedStop": true])
    }
}


func spaceState(fullscreen: Bool, visible: Bool, minimized: Bool) -> String {
    if minimized { return "minimized" }
    if fullscreen { return "isolated-fullscreen" }
    return visible ? "shared-space" : "isolated-space"
}

enum SpaceAction { case unchanged, manual, write }
func spaceAction(fullscreen: Bool, visible: Bool, isolate: Bool) -> SpaceAction {
    if !fullscreen && !visible { return .manual }
    return fullscreen == isolate ? .unchanged : .write
}

// The synchronous result is diagnostic only. Gemini can report -25205 and still enter fullscreen.
// Only the read closure is repeated. A monotonic clock keeps the animation floor independent of wall time.
func changeFullScreenOnce(_ desired: Bool, write: () -> AXError,
                          poll: (() -> Bool) -> Bool, read: @escaping () -> Bool?,
                          now: @escaping () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }) -> (AXError, Bool) {
    let start = now()
    let error = write()
    let confirmed = poll {
        read() == desired && now() - start >= 1_400_000_000
    }
    return (error, confirmed)
}

func mayReturnToUser(_ top: FocusTop, activeAllowed: Bool, matched: Bool, interacted: Bool) -> Bool {
    top != .other && activeAllowed && matched && !interacted
}

// Only activation of the captured front application may switch back to the original Space.
// Recall normally leaves it in front already, so never activate it on that path.
func restoreOriginalSpace(_ user: UserWindow?, gemini: pid_t, isolate: Bool, deadline: Date) -> (Bool, String) {
    guard let user, let start = user.startUs else { return (false, "no-original-window") }
    func current() -> FocusTop {
        guard let t = topWindow() else { return .other }
        if t.pid == user.pid && t.number == user.number { return .original }
        return t.pid == gemini ? .gemini : .other
    }
    func safe() -> Bool {
        guard sessionBlockCode(readSessionState()) == nil,
              prepareAX(user.element, until: min(deadline, Date().addingTimeInterval(0.4))),
              axElementWindowId(user.element) == CGWindowID(user.number),
              let active = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return false }
        return mayReturnToUser(current(), activeAllowed: active == gemini || active == user.pid,
                               matched: processStartUs(user.pid) == start, interacted: userInteractedSince(user.inputBaseline))
    }
    guard safe() else { return (false, "focus-changed") }
    if current() == .original && (!isolate || NSWorkspace.shared.frontmostApplication?.processIdentifier == user.pid) {
        return (true, "already-front")
    }
    guard current() == .gemini || (isolate && current() == .original) else { return (false, "focus-changed") }
    if isolate {
        guard NSRunningApplication(processIdentifier: user.pid)?.activate(options: []) == true else {
            return (false, "activation-failed")
        }
    }
    guard safe(), isolate || current() == .gemini else { return (false, "focus-changed") }
    _ = AXUIElementPerformAction(user.element, kAXRaiseAction as CFString)
    let end = min(deadline, Date().addingTimeInterval(1.5))
    while Date() < end && !userInteractedSince(user.inputBaseline) {
        if current() == .original { return (true, "restored") }
        Thread.sleep(forTimeInterval: 0.08)
    }
    return (false, "return-unconfirmed")
}

// Reserve the animation floor, focus restoration and AX recovery before the single write.
func spaceWriteBudget(_ operationEnd: Date, deadlineMs: Double?, now: Date = Date()) -> Bool {
    guard let deadlineMs, deadlineMs.isFinite else { return false }
    return min(operationEnd, Date(timeIntervalSince1970: deadlineMs / 1000)).timeIntervalSince(now) >= 10
}

func spaceCommand(_ op: String, _ args: [String: Any], ctx: OperationContext) -> [String: Any] {
    let started = DispatchTime.now().uptimeNanoseconds
    let status = op == "space-status", isolate = op == "isolate-space"
    var state = "unknown", reachable = false, changed = false, returned = false, reason = ""
    var fullscreen: Bool?
    let stage = UserDefaults.standard.persistentDomain(forName: "com.apple.WindowManager")?["GloballyEnabled"] as? Bool ?? false
    let swoosh = UserDefaults.standard.persistentDomain(forName: "com.apple.dock")?["workspaces-auto-swoosh"] as? Bool ?? true
    func result(_ code: String? = nil, _ message: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "operation": op, "ok": code == nil, "state": state, "reachable": reachable,
            "fullscreen": fullscreen as Any? ?? NSNull(), "autoSwoosh": swoosh, "stageManagerEnabled": stage,
            "changed": changed, "returned": returned, "returnReason": reason,
            "canIsolate": code == nil && state == "shared-space",
            "canRecall": code == nil && state == "isolated-fullscreen",
            "elapsedMs": Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
        ]
        if let code { out["code"] = code; out["message"] = message ?? code }
        return out
    }
    if let code = sessionBlockCode(readSessionState()) { return result(code) }
    guard AXIsProcessTrusted() else { state = "ax-not-trusted"; return result(state) }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").filter { !$0.isTerminated }
    guard !apps.isEmpty else { state = "not-running"; return result("gemini-not-running") }
    guard apps.count == 1, let app = apps.first else { return result("window-ambiguous") }
    let pid = app.processIdentifier
    guard let start = processStartUs(pid), status || (args["pid"] as? Int == Int(pid) && parseExpectedStartUs(args) == start)
        else { return result("window-identity-mismatch") }
    let inventory: GeminiInventory
    do { inventory = try verifiedInventory(pid, deadline: ctx.deadline, checkSheets: true) }
    catch DriverError.code(let code, let msg, _) {
        state = code == spaceUnreachable ? "needs-activation" : "transitioning"
        return result(code, msg)
    } catch { return result(incompleteInventory) }
    guard !inventory.blocked else { return result("approval-pending") }
    guard inventory.windows.count == 1, let window = inventory.windows.first else { return result("window-ambiguous") }
    guard let id = axElementWindowId(window), status || args["windowId"] as? Int == Int(id) else {
        return result("window-identity-mismatch")
    }
    guard let minimized = inventory.minimized[0] else { return result(incompleteInventory) }
    reachable = true
    if minimized { state = "minimized"; return result("gemini-minimized") }
    if app.isHidden { state = "needs-activation"; return result("gemini-hidden") }
    func visible() -> Bool? {
        guard let row = cgWindows(pid)?.first(where: { $0[kCGWindowNumber as String] as? UInt32 == id }) else { return nil }
        return row[kCGWindowIsOnscreen as String] as? Bool ?? false
    }
    func readFull(_ el: AXUIElement, until end: Date) -> (AXError, Bool?) {
        var raw: CFTypeRef?
        guard prepareAX(el, until: end) else { return (.cannotComplete, nil) }
        let err = AXUIElementCopyAttributeValue(el, "AXFullScreen" as CFString, &raw)
        return (err, raw as? Bool)
    }
    guard let full = readFull(window, until: ctx.deadline).1, let onScreen = visible() else {
        state = "transitioning"; return result(incompleteInventory)
    }
    fullscreen = full
    state = spaceState(fullscreen: full, visible: onScreen, minimized: false)
    if status { return result() }
    switch spaceAction(fullscreen: full, visible: onScreen, isolate: isolate) {
    case .manual: return result("gemini-space-manual-desktop")
    case .unchanged: return result()
    case .write: break
    }

    ctx.rememberUserWindow(besides: pid)
    let latest = geminiInventory(pid, deadline: ctx.deadline, checkSheets: true)
    guard latest.complete, latest.windows.count == 1, latest.minimized[0] == false,
          axElementWindowId(latest.windows[0]) == id, processStartUs(pid) == start,
          !app.isHidden, readFull(window, until: ctx.deadline).1 == full, visible() == onScreen
          else { return result("window-identity-mismatch") }
    if latest.blocked { return result("approval-pending") }
    if let original = ctx.userWindow {
        guard let current = topWindow(), current.pid == original.pid, current.number == original.number,
              !userInteractedSince(original.inputBaseline) else { return result("input-busy") }
    }
    if let code = sessionBlockCode(readSessionState()) { return result(code) }
    guard prepareAX(window, until: ctx.deadline),
          spaceWriteBudget(ctx.deadline, deadlineMs: args["deadlineMs"] as? Double) else {
        return result("gemini-space-transition-timeout")
    }
    let confirmationEnd = min(ctx.deadline.addingTimeInterval(-8), Date().addingTimeInterval(7))
    let (write, confirmed) = changeFullScreenOnce(isolate, write: {
        AXUIElementSetAttributeValue(window, "AXFullScreen" as CFString, isolate ? kCFBooleanTrue : kCFBooleanFalse)
    }, poll: { condition in
        ctx.poll(confirmationEnd.timeIntervalSinceNow) { _ in condition() }
    }, read: { readFull(window, until: confirmationEnd).1 })
    guard confirmed else {
        state = "transitioning"; fullscreen = nil; reachable = false
        return result("gemini-space-transition-timeout", "AXFullScreen unconfirmed (AXError \(write.rawValue))")
    }
    fullscreen = isolate
    changed = true
    (returned, reason) = restoreOriginalSpace(ctx.userWindow, gemini: pid, isolate: isolate,
                                               deadline: min(ctx.deadline.addingTimeInterval(-6), Date().addingTimeInterval(2)))
    let end = min(ctx.deadline, Date().addingTimeInterval(6))
    var delay = 0.1
    reachable = false
    while Date() < end {
        guard processStartUs(pid) == start else { return result("window-identity-mismatch") }
        let fresh = geminiInventory(pid, deadline: end)
        if fresh.blocked { state = "transitioning"; return result("approval-pending") }
        if fresh.complete, let target = fresh.windows.first(where: { axElementWindowId($0) == id }) {
            let (error, value) = readFull(target, until: end)
            if error == .success, value == isolate, let visibleNow = visible() {
                reachable = true
                state = spaceState(fullscreen: isolate, visible: visibleNow, minimized: false)
                return result()
            }
            if error != .cannotComplete && error != .success { break }
        }
        Thread.sleep(forTimeInterval: min(delay, max(0, end.timeIntervalSinceNow)))
        delay = min(0.8, delay * 2)
    }
    state = "transitioning"
    return result(incompleteInventory)
}

func probe() -> [String: Any] {
    let start = DispatchTime.now()
    let trusted = AXIsProcessTrusted()
    let pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS")
        .first(where: { !$0.isTerminated })?.processIdentifier ?? 0
    var count = 0
    var capable = false
    var timedOut = false
    if trusted && pid > 0 {
        final class Box: @unchecked Sendable { var count = 0 }
        let box = Box()
        let probeDeadline = Date().addingTimeInterval(0.25)
        let readWindows = DispatchWorkItem {
            box.count = geminiInventory(pid, deadline: probeDeadline, probeOnly: true).windows.count
        }
        let waitStart = DispatchTime.now()
        DispatchQueue.global(qos: .userInitiated).async(execute: readWindows)
        var observer: AXObserver?
        capable = AXObserverCreate(pid, { _, _, _, _ in }, &observer) == .success && observer != nil
        if readWindows.wait(timeout: waitStart + .milliseconds(250)) == .success {
            count = box.count
        } else {
            timedOut = true
        }
    }
    return ["ok": true, "axTrusted": trusted, "appRunning": pid > 0, "pid": pid,
            "windowCount": count, "windowReachable": count > 0, "windowTimedOut": timedOut,
            "observerCapable": capable,
            "elapsedMs": Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000]
}

func evaluateAccessRequest(checkTrusted: () -> Bool, promptTrusted: () -> Bool) -> [String: Any] {
    if checkTrusted() {
        return ["ok": true, "trusted": true, "prompted": false]
    }
    let trusted = promptTrusted()
    return ["ok": true, "trusted": trusted, "prompted": true]
}

func requestAccess() -> [String: Any] {
    evaluateAccessRequest(
        checkTrusted: { AXIsProcessTrusted() },
        promptTrusted: {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            return AXIsProcessTrustedWithOptions(options)
        }
    )
}

struct RefreshBatch {
    let debounceMs: Int
    let maxWaitMs: Int
    private var first: Int?
    private(set) var due: Int?
    var dirty: Bool { first != nil }

    init(_ args: [String: Any]) {
        debounceMs = min(3000, max(1, args["debounceMs"] as? Int ?? 200))
        maxWaitMs = min(3000, max(debounceMs, args["maxWaitMs"] as? Int ?? 800))
    }
    mutating func mark(at now: Int) -> Int {
        if first == nil { first = now }
        let deadline = min(now + debounceMs, (first ?? now) + maxWaitMs)
        due = deadline
        return deadline
    }
    mutating func clear() { first = nil; due = nil }
}

func unregisterNotifications<E>(
    entries: [(E, String)],
    budgetSec: TimeInterval = 0.2,
    now: () -> Date = { Date() },
    remove: (E, String) -> Void
) -> Int {
    let deadline = now().addingTimeInterval(max(0, budgetSec))
    var removed = 0
    for (el, name) in entries {
        if now() >= deadline { break }
        remove(el, name)
        removed += 1
    }
    return removed
}

// AX callbacks and all dispatch handlers run on the main thread; AX tree scans run off-main-thread
// on a serial utility queue so main-thread lifetime guards and AX notifications stay responsive.
final class ConversationObserver {
    let ctx: OperationContext
    let parentPid: pid_t
    let pid: pid_t
    let options: [String: Any]
    let scanQueue = DispatchQueue(label: "tensa.native.ax.scan", qos: .utility)
    var driverWindow: DriverWindow?
    var window: AXUIElement?
    var observer: AXObserver?
    var registeredNotifications: [(AXUIElement, String)] = []
    var sources: [DispatchSourceProtocol] = []
    var debounce: DispatchSourceTimer?
    var batch: RefreshBatch
    var deadline: CFRunLoopTimer?
    var filtered = false
    var last: (String, Bool, Bool, String, String)?
    var ticks = 0
    var stopping = false
    var scanInFlight = false
    var dirtyAgain = false
    var generation: UInt64 = 0
    var lastScanMs = 0
    var consecutiveRootFailures = 0

    init(_ args: [String: Any], ctx: OperationContext) {
        self.ctx = ctx
        options = args
        parentPid = (args["parentPid"] as? Int).flatMap { pid_t(exactly: $0) } ?? getppid()
        pid = (args["pid"] as? Int).flatMap { pid_t(exactly: $0) } ?? 0
        batch = RefreshBatch(args)
    }

    func shutdown() -> Never {
        stopping = true
        generation &+= 1
        if let observer {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
            let entries = registeredNotifications
            registeredNotifications.removeAll(keepingCapacity: false)
            _ = unregisterNotifications(entries: entries, budgetSec: 0.2) { el, name in
                _ = AXObserverRemoveNotification(observer, el, name as CFString)
            }
            self.observer = nil
        }
        if let deadline { CFRunLoopTimerInvalidate(deadline) }
        for source in sources { source.cancel() }
        out(["type": "end"])
        exit(0)
    }

    func watchExit(_ process: pid_t) {
        let source = DispatchSource.makeProcessSource(identifier: process, eventMask: .exit, queue: .main)
        source.setEventHandler { self.shutdown() }
        sources.append(source)
        source.resume()
    }

    func installLifetimeGuards() {
        signal(SIGPIPE, SIG_IGN)
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { self.shutdown() }
            sources.append(source)
            source.resume()
        }
        guard parentPid > 1 && getppid() == parentPid else { shutdown() }
        watchExit(parentPid)
        guard getppid() == parentPid else { shutdown() }

        let flags = fcntl(STDIN_FILENO, F_GETFL)
        guard flags >= 0, fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK) == 0 else { shutdown() }
        let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
        input.setEventHandler {
            var byte: UInt8 = 0
            let n = Darwin.read(STDIN_FILENO, &byte, 1)
            if n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR) { self.shutdown() }
        }
        sources.append(input)
        input.resume()
        let seconds = max(0, ctx.deadline.timeIntervalSinceNow)
        deadline = CFRunLoopTimerCreateWithHandler(nil, CFAbsoluteTimeGetCurrent() + seconds, 0, 0, 0) { _ in
            self.shutdown()
        }
        CFRunLoopAddTimer(CFRunLoopGetMain(), deadline, .defaultMode)
    }

    func effectiveDebounceMs() -> Int {
        min(3000, max(batch.debounceMs, lastScanMs * 2))
    }

    func markDirty() {
        guard !stopping, let debounce else { return }
        if scanInFlight {
            dirtyAgain = true
            return
        }
        let now = Int(DispatchTime.now().uptimeNanoseconds / 1_000_000)
        let previous = batch.due
        let minDelay = effectiveDebounceMs()
        let due = max(batch.mark(at: now), now + minDelay)
        // A continuous burst must not cancel a delivery already queued at maxWait.
        guard due != previous else { return }
        debounce.schedule(deadline: DispatchTime(uptimeNanoseconds: UInt64(due) * 1_000_000))
    }

    func register() -> (Int, AXError) {
        guard let window else { return (0, .notificationUnsupported) }
        var ax: AXObserver?
        var error = AXObserverCreate(pid, { _, _, _, context in
            guard let context else { return }
            Unmanaged<ConversationObserver>.fromOpaque(context).takeUnretainedValue().markDirty()
        }, &ax)
        guard error == .success, let ax else { return (0, error) }
        let app = AXUIElementCreateApplication(pid)
        let groups: [(AXUIElement, [String])] = [
            (app, [kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification,
                   kAXTitleChangedNotification, kAXUIElementDestroyedNotification, kAXCreatedNotification]),
            (window, [kAXValueChangedNotification, "AXLayoutChanged", kAXCreatedNotification,
                      kAXUIElementDestroyedNotification])
        ]
        var count = 0
        registeredNotifications.removeAll(keepingCapacity: false)
        for (element, names) in groups {
            for name in names {
                let code = AXObserverAddNotification(ax, element, name as CFString, Unmanaged.passUnretained(self).toOpaque())
                if code == .success {
                    count += 1
                    registeredNotifications.append((element, name))
                } else {
                    error = code
                }
            }
        }
        if count > 0 {
            observer = ax
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(ax), .defaultMode)
        }
        return (count, error)
    }

    func handleScanResult(_ tree: LiveTree, elapsedMs: Int, sameWin: Bool, gen: UInt64) {
        guard !stopping, gen == generation else { return }
        guard getppid() == parentPid else { shutdown() }
        scanInFlight = false
        lastScanMs = elapsedMs

        if window != nil {
            let rootFailed = tree.ioError || (tree.timedOut && tree.nodes.isEmpty)
            if rootFailed {
                consecutiveRootFailures += 1
                if consecutiveRootFailures >= 2 && !sameWin {
                    out(["type": "window-lost", "reason": "window-identity-mismatch",
                         "at": Int(Date().timeIntervalSince1970 * 1000)])
                    shutdown()
                }
            } else {
                consecutiveRootFailures = 0
            }
        }

        let usable = window == nil || tree.complete || (tree.truncated && tree.controlsComplete)
        let selected = tree.selection.id ?? ""
        let targetConvId = options["targetConvId"] as? String ?? ""
        if usable {
            if !targetConvId.isEmpty && selected != targetConvId {
                if !filtered {
                    filtered = true
                    last = nil
                    out(["type": "state", "selectedConvId": selected, "selectionState": tree.selection.name,
                         "md": "", "hasStop": false, "complete": tree.complete,
                         "truncated": tree.truncated, "controlsComplete": tree.controlsComplete,
                         "sidebarBounded": tree.sidebarBounded, "filtered": true,
                         "at": Int(Date().timeIntervalSince1970 * 1000)])
                }
            } else {
                filtered = false
                let md = tree.markdown
                let key = (md, tree.complete, tree.controlsComplete, selected, tree.selection.name)
                if last == nil || last! != key {
                    last = key
                    out(["type": "state", "md": md, "selectedConvId": selected, "selectionState": tree.selection.name,
                         "hasStop": tree.first(isStopButton) != nil, "complete": tree.complete,
                         "truncated": tree.truncated, "controlsComplete": tree.controlsComplete,
                         "sidebarBounded": tree.sidebarBounded,
                         "at": Int(Date().timeIntervalSince1970 * 1000)])
                }
            }
        }

        if dirtyAgain, let debounce {
            dirtyAgain = false
            let delayMs = effectiveDebounceMs()
            let now = Int(DispatchTime.now().uptimeNanoseconds / 1_000_000)
            _ = batch.mark(at: now)
            debounce.schedule(deadline: .now() + .milliseconds(delayMs))
        }
    }

    func refresh() {
        guard !stopping else { return }
        guard getppid() == parentPid else { shutdown() }
        if scanInFlight {
            dirtyAgain = true
            return
        }
        batch.clear()
        guard let window else {
            // Offline lifecycle fixture: no app discovery, AX access or user content.
            ticks += 1
            var tree = LiveTree()
            tree.nodes = [NodeInfo(role: "AXStaticText", label: "tick \(ticks)")]
            handleScanResult(tree, elapsedMs: 0, sameWin: true, gen: generation)
            return
        }
        scanInFlight = true
        generation &+= 1
        let gen = generation
        let maxElements = options["maxElements"] as? Int ?? 2400
        let targetConvId = options["targetConvId"] as? String ?? ""
        let scanDeadline = min(ctx.deadline, Date().addingTimeInterval(3))
        let dw = driverWindow
        scanQueue.async { [weak self] in
            let startNs = DispatchTime.now().uptimeNanoseconds
            let tree = readTree(window, maxElements: maxElements, deadline: scanDeadline, targetConvId: targetConvId)
            let elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000)
            let rootFailed = tree.ioError || (tree.timedOut && tree.nodes.isEmpty)
            let sameWin = rootFailed ? (dw?.sameWindow() ?? false) : true
            DispatchQueue.main.async {
                self?.handleScanResult(tree, elapsedMs: elapsedMs, sameWin: sameWin, gen: gen)
            }
        }
    }

    func run(synthetic: Bool) throws {
        if !synthetic {
            let dw = try DriverWindow(options, ctx: ctx)
            driverWindow = dw
            window = dw.root
        }
        installLifetimeGuards()
        if pid > 1 {
            watchExit(pid)
            if kill(pid, 0) != 0 && errno == ESRCH { shutdown() }
        }
        let debounceTimer = DispatchSource.makeTimerSource(queue: .main)
        debounceTimer.setEventHandler { if self.batch.dirty { self.refresh() } }
        debounce = debounceTimer
        sources.append(debounceTimer)
        debounceTimer.resume()
        let (count, error) = register()
        let interval: Int
        if count == 0 {
            out(["type": "meta", "observerMode": "poll_fallback", "observerError": error.rawValue])
            interval = min(600_000, max(100, options["intervalMs"] as? Int ?? 500))
        } else {
            out(["type": "meta", "observerMode": "ax_observer", "registeredNotifications": count])
            interval = 3000
        }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now(), repeating: .milliseconds(interval))
        timer.setEventHandler { self.refresh() }
        sources.append(timer)
        timer.resume()
        CFRunLoopRun()
        shutdown()
    }
}

// MARK: - Local connector. Only navigation has a press operation. The user owns the dialog.
enum ConnectorNav: String, CaseIterable {
    case expand = "sidebar_toggle", customize = "Customize"
    case back = "tab_stop_back_header_Connectors", connectors = "customize_tab_connectors"
    case create = "tab_stop_Custom"

    func matches(_ n: NodeInfo) -> Bool {
        guard n.role == "AXButton", !n.inMenu else { return false }
        if self == .customize {
            return n.inSidebar && !n.ident.hasPrefix(conversationPrefix)
                && (n.ident.isEmpty || n.ident.hasPrefix("sidebar."))
                && ["Customize", "自定义", "自訂"].contains(n.desc)
        }
        return n.ident == rawValue
    }
}

let connectorFields = ["custom_mcp_local_name_text_field", "custom_mcp_local_description_text_field",
                       "custom_mcp_local_command_text_field"]
let connectorNext = "custom_mcp_url_next_button"
let connectorLocal = "custom_mcp_server_config_tab"
let connectorCloud = "custom_mcp_app_link_tab"
let connectorToggle = "custom_mcp_allow_full_file_access_toggle"
let connectorCancel = "custom_mcp_url_cancel_button"
let unsupportedForm = "connector-form-unsupported"
let unverifiedForm = "connector-prefill-unverified"

func connectorPressAccepted(_ error: AXError, for action: ConnectorNav) -> Bool {
    error == .success || (action == .customize && (error == .attributeUnsupported || error == .failure))
}
// Gemini 1.159 can open Customize despite -25205 or -25200. Verify the destination before proceeding.
func press(_ e: AXUIElement, for action: ConnectorNav) -> Bool {
    connectorPressAccepted(pressError(e), for: action)
}

func connectorError(_ code: String = unsupportedForm) -> DriverError { .code(code, "Connector setup stopped") }

func connectorIndex(_ nodes: [NodeInfo], _ id: String, roles: [String] = ["AXButton"]) throws -> Int {
    let hits = nodes.indices.filter { nodes[$0].ident == id }
    guard hits.count == 1, let i = hits.first, roles.contains(nodes[i].role) else { throw connectorError() }
    return i
}

func connectorTab(_ nodes: [NodeInfo]) -> Int? {
    guard let i = try? connectorIndex(nodes, ConnectorNav.connectors.rawValue),
          ConnectorNav.connectors.matches(nodes[i]), nodes[i].enabledExplicit, nodes[i].enabled else { return nil }
    return i
}

func sameConnectorTab(_ a: LiveTree, _ b: LiveTree) -> Bool {
    guard let i = connectorTab(a.nodes), let j = connectorTab(b.nodes) else { return false }
    return a.nodes[i].selected == b.nodes[j].selected && CFEqual(a.elements[i], b.elements[j])
}

func connectorListReady(_ nodes: [NodeInfo]) -> Bool {
    let headings = nodes.filter { $0.role == "AXHeading" && ["custom apps", "自定义应用", "自訂應用程式"].contains(norm($0.label)) }
    let reset = nodes.filter { $0.ident == "customize_connectors_reset_mcp_button" }
    // The empty list can omit the entire section. A partial section means the list is still loading.
    guard let tab = connectorTab(nodes), nodes[tab].selected else { return false }
    return headings.count == reset.count && headings.count <= 1
        && nodes.contains { ConnectorNav.create.matches($0) && $0.enabledExplicit && $0.enabled }
        && !nodes.contains { $0.role == "AXProgressIndicator" && !$0.inSidebar }
}

func connectorExists(_ nodes: [NodeInfo], name: String) -> Bool {
    nodes.contains { n in
        guard !n.inSidebar, !n.ident.hasPrefix("sidebar."), ["AXStaticText", "AXButton"].contains(n.role),
              !(n.ident.hasPrefix("tab_stop_item_row_") && n.ident.hasSuffix("_mcp")) else { return false }
        return [n.label, n.desc, n.title, n.value].contains { $0 == name || $0 == "@" + name }
    }
}

// Require each field to remain empty until its turn, including when SwiftUI replaces the controls.
func connectorForm(_ nodes: [NodeInfo], values: [String], written: Int) throws -> (fields: [Int], ready: Bool) {
    let local = try connectorIndex(nodes, connectorLocal)
    let cloud = try connectorIndex(nodes, connectorCloud)
    let next = try connectorIndex(nodes, connectorNext)
    _ = try connectorIndex(nodes, connectorCancel)
    _ = try connectorIndex(nodes, connectorToggle, roles: ["AXCheckBox", "AXToggle"])
    let fields = try connectorFields.map { try connectorIndex(nodes, $0, roles: ["AXTextField"]) }
    guard nodes[local].selected, !nodes[cloud].selected,
          !nodes.contains(where: { ["AXTextField", "AXTextArea", "AXComboBox", "AXSecureTextField"].contains($0.role)
              && !connectorFields.contains($0.ident) }) else { throw connectorError() }
    for (offset, i) in fields.enumerated() {
        guard nodes[i].enabled else { throw connectorError() }
        if offset < written {
            guard nodes[i].value.utf8.elementsEqual(values[offset].utf8) else { throw connectorError(unverifiedForm) }
        } else if !nodes[i].value.isEmpty { throw connectorError("connector-form-not-empty") }
    }
    if written == 0 && (!nodes[next].enabledExplicit || nodes[next].enabled) { throw connectorError() }
    return (fields, written == fields.count && nodes[next].enabledExplicit && nodes[next].enabled)
}

func hasCustomizeMarker(_ nodes: [NodeInfo]) -> Bool {
    isConnectorDetailsPage(nodes, hasComposer: false)
        || nodes.contains(where: ConnectorNav.connectors.matches) || nodes.contains(where: ConnectorNav.back.matches)
}

extension ScannedTree {
    var needsCustomizeRescan: Bool {
        (!complete || skippedStale) && hasCustomizeMarker(nodes) && !nodes.contains { $0.role == "AXTextArea" }
    }
}

func isSafeCustomizePage(_ tree: LiveTree) -> Bool {
    let nodes = tree.nodes
    guard tree.complete, !tree.skippedStale, tree.selection.reliable, tree.menus.isEmpty,
          hasCustomizeMarker(nodes), !isAuthScreen(nodes, hasComposer: false),
          !nodes.contains(where: { $0.role == "AXTextArea" || blockingWindow($0.role, "", $0.ident)
              || $0.ident.hasPrefix("custom_mcp_") || isStopButton($0) }),
          composerGuard(nodes, expectAttachments: 0) == nil else { return false }
    // composerGuard rejects awaitsApproval (including Always allow + Cancel).
    // Only the persistent permission choice by itself may remain.
    return !nodes.contains { isPendingApprovalControl($0) && !["always allow", "始终允许"].contains(norm($0.label)) }
}

func connectorBusy(_ nodes: [NodeInfo]) -> Bool {
    if nodes.contains(where: isStopButton) || awaitsApproval(nodes) { return true }
    // Connector details expose persistent "Always allow" choices even when no approval is pending.
    let composer = nodes.contains { isComposer($0, mode: "reply") }
    if !composer && hasCustomizeMarker(nodes) { return false }
    return leaveGuard(nodes) != nil || hasPendingApproval(nodes)
}

// A rejected or incomplete sample breaks a pair. Polling never repeats a mutation.
func waitConnectorTree(until deadline: Date, interval: TimeInterval = 0.08,
                       failure: String = unsupportedForm, read: (Date) throws -> LiveTree,
                       pair: ((LiveTree, LiveTree) -> Bool)? = nil,
                       accepts: ([NodeInfo]) throws -> Bool) throws -> LiveTree {
    var previous: LiveTree?
    while Date() < deadline {
        let tree = try read(deadline)
        guard tree.menus.isEmpty, !tree.nodes.contains(where: { ["AXSheet", "AXDialog", "AXSystemDialog"].contains($0.role) })
        else { throw connectorError() }
        if tree.timedOut || Date() >= deadline { break }
        if tree.complete, try accepts(tree.nodes) {
            guard let pair else { return tree }
            if let previous, pair(previous, tree) { return tree }
            previous = tree
        } else { previous = nil }
        Thread.sleep(forTimeInterval: min(interval, max(0, deadline.timeIntervalSinceNow)))
    }
    throw connectorError(failure)
}

func connectorRangeAtStart(_ raw: CFTypeRef?) throws -> Bool {
    var range = CFRange()
    guard let raw, CFGetTypeID(raw) == AXValueGetTypeID(),
          AXValueGetType(raw as! AXValue) == .cfRange,
          AXValueGetValue(raw as! AXValue, .cfRange, &range) else { throw connectorError(unverifiedForm) }
    return range.location == 0 && range.length == 0
}

// Retry field discovery only. A focus request and text insertion each happen at most once.
func waitForFieldEditor<Field>(until deadline: Date, interval: TimeInterval = 0.05,
                                 rebind: () throws -> Field?) throws -> Field {
    while Date() < deadline {
        Thread.sleep(forTimeInterval: min(interval, max(0, deadline.timeIntervalSinceNow)))
        guard Date() < deadline else { break }
        if let field = try rebind(), Date() < deadline { return field }
    }
    throw connectorError(unverifiedForm)
}

func prepareConnector(_ args: [String: Any], ctx: OperationContext) throws -> [String: Any] {
    ctx.connectorStage = "init"
    let keys: Set<String> = ["connectorName", "description", "command", "timeoutMs", "pid", "windowId", "expectedStartUs"]
    guard Set(args.keys).isSubset(of: keys),
          let name = args["connectorName"] as? String, name.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\z"#, options: .regularExpression) != nil,
          let description = args["description"] as? String, let command = args["command"] as? String,
          [description, command].allSatisfy({ !$0.isEmpty && $0.utf8.count <= 8192 && $0.rangeOfCharacter(from: .controlCharacters) == nil })
    else { throw connectorError("invalid-params") }
    let values = [name, description, command]
    let end = min(ctx.deadline, Date().addingTimeInterval(Double(max(1, args["timeoutMs"] as? Int ?? 22000)) / 1000))
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").filter { !$0.isTerminated }
    guard AXIsProcessTrusted(), apps.count == 1, let app = apps.first else { throw connectorError("connector-window-unavailable") }
    let pid = app.processIdentifier
    let initial = geminiInventory(pid, deadline: end, checkSheets: true)
    guard initial.complete, !initial.blocked, initial.windows.count == 1, let main = initial.windows.first,
          attr(main, kAXSubroleAttribute) as? String == "AXStandardWindow",
          let mainID = axElementWindowId(main), let start = processStartUs(pid) else { throw connectorError("connector-window-unavailable") }
    if args["pid"] != nil || args["windowId"] != nil || args["expectedStartUs"] != nil {
        guard args["pid"] as? Int == Int(pid), args["windowId"] as? Int == Int(mainID),
              parseExpectedStartUs(args) == start else { throw connectorError("window-identity-mismatch") }
    }
    let w = try DriverWindow(["pid": Int(pid), "windowId": Int(mainID), "expectedStartUs": NSNumber(value: start),
                              "exactStartUs": true], ctx: ctx)
    try w.requireInteractive()
    ctx.connectorStage = "activate"
    guard Date() < end, app.isActive || app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps]) else { throw connectorError("activation-failed") }
    let activationEnd = min(end, Date().addingTimeInterval(1.5))
    while !app.isActive && Date() < activationEnd { RunLoop.current.run(until: Date().addingTimeInterval(0.04)) }
    guard app.isActive else { throw connectorError("activation-failed") }
    var dialog: AXUIElement?
    func inventory(until deadline: Date) throws -> GeminiInventory {
        guard Date() < end, w.sameWindow(), app.isActive, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, sessionBlockCode(readSessionState()) == nil else {
            throw connectorError("connector-interrupted")
        }
        let inv = geminiInventory(pid, deadline: deadline, checkSheets: true)
        guard inv.windows.count <= 2, app.isActive, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              w.sameWindow(), !inv.complete || inv.windows.contains(where: { CFEqual($0, main) })
        else { throw connectorError("connector-interrupted") }
        return inv
    }
    func checkFocus(until deadline: Date) throws {
        let inv = try inventory(until: deadline)
        guard inv.complete, let focus = inv.focused, CFEqual(focus, dialog ?? main),
              inv.windows.count == (dialog == nil ? 1 : 2), dialog != nil || !inv.blocked,
              Date() < deadline else { throw connectorError("connector-interrupted") }
    }
    func readConnectorTree(until deadline: Date) throws -> LiveTree {
        try checkFocus(until: deadline)
        return readTree(dialog ?? main, maxElements: 4000, deadline: deadline, scope: .connector)
    }
    func waitFor(until deadline: Date? = nil, interval: TimeInterval = 0.08,
                 failure: String = unsupportedForm, pair: ((LiveTree, LiveTree) -> Bool)? = nil,
                 _ predicate: ([NodeInfo]) throws -> Bool) throws -> LiveTree {
        let limit = deadline ?? Date().addingTimeInterval(3)
        return try waitConnectorTree(until: min(end, limit), interval: interval, failure: failure,
                                     read: readConnectorTree, pair: pair) { nodes in
            if dialog == nil && connectorBusy(nodes) { throw connectorError("busy") }
            return try predicate(nodes)
        }
    }
    func navigate(_ action: ConnectorNav, _ tree: LiveTree, until limit: Date? = nil) throws {
        let deadline = limit ?? end
        let hits = tree.nodes.indices.filter { action.matches(tree.nodes[$0]) }
        guard dialog == nil, hits.count == 1, let i = hits.first, tree.nodes[i].enabled else { throw connectorError() }
        try checkFocus(until: deadline)
        let el = tree.elements[i]
        var current = try infoAndChildren(el, deadline: deadline).0
        current.inSidebar = tree.nodes[i].inSidebar
        guard action.matches(current), current.ident == tree.nodes[i].ident, current.enabled, app.isActive, Date() < deadline,
              (action != .connectors && action != .create) || current.enabledExplicit else { throw connectorError() }
        if action == .connectors && current.selected { return }
        ctx.uiMutated = true
        guard press(el, for: action) else { throw connectorError() }
    }

    ctx.connectorStage = "open-customize"
    var tree = try waitFor { _ in true }
    if !tree.nodes.contains(where: ConnectorNav.back.matches) && !tree.nodes.contains(where: ConnectorNav.connectors.matches) {
        if collapsedSidebarToggle(tree.nodes) != nil {
            try navigate(.expand, tree)
            tree = try waitFor { $0.contains(where: ConnectorNav.customize.matches) }
        }
        try navigate(.customize, tree)
        tree = try waitFor(until: Date().addingTimeInterval(5), failure: "connector-tab-timeout") {
            connectorTab($0) != nil || $0.contains(where: ConnectorNav.back.matches)
        }
    }
    // The details page may already be open or restored by the Customize sidebar button.
    if connectorTab(tree.nodes) == nil && tree.nodes.contains(where: ConnectorNav.back.matches) {
        try navigate(.back, tree)
    }
    // Discover may rebuild the buttons. Compare only consecutive samples from the current render.
    ctx.connectorStage = "wait-connectors-tab"
    tree = try waitFor(until: Date().addingTimeInterval(5), interval: 0.15,
                       failure: "connector-tab-timeout", pair: sameConnectorTab) { connectorTab($0) != nil }
    ctx.connectorStage = "select-connectors"
    let selectEnd = min(end, Date().addingTimeInterval(7))
    for attempt in 0...2 {
        guard let tab = connectorTab(tree.nodes) else { throw connectorError() }
        if tree.nodes[tab].selected { break }
        guard Date() < selectEnd else { throw connectorError("connector-tab-timeout") }
        try navigate(.connectors, tree, until: selectEnd)
        do {
            tree = try waitFor(until: min(selectEnd, Date().addingTimeInterval(attempt == 0 ? 1.2 : 1.5)),
                               failure: "connector-tab-timeout") { nodes in
                guard let i = connectorTab(nodes) else { return false }
                return nodes[i].selected
            }
            break
        } catch DriverError.code("connector-tab-timeout", _, _) where attempt < 2 {
            tree = try waitFor(until: min(selectEnd, Date().addingTimeInterval(0.8)), interval: 0.15,
                               failure: "connector-tab-timeout", pair: sameConnectorTab) { nodes in
                guard !nodes.contains(where: { $0.ident == "customize_tab_skills" && $0.selected })
                else { throw connectorError("connector-interrupted") }
                return connectorTab(nodes) != nil
            }
        }
    }
    // Both checks share a single budget, including the pause for asynchronous list hydration.
    ctx.connectorStage = "wait-connectors-list"
    let listEnd = min(end, Date().addingTimeInterval(5))
    for sample in 0...1 {
        if sample == 1 { Thread.sleep(forTimeInterval: min(0.3, max(0, listEnd.timeIntervalSinceNow))) }
        tree = try waitFor(until: listEnd, connectorListReady)
        if connectorExists(tree.nodes, name: name) { throw connectorError("connector-already-exists") }
    }
    ctx.connectorStage = "open-dialog"
    try navigate(.create, tree)

    ctx.connectorStage = "wait-dialog"
    let dialogEnd = min(end, Date().addingTimeInterval(3))
    repeat {
        Thread.sleep(forTimeInterval: 0.06)
        let inv = try inventory(until: dialogEnd)
        // AXWindows may be between generations while the separate config window appears.
        if !inv.complete { continue }
        guard let focus = inv.focused, inv.windows.contains(where: { CFEqual($0, focus) })
        else { throw connectorError("connector-interrupted") }
        if inv.windows.count == 1 { continue }
        guard inv.windows.count == 2, let candidate = inv.windows.first(where: { !CFEqual($0, main) }),
              attr(candidate, kAXRoleAttribute) as? String == "AXWindow",
              attr(candidate, kAXSubroleAttribute) as? String == "AXUnknown" else { throw connectorError() }
        if CFEqual(focus, candidate) { dialog = candidate; break }
    } while Date() < dialogEnd
    guard dialog != nil else { throw connectorError() }
    tree = try waitFor { nodes in
        if nodes.contains(where: { $0.ident == connectorCloud && $0.selected }) { throw connectorError() }
        return nodes.contains { $0.ident == connectorLocal && $0.selected }
            && nodes.contains { $0.ident == connectorCloud && !$0.selected }
            && connectorFields.allSatisfy { id in nodes.contains { $0.ident == id } }
    }

    func writable(_ el: AXUIElement, _ key: String, until limit: Date? = nil) -> Bool {
        var flag = DarwinBoolean(false)
        return prepareAX(el, until: limit ?? end)
            && AXUIElementIsAttributeSettable(el, key as CFString, &flag) == .success && flag.boolValue
    }
    func requireEmpty(_ el: AXUIElement, _ id: String, until limit: Date? = nil) throws {
        guard writable(el, kAXValueAttribute, until: limit), attr(el, kAXIdentifierAttribute) as? String == id,
              attr(el, kAXRoleAttribute) as? String == "AXTextField",
              let text = attr(el, kAXValueAttribute) as? String else { throw connectorError(unverifiedForm) }
        guard text.isEmpty else { throw connectorError("connector-form-not-empty") }
    }
    func emptyField(_ tree: LiveTree, offset: Int, editorDeadline: Date? = nil) throws -> AXUIElement {
        let deadline = editorDeadline ?? end
        let form = try connectorForm(tree.nodes, values: values, written: offset)
        // Check all remaining fields before changing even the first one.
        for index in offset..<form.fields.count {
            let el = tree.elements[form.fields[index]]
            try requireEmpty(el, connectorFields[index], until: deadline)
            // AXSelectedText is exposed only once AppKit attaches the field editor.
            guard writable(el, kAXFocusedAttribute, until: deadline) else { throw connectorError(unverifiedForm) }
        }
        try checkFocus(until: deadline)
        let el = tree.elements[form.fields[offset]]
        try requireEmpty(el, connectorFields[offset], until: deadline)
        guard app.isActive, Date() < deadline else { throw connectorError("connector-interrupted") }
        return el
    }
    // Next can enable with only Command populated. Use the field editor for all three bindings.
    let fillStages = ["fill-name", "fill-description", "fill-command"]
    for offset in values.indices {
        ctx.connectorStage = fillStages[offset]
        if offset > 0 { tree = try waitFor { _ in true } }
        let beforeFocus = try emptyField(tree, offset: offset)
        ctx.uiMutated = true
        _ = AXUIElementSetAttributeValue(beforeFocus, kAXFocusedAttribute as CFString, kCFBooleanTrue)

        // Focus can rebuild the field and AXFocused may not echo true. Rebind in the same focused dialog.
        let editorEnd = min(end, Date().addingTimeInterval(0.6))
        let el: AXUIElement = try waitForFieldEditor(until: editorEnd) {
            let fresh = try waitFor(until: editorEnd, failure: unverifiedForm) { _ in true }
            let field = try emptyField(fresh, offset: offset, editorDeadline: editorEnd)
            return writable(field, kAXSelectedTextAttribute, until: editorEnd) ? field : nil
        }
        let rangeKey = kAXSelectedTextRangeAttribute
        if try !connectorRangeAtStart(attr(el, rangeKey)) {
            var zero = CFRange(location: 0, length: 0)
            guard writable(el, rangeKey), let range = AXValueCreate(.cfRange, &zero) else { throw connectorError(unverifiedForm) }
            try checkFocus(until: end)
            try requireEmpty(el, connectorFields[offset])
            guard AXUIElementSetAttributeValue(el, rangeKey as CFString, range) == .success,
                  try connectorRangeAtStart(attr(el, rangeKey)) else { throw connectorError(unverifiedForm) }
        }
        try checkFocus(until: end)
        guard writable(el, kAXSelectedTextAttribute), try connectorRangeAtStart(attr(el, rangeKey)) else {
            throw connectorError(unverifiedForm)
        }
        try requireEmpty(el, connectorFields[offset])
        guard app.isActive, Date() < end else { throw connectorError("connector-interrupted") }
        ctx.uiMutated = true
        guard AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, values[offset] as CFString) == .success
        else { throw connectorError(unverifiedForm) }
        if (attr(el, kAXValueAttribute) as? String)?.utf8.elementsEqual(values[offset].utf8) != true {
            // A stale handle permits a fresh read only, never another insertion.
            let fresh = try waitFor(until: Date().addingTimeInterval(1), failure: unverifiedForm) { _ in true }
            _ = try connectorForm(fresh.nodes, values: values, written: offset + 1)
        }
    }
    ctx.connectorStage = "verify-next"
    let verifyEnd = min(end, Date().addingTimeInterval(2))
    _ = try waitFor(until: verifyEnd, interval: 0.08, failure: unverifiedForm, pair: { _, _ in true }) { nodes in
        try connectorForm(nodes, values: values, written: values.count).ready
    }
    return ["ok": true, "phase": "awaiting-user"]
}

func testConnector(_ check: (Bool, String) -> Void) {
    var bindings = 0
    do {
        let editor: Int = try waitForFieldEditor(until: Date().addingTimeInterval(1), interval: 0) {
            bindings += 1
            return bindings == 3 ? bindings : nil
        }
        check(editor == 3 && bindings == 3, "connector-late-field-editor")
    } catch { check(false, "connector-late-field-editor") }
    let expired: Int? = try? waitForFieldEditor(until: .distantPast) { 1 }
    check(expired == nil, "connector-editor-timeout")
    for action in ConnectorNav.allCases {
        check(connectorPressAccepted(.success, for: action)
            && connectorPressAccepted(.attributeUnsupported, for: action) == (action == .customize)
            && connectorPressAccepted(.failure, for: action) == (action == .customize)
            && !connectorPressAccepted(.cannotComplete, for: action)
            && !connectorPressAccepted(.apiDisabled, for: action)
            && !connectorPressAccepted(.invalidUIElement, for: action), "connector-press-" + action.rawValue)
    }
    let disallowed = [connectorToggle, connectorNext, connectorCancel, "customize_connectors_reset_mcp_button",
                      "CustomizeAppDetails.DisconnectButton", "CustomizeAppDetails.MoreOptionsButton",
                      "Delete", "Connect", "Always allow", "Allow", "consent", connectorLocal, connectorCloud]
    for id in disallowed {
        let trap = NodeInfo(role: "AXButton", ident: id, inSidebar: true, desc: "自定义")
        check(!ConnectorNav.allCases.contains { $0.matches(trap) }, "connector-no-press-" + id)
    }
    for desc in ["Customize", "自定义", "自訂"] {
        check(ConnectorNav.customize.matches(NodeInfo(role: "AXButton", inSidebar: true, desc: desc))
              && !ConnectorNav.customize.matches(NodeInfo(role: "AXButton", desc: desc)), "connector-sidebar-" + desc)
    }
    check(!ConnectorNav.customize.matches(NodeInfo(role: "AXButton", ident: "sidebar.conversation.a",
                                                  inSidebar: true, desc: "Customize")), "connector-ignore-chat")
    let list = [NodeInfo(role: "AXButton", ident: ConnectorNav.connectors.rawValue, selected: true),
                NodeInfo(role: "AXButton", ident: ConnectorNav.create.rawValue)]
    var tab = list[0]
    tab.selected = false
    check(connectorTab([tab]) == 0 && connectorTab([tab, tab]) == nil, "connector-unique-tab")
    tab.enabledExplicit = false
    check(connectorTab([tab]) == nil, "connector-unknown-enabled")
    tab.enabledExplicit = true
    tab.enabled = false
    check(connectorTab([tab]) == nil, "connector-disabled-tab")
    var zero = CFRange(location: 0, length: 0), other = CFRange(location: 0, length: 1)
    check((try? connectorRangeAtStart(AXValueCreate(.cfRange, &zero))) == true
        && (try? connectorRangeAtStart(AXValueCreate(.cfRange, &other))) == false
        && (try? connectorRangeAtStart(nil)) == nil
        && (try? connectorRangeAtStart("invalid" as CFString)) == nil, "connector-selection-range")
    let heading = NodeInfo(role: "AXHeading", label: "Custom apps")
    let reset = NodeInfo(role: "AXButton", ident: "customize_connectors_reset_mcp_button")
    check(connectorListReady(list) && !connectorListReady(list + [heading])
        && connectorListReady(list + [heading, reset]) && !connectorListReady(list + [NodeInfo(role: "AXProgressIndicator")]),
        "connector-list-loading")
    let allow = NodeInfo(role: "AXButton", label: "Always allow")
    let details = [NodeInfo(role: "AXButton", ident: ConnectorNav.back.rawValue), allow]
    check(!connectorBusy(details) && !connectorBusy(list + [allow]) && connectorBusy([allow])
        && connectorBusy(details + [NodeInfo(role: "AXButton", label: "Cancel")])
        && connectorBusy(details + [NodeInfo(role: "AXButton", ident: "stop_button")])
        && connectorBusy(details + [NodeInfo(role: "AXTextArea", label: "Assign a task")]), "connector-permission-vs-approval")
    let source = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "New chat")] + details)
    check(isSafeCustomizePage(source) && !isNewChatWindow(source.nodes) && isSafeCustomizePage(LiveTree(nodes: list))
        && isSafeCustomizePage(LiveTree(nodes: [NodeInfo(role: "AXGroup", ident: "CustomizeAppDetails.tools")]))
        && !isSafeCustomizePage(LiveTree(nodes: [allow]))
        && resolveComposer(source, mode: "reply") == "composer-not-mounted", "customize-source-only")
    check(!isSafeCustomizePage(LiveTree(nodes: details, truncated: true, controlsComplete: true))
        && !isSafeCustomizePage(LiveTree(nodes: details, skippedStale: true))
        && !isSafeCustomizePage(LiveTree(nodes: details, timedOut: true))
        && !isSafeCustomizePage(LiveTree(nodes: details, ioError: true))
        && !isSafeCustomizePage(LiveTree(nodes: details, selection: .unknown(reason: "partial"))), "customize-incomplete")
    let unsafe = ["AXMenu", "AXSheet", "AXDialog", "AXSystemDialog", "AXTextArea"].map { NodeInfo(role: $0) } + [
        NodeInfo(role: "AXTextArea", value: "draft", inSidebar: true), NodeInfo(role: "AXTextArea", label: "Ask Gemini"),
        NodeInfo(role: "AXButton", label: "Sign in"), NodeInfo(role: "AXButton", ident: "stop_button"),
        NodeInfo(role: "AXButton", label: "Cancel"), NodeInfo(role: "AXButton", label: "Allow once"),
        NodeInfo(role: "AXButton", label: "Remove attachment"), NodeInfo(role: "AXTextField", ident: connectorFields[0])]
    for node in unsafe {
        let blocked = LiveTree(nodes: details + [node])
        check(!isSafeCustomizePage(blocked) && evaluateNewChatRetry(presses: 1, tree: blocked,
            initialSelection: .none, initialFolder: source.folder, canNav: true) != .retry,
            "customize-block-" + node.role + node.label)
    }
    for singleWindow in [true, false] {
        var presses = 0
        let outcome = executeNewChatPressFlow(initialSelection: .none, initialFolder: source.folder,
            pressFirst: { presses += 1; return false }, pollAfterPress: { _ in presses == 2 },
            refreshTree: { source }, canNavigateCurrent: { _ in singleWindow },
            pressSecond: { _ in presses += 1; return true })
        check(singleWindow ? (outcome == .opened && presses == 2) : (outcome == .pressFailed && presses == 1),
              "customize-retry-window")
    }
    var reads = 0, evaluations = 0
    let recovered = try? waitConnectorTree(until: Date().addingTimeInterval(1), interval: 0, read: { _ in
        reads += 1
        return LiveTree(nodes: list, ioError: reads == 1)
    }) { nodes in
        evaluations += 1
        return connectorListReady(nodes)
    }
    check(recovered != nil && reads == 2 && evaluations == 1, "connector-retry-incomplete")
    for role in ["AXMenu", "AXSheet", "AXDialog", "AXSystemDialog"] {
        reads = 0
        let unsafe = try? waitConnectorTree(until: Date().addingTimeInterval(1), interval: 0, read: { _ in
            reads += 1
            return LiveTree(nodes: [NodeInfo(role: role)], ioError: reads == 1)
        }) { _ in true }
        check(unsafe == nil && reads == 1, "connector-stop-" + role)
    }
    let name = "tensa-host"
    check(connectorExists([NodeInfo(role: "AXStaticText", label: name)], name: name)
        && !connectorExists([NodeInfo(role: "AXStaticText", label: name, inSidebar: true)], name: name)
        && !connectorExists([NodeInfo(role: "AXButton", label: name, ident: "tab_stop_item_row_host_mcp")], name: name)
        && !connectorExists([NodeInfo(role: "AXButton", label: name + "-other")], name: name), "connector-exists")
    let values = [name, "description", "/bin/node /tmp/bridge.mjs"]
    var form = connectorFields.map { NodeInfo(role: "AXTextField", ident: $0) }
    form.append(NodeInfo(role: "AXButton", ident: connectorNext, enabled: false))
    form.append(NodeInfo(role: "AXButton", ident: connectorLocal, selected: true))
    form.append(NodeInfo(role: "AXButton", ident: connectorCloud))
    form.append(NodeInfo(role: "AXButton", ident: connectorCancel))
    form.append(NodeInfo(role: "AXCheckBox", ident: connectorToggle))
    func decision(_ nodes: [NodeInfo], _ written: Int) -> String {
        do { return try connectorForm(nodes, values: values, written: written).ready ? "ready" : "pending" }
        catch DriverError.code(let code, _, _) { return code }
        catch { return "failure" }
    }
    check(decision(form + [NodeInfo(role: "AXTextField", label: "Server ID")], 0) == unsupportedForm &&
          decision(form + [form[1]], 0) == unsupportedForm && decision(Array(form.dropFirst()), 0) == unsupportedForm,
          "connector-unsupported")
    var cloudForm = form
    cloudForm[4].selected = false
    cloudForm[5].selected = true
    check(decision(cloudForm, 0) == unsupportedForm, "connector-no-tab-switch")
    for offset in values.indices {
        check(decision(form, offset) == "pending", "connector-writing")
        form[offset].value = "user"
        check(decision(form, offset) == "connector-form-not-empty", "connector-preserve")
        form[offset].value = values[offset]
        var lost = form
        lost[offset].value = ""
        check(decision(lost, offset + 1) == unverifiedForm, "connector-lost-after-focus-" + String(offset))
    }
    check(decision(form, 3) == "pending", "connector-next-disabled")
    form[3].enabled = true
    check(decision(form, 3) == "ready", "connector-user-handoff")
    for offset in 0..<2 {
        var missing = form
        missing[offset].value = ""
        check(decision(missing, 3) == unverifiedForm, "connector-next-with-missing-metadata-" + String(offset))
    }
    reads = 0
    let verified = try? waitConnectorTree(until: Date().addingTimeInterval(1), interval: 0, read: { _ in
        reads += 1
        var sample = form
        sample[3].enabledExplicit = reads != 2
        return LiveTree(nodes: sample, ioError: reads == 4)
    }, pair: { _, _ in true }) { nodes in
        try connectorForm(nodes, values: values, written: 3).ready
    }
    check(verified != nil && reads == 6, "connector-two-consecutive-ready")
    form[0].value = "edited"
    check(decision(form, 3) == unverifiedForm, "connector-changed")
}

func testFocusPressFlow(_ check: (Bool, String) -> Void) -> [String: Int] {
    let target = FocusTarget(["convId": "wanted", "expectedTitle": "Wanted"])
    let row = NodeInfo(role: "AXButton", label: "Wanted", ident: "sidebar.conversation.wanted")
    let composer = NodeInfo(role: "AXTextArea", label: "Ask Gemini")
    let original = SelectionState.selected(id: "old", source: .outline)
    let source = LiveTree(nodes: [composer, row], selection: original)
    let destination = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "Wanted"), row, composer],
                               selection: .selected(id: "wanted", source: .outline))
    var counts: [String: Int] = [:]
    func scenario(_ name: String, _ fresh: LiveTree, first: Bool = false, second: Bool = true,
                  customize: Bool = false, allowPartial: Bool = false, permitted: Bool = true,
                  prepared: Bool = true, otherTitles: Set<String> = [], expected: Int = 1, success: Bool = false) {
        var presses = 0, reads = 0
        var waits: [TimeInterval] = []
        let ok = executeFocusPressFlow(
            initialSelection: customize ? .none : original, fromCustomize: customize, target: target,
            otherTitles: otherTitles, allowControlsComplete: allowPartial,
            // Simulate an AX error even on a click that took effect.
            pressFirst: { presses += 1; return false },
            pollAfterPress: { seconds, confirmed in
                waits.append(seconds)
                return confirmed((presses == 1 ? first : second) ? destination : source)
            },
            refreshTree: { reads += 1; return fresh },
            canLeave: { permitted && leaveGuard(fresh.nodes) == nil },
            attemptSecond: { idx in
                guard prepared else { return false }
                check(fresh.nodes[idx].ident == row.ident, "focus-fresh-row-" + name)
                presses += 1
                return true
            })
        counts[name] = presses
        check(ok == success && presses == expected && reads == (first ? 0 : 1)
              && waits == (expected == 2 ? [3, 2.5] : [3]), "focus-" + name)
    }
    scenario("first", source, first: true, success: true)
    scenario("late", destination, success: true)
    scenario("swallowed", source, expected: 2, success: true)
    scenario("both-ignored", source, second: false, expected: 2)
    scenario("window-changed", source, permitted: false)
    scenario("row-unavailable", source, prepared: false)
    scenario("offscreen-namesake", source, otherTitles: ["Wanted"])
    scenario("third", LiveTree(nodes: source.nodes, selection: .selected(id: "other", source: .outline)))
    scenario("unknown", LiveTree(nodes: source.nodes, selection: .unknown(reason: "partial")))
    scenario("wrong-title", LiveTree(nodes: source.nodes, selection: destination.selection))
    scenario("missing", LiveTree(nodes: [composer], selection: original))
    scenario("disabled", LiveTree(nodes: [composer, NodeInfo(role: "AXButton", label: row.label, ident: row.ident,
                                                          enabled: false)], selection: original))
    scenario("draft", LiveTree(nodes: [NodeInfo(role: "AXTextArea", label: "Ask Gemini", value: "draft"), row],
                               selection: original))
    for (name, blocker) in [
        ("approval", NodeInfo(role: "AXButton", label: "Allow once")),
        ("menu", NodeInfo(role: "AXMenu")), ("sheet", NodeInfo(role: "AXSheet")),
        ("dialog", NodeInfo(role: "AXSystemDialog")), ("busy", NodeInfo(role: "AXButton", ident: "stop_button")),
        ("duplicate", row), ("namesake", NodeInfo(role: "AXButton", label: row.label, ident: "sidebar.conversation.other"))
    ] {
        scenario(name, LiveTree(nodes: source.nodes + [blocker], selection: original))
    }
    let partial = LiveTree(nodes: source.nodes, truncated: true, controlsComplete: true, selection: original)
    scenario("send-partial", partial)
    scenario("inspect-partial", partial, allowPartial: true, expected: 2, success: true)
    let customize = LiveTree(nodes: [row, NodeInfo(role: "AXButton", ident: ConnectorNav.back.rawValue),
                                     NodeInfo(role: "AXButton", label: "Always allow")])
    scenario("customize", customize, customize: true, expected: 2, success: true)
    scenario("left-customize", LiveTree(nodes: source.nodes), customize: true)
    return counts
}

func selfTest() -> [String: Any] {
    var failures: [String] = []
    func check(_ c: Bool, _ name: String) { if !c { failures.append(name) } }
    let chrome = [("", "AXWindow", [1]), ("", "AXGroup", [2]), ("settings_search_field", "AXTextField", []),
                  ("", "AXWindow", [4]), ("sidebar_toggle", "AXButton", [])]
    let procargs = withUnsafeBytes(of: Int32(2)) { Array($0) } + Array("/App\0\0\0App\0TZ=Arg/Zone\0HOME=/x\0TZ=:Asia/Tokyo\0".utf8)
    check(timeZoneVariable(procargs) == "Asia/Tokyo", "zone-from-environment")
    check(timeZoneVariable(Array(procargs.prefix(procargs.count - 15))) == nil, "zone-not-set")
    func row(_ id: Int, _ width: Double, onScreen: Bool = false, owner: pid_t = 7) -> [String: Any] {
        [kCGWindowOwnerPID as String: owner, kCGWindowLayer as String: 0, kCGWindowNumber as String: id,
         kCGWindowIsOnscreen as String: onScreen, kCGWindowBounds as String: ["Width": width, "Height": 900.0]]
    }
    check(otherDesktopWindowIds([row(1, 1440), row(2, 1440), row(3, 90), row(4, 1440, onScreen: true), row(5, 1440, owner: 8)],
                                pid: 7, spaces: { $0 == 2 ? 0 : 1 }) == [1], "other-desktop-window")
    check(Array(elementToken(7, 42)) == [7, 0, 0, 0, 0, 0, 0, 0, 0x6f, 0x63, 0x6f, 0x63, 42, 0, 0, 0, 0, 0, 0, 0], "element-token")
    check([0, 3].filter { !isSettingsWindow($0, read: { chrome[$0] }) } == [3], "settings-excluded")
    for open in [false, true] {
        func decision(_ present: Bool, _ inUse: Bool, _ usage: Bool, _ fresh: Bool = false) -> UsageAction {
            usageAction(present: present, inUse: inUse, onPage: usage, allowOpen: open, fresh: fresh)
        }
        check(decision(false, false, false, true) == (open ? .open : .missing), "settings-missing")
        check(decision(true, true, false) == .busy && decision(true, true, true) == .reload, "settings-in-use")
        check(decision(true, false, false) == .select && decision(true, false, true) == .reload, "settings-behind")
        check(decision(true, false, false, true) == .fresh, "settings-fresh")
    }
    testConnector(check)
    let focusPressCounts = testFocusPressFlow(check)
    var batch = RefreshBatch([:])
    check(!batch.dirty && batch.mark(at: 100) == 300 && batch.dirty, "debounce")
    check(batch.mark(at: 250) == 450 && batch.mark(at: 810) == 900 && batch.mark(at: 901) == 900, "max-wait")
    batch.clear()
    check(!batch.dirty && batch.mark(at: 1200) == 1400, "debounce-reset")
    let normalized = RefreshBatch(["debounceMs": -5, "maxWaitMs": -10])
    check(normalized.debounceMs == 1 && normalized.maxWaitMs == 1, "debounce-config")
    let nodes: [NodeInfo] = [
        NodeInfo(role: "AXButton", label: "Fix build [GD:t1], In progress", ident: "sidebar.conversation.c1", selected: true),
        NodeInfo(role: "AXButton", label: "Other", ident: "sidebar.conversation.c2"),
        NodeInfo(role: "AXTextArea", label: "What’s next?", ident: "", value: "What’s next?"),
        NodeInfo(role: "AXButton", label: "Stop response", ident: "stop_button"),
        NodeInfo(role: "AXStaticText", label: "Allow Gemini to run ls -la on your machine?"),
        NodeInfo(role: "AXButton", label: "Allow once", ident: "allow_button"),
        NodeInfo(role: "AXButton", label: "Send", ident: "send_button", enabled: false),
        NodeInfo(role: "AXButton", label: "Remove image", ident: "")
    ]
    let outline = OutlineSelection(rows: 1, ids: ["c1"])
    let both = resolveSelection(nodes, outline: outline)
    check(both == .selected(id: "c1", source: .both), "selection-both")
    check(isSidebarFolder("/h/me", home: "/h/me") && isSidebarFolder("/h/me/Documents", home: "/h/me"), "sidebar-folder")
    check(!isSidebarFolder("/h/me/work/Documents", home: "/h/me") && !isSidebarFolder("/h/me/Dev", home: "/h/me") && !isSidebarFolder("", home: "/h/me"),
          "sidebar-folder-same-name")
    check(resolveSelection(nodes) == .selected(id: "c1", source: .button), "selection-empty-outline")
    var unselected = nodes
    unselected[0].selected = false
    check(resolveSelection(unselected) == .none, "selection-none")
    let fromOutline = resolveSelection(unselected, outline: outline)
    check(fromOutline == .selected(id: "c1", source: .outline), "selection-outline")
    projectSelection(fromOutline, onto: &unselected)
    check(unselected[0].selected && !unselected[1].selected, "selection-project")
    var multiple = nodes
    multiple[1].selected = true
    let conflict = resolveSelection(multiple)
    check(conflict.name == "conflict", "selection-multiple-buttons")
    check(resolveSelection(nodes + [nodes[0]]).name == "conflict", "selection-duplicate-button")
    check(resolveSelection(nodes, outline: OutlineSelection(rows: 2)).name == "conflict", "selection-multiple-rows")
    check(resolveSelection(nodes, outline: OutlineSelection(rows: 1, ids: ["c1", "c2"])).name == "conflict", "selection-multiple-ids")
    check(resolveSelection(nodes, outline: OutlineSelection(rows: 1, ids: ["c2"])).name == "conflict", "selection-disagreement")
    check(resolveSelection(nodes, outline: OutlineSelection(rows: 1)).name == "unknown", "selection-unresolved")
    check(resolveSelection(nodes, complete: false).name == "unknown", "selection-incomplete")
    projectSelection(conflict, onto: &multiple)
    check(!multiple.contains(where: { $0.selected }), "selection-clear-conflict")
    projectSelection(.unknown(reason: "ipc"), onto: &unselected)
    check(!unselected.contains(where: { $0.selected }), "selection-clear-unknown")
    let synthetic = snapshotFields(LiveTree(nodes: unselected, selection: conflict))
    check(synthetic["selectedConvId"] as? String == "" && synthetic["selectionState"] as? String == "conflict",
          "snapshot-conflict")
    check(!LiveTree(ioError: true).complete, "tree-io-error")
    check(missingAttribute(.noValue) && missingAttribute(.attributeUnsupported) &&
          !missingAttribute(.apiDisabled) && !missingAttribute(.cannotComplete) &&
          !missingAttribute(.failure) && !missingAttribute(.invalidUIElement), "ax-error-classification")
    check(!structuralAttributeError(.noValue) && !structuralAttributeError(.attributeUnsupported) &&
          !structuralAttributeError(.failure) && !structuralAttributeError(.notImplemented) &&
          structuralAttributeError(.failure, isChildren: true) &&
          structuralAttributeError(.cannotComplete) && structuralAttributeError(.apiDisabled) &&
          structuralAttributeError(.invalidUIElement), "ax-structural-error-classification")
    check(conversationID("sidebar.conversation.") == nil && conversationID("sidebar.conversation.bad id") == nil,
          "selection-invalid-id")
    check(draftText(nodes[2]).isEmpty, "placeholder-is-empty")
    var drafted = nodes[2]; drafted.value = "half typed"
    check(draftText(drafted) == "half typed", "draft")
    var composerTree = LiveTree()
    composerTree.nodes = [nodes[2]]
    check(resolveComposer(composerTree, mode: "new") == "composer-wrong-mode", "wrong-mode")
    composerTree.nodes.append(nodes[2])
    check(resolveComposer(composerTree, mode: "reply") == "composer-ambiguous", "duplicate-input")
    composerTree.nodes = [NodeInfo(role: "AXTextArea", label: "Reply", value: "draft")]
    check(resolveComposer(composerTree, mode: "reply") == "composer-draft-or-unknown", "input-draft")
    var historyArea = NodeInfo(role: "AXTextArea", label: "code block", value: "print(1)")
    historyArea.inHistory = true
    var sidebarArea = NodeInfo(role: "AXTextArea", label: "sidebar", value: "x")
    sidebarArea.inSidebar = true
    composerTree.nodes = [historyArea, sidebarArea, nodes[2]]
    check(resolveComposer(composerTree, mode: "reply") == nil, "composer-ignores-history-and-sidebar")
    check(isComposer(nodes[2], mode: "reply") && !isComposer(nodes[2], mode: "new"), "composer-mode")
    check(isStopButton(nodes[3]) && !isStopButton(nodes[0]), "stop")
    check(isSendButton(nodes[6]), "send")
    check(nodes.filter(isAttachmentChip).count == 1, "attachments")
    check(renderLine(1, NodeInfo(role: "AXButton", label: "a\nb")) == "- [1] AXButton (a b)", "oneline")
    // Completeness gates
    check(treeComplete(timedOut: false, truncated: false) && !treeComplete(timedOut: true, truncated: false)
          && !treeComplete(timedOut: false, truncated: true), "tree-complete")
    // Send gate (after our text is written)
    var ready: [NodeInfo] = [
        NodeInfo(role: "AXButton", label: "Fix", ident: "sidebar.conversation.c1", selected: true),
        NodeInfo(role: "AXTextArea", label: "What’s next?", value: "hello"),
        NodeInfo(role: "AXButton", label: "Send", ident: "send_button", enabled: true)
    ]
    func gate(_ n: [NodeInfo], complete: Bool = true, mode: String = "reply", conv: String = "c1",
              att: Int = 0, same: Bool = true, folder: String = "") -> String? {
        sendGate(n, complete: complete, selection: resolveSelection(n), mode: mode, convId: conv, text: "hello", expectAttachments: att,
                 expectFolder: folder, composerIndex: n.firstIndex { isComposer($0, mode: mode) }, sameComposer: same)
    }
    check(gate(ready) == nil, "gate-ready")
    check(gate(ready, complete: false) == "tree-incomplete", "gate-incomplete")
    check(gate(ready, same: false) == "composer-changed", "gate-same-composer")
    check(gate(ready, conv: "c2") == "conversation-changed", "gate-conv")
    check(gate(ready, att: 1) == "attachments-changed", "gate-att-expected")
    var withChip = ready; withChip.append(NodeInfo(role: "AXButton", label: "Remove image"))
    check(gate(withChip) == "attachments-changed" && gate(withChip, att: 1) == nil, "gate-att")
    var typed = ready; typed[1].value = "hello world"
    check(gate(typed) == "text-changed", "gate-text")
    var disabled = ready; disabled[2].enabled = false
    check(gate(disabled) == "send-disabled", "gate-disabled")
    var busy = ready; busy.append(NodeInfo(role: "AXButton", label: "Stop", ident: "stop_button"))
    check(gate(busy) == "conversation-busy", "gate-busy")
    ready[0].selected = false; ready[1].label = "Assign a task"
    check(gate(ready, mode: "new") == nil, "gate-new")
    ready[0].selected = true
    check(gate(ready, mode: "new") == "conversation-changed", "gate-new-selected")
    // Composer guard before New chat / revert policy
    check(composerGuard([NodeInfo(role: "AXTextArea", label: "What’s next?", value: "draft")], expectAttachments: 0) == "draft-present", "guard-draft")
    check(composerGuard([NodeInfo(role: "AXTextArea", label: "What’s next?", value: "What’s next?")], expectAttachments: 0) == nil, "guard-clean")
    check(composerGuard([NodeInfo(role: "AXButton", label: "Remove image")], expectAttachments: 0) == "attachment-present", "guard-chip")
    let folderChip = NodeInfo(role: "AXButton", label: "Remove", help: "Remove this selection")
    check(isFolderChip(folderChip) && !isFolderChip(NodeInfo(role: "AXButton", label: "Remove")), "folder-chip")
    check(composerGuard([folderChip], expectAttachments: 0) == "folder-present", "guard-folder")
    let oldChat = NodeInfo(role: "AXWindow", label: "Gemini — Some task")
    let freshChat = NodeInfo(role: "AXWindow", label: "Gemini — New chat")
    let connected = [folderChip, NodeInfo(role: "AXButton", label: "album.png")]
    let emptyInput = NodeInfo(role: "AXTextArea", label: "What’s next?", value: "")
    let typedInput = NodeInfo(role: "AXTextArea", label: "What’s next?", value: "draft")
    let image = NodeInfo(role: "AXButton", label: "Preview attachment", help: "a.png")
    check(isNewChatWindow([freshChat]) && !isNewChatWindow([oldChat])
          && leaveGuard([oldChat, emptyInput] + connected) == nil
          && leaveGuard([oldChat, emptyInput]) == nil
          && leaveGuard([oldChat, typedInput] + connected) == "draft-present"
          && leaveGuard([oldChat, image, emptyInput] + connected) == "attachment-present"
          && leaveGuard([oldChat, emptyInput] + connected + connected) == "folder-present"
          && leaveGuard([freshChat, emptyInput] + connected) == "folder-present", "leave-guard")
    var readyFolder = ready; readyFolder.append(folderChip)
    check(gate(readyFolder) == "folder-present", "gate-folder")
    check(renderLine(3, folderChip) == "- [3] AXButton (Remove) [help=\"Remove this selection\"]", "render-help")
    let preview = makeInfo(role: "AXButton", ident: "", title: "File", desc: "PREVIEW attachment",
                           placeholder: "", value: "", help: "", enabled: true, selected: false)
    let photo = NodeInfo(role: "AXButton", label: "预览附件", help: " Pic.HEIC ")
    check(isAttachmentChip(preview) && isAttachmentChip(NodeInfo(role: "AXButton", desc: "预览附件")), "attachment-desc")
    check(["png", "JPG", "jpeg", "webp", "gif", "pdf", "HEIC", "tiff"].allSatisfy {
        isAttachmentChip(NodeInfo(role: "AXButton", help: "photo." + $0))
    }, "attachment-help")
    let folderNodes = [folderChip, NodeInfo(role: "AXButton", label: " album.png ")]
    let chips = folderNodes + [preview, photo, photo]
    check(folderState(in: chips).chipIndex == 1 && attachmentChipIndices(in: chips) == [2, 3, 4], "attachment-exclude-folder")
    let keys = attachmentIdentityKeys(in: chips)
    check(keys == ["file", "Pic.HEIC", "Pic.HEIC"], "attachment-key-order")
    check(containsAllAttachmentKeys(baseline: keys, current: ["Pic.HEIC", "file", "x", "Pic.HEIC"])
          && !containsAllAttachmentKeys(baseline: keys, current: ["file", "Pic.HEIC", "x"]), "attachment-multiset")
    let disabledRemove = NodeInfo(role: "AXButton", label: "移除", help: "移除此选择", enabled: false)
    check(folderState(in: [disabledRemove]).state == "disabled-remove"
          && composerGuard([disabledRemove], expectAttachments: 0) == "folder-remove-disabled"
          && gate(ready + [disabledRemove]) == "folder-remove-disabled", "disabled-folder-remove")
    check(folderBaseName("  /tmp/album.png/ ") == "album.png" &&
          composerGuard(folderNodes, expectAttachments: 0, expectFolder: "/tmp/album.png") == nil
          && gate(ready + folderNodes, folder: "album.png") == nil
          && gate(ready + folderNodes, folder: "other") == "folder-mismatch"
          && gate(ready, folder: "album.png") == "folder-mismatch", "expected-folder")
    check(gate(ready + folderNodes + [NodeInfo(role: "AXButton", help: "Folders")], folder: "album.png") == "folder-mismatch"
          && gate(ready + folderNodes + [disabledRemove], folder: "album.png") == "folder-remove-disabled"
          && gate(ready + folderNodes + folderNodes, folder: "album.png") == "folder-mismatch", "folder-conflicts")
    let nested = [NodeInfo(role: "AXMenu"), NodeInfo(role: "AXMenuItem"), NodeInfo(role: "AXScrollArea")]
    func item(_ title: String, _ value: String = "", id: String = "", enabled: Bool = true,
              actions: [String] = ["AXPress"]) -> NodeInfo {
        NodeInfo(role: "AXMenuItem", label: title, ident: id, value: value, enabled: enabled, title: title, actions: actions)
    }
    let homeAlbum = NSHomeDirectory() + "/album"
    let fullChip = FolderState(count: 1, chipLabel: "~/album")
    check(fullChip.refusal(expecting: homeAlbum) == nil && fullChip.refusal(expecting: "/other/album") == "folder-mismatch",
          "full-path-chip")
    func matchFolder(_ rows: [NodeInfo], target: String = "/tmp/album") -> FolderMenuMatch {
        findFolderMenuItem(in: nested + rows, folderName: target)
    }
    check(matchFolder([item("album", "/tmp/album")]) == .found(3)
          && matchFolder([item("album", "~/album/")], target: homeAlbum) == .found(3)
          && matchFolder([item("album", "/private/album")], target: "/tmp/album") == .notFound
          && matchFolder([item("album")], target: "/tmp/album") == .notFound
          && matchFolder([item("album")], target: "album") == .found(3), "folder-nested-menu")
    check(matchFolder([item("Add new folder…", "/tmp/album"), item("添加新文件夹", "/tmp/album"),
                       item("album", "/tmp/album", id: "performAction")]) == .notFound, "folder-exclude-add")
    check(matchFolder([item("album", "/tmp/album", enabled: false)]) == .disabled(3)
          && matchFolder([item("album", "/tmp/album", actions: [])]) == .disabled(3)
          && matchFolder([item("album", "/tmp/album"), item("album", "/tmp/album")]) == .ambiguous, "folder-unpressable")
    check(sameAttachmentKeys(["a.png", "a.png"], ["a.png", "a.png"])
          && !sameAttachmentKeys(["a.png"], ["b.png"])
          && !sameAttachmentKeys(["a.png"], ["a.png", "b.png"]), "attachment-keys-exact")
    var submenu = NodeInfo(role: "AXMenu")
    check(!markMenuScope(&submenu, insideMenu: true) && submenu.nestedMenu, "nested-menu-pruned")
    var outside = item("Paste")
    outside.parent = 0
    check(markMenuScope(&outside, insideMenu: false) && !outside.inMenu
          && findContextPasteItem(in: [outside]) == .notFound, "non-menu-item-filtered")
    var implicitFolder = item("album", "/tmp/album")
    var implicitPaste = item("Paste")
    var implicitChip = folderChip
    applyEnabled(&implicitFolder, nil)
    applyEnabled(&implicitPaste, nil)
    applyEnabled(&implicitChip, nil)
    check(!implicitFolder.enabledExplicit && matchFolder([implicitFolder]) == .found(3)
          && !implicitPaste.enabledExplicit && findContextPasteItem(in: [implicitPaste]) == .disabled(0)
          && isFolderChip(implicitChip) && !implicitChip.enabled, "swiftui-missing-enabled")
    check(clampedMaxElements(Int.min) == 1 && clampedMaxElements(800) == 800
          && clampedMaxElements(Int.max) == 4000, "max-elements-clamp")
    func folderRow(_ title: String, _ path: String) -> NodeInfo {
        var n = item(title); n.title = title; n.value = path; return n
    }
    let home = NSHomeDirectory()
    let folderRows = [folderRow(folderBaseName(home), home), folderRow("Developer", home + "/Developer"), folderRow("app", "/other/app")]
    let wanted = [home + "/Developer/app", home + "/Developer", home]
    check(pickFolder(in: folderRows, candidates: wanted).path == home + "/Developer"
          && pickFolder(in: [folderRows[2]], candidates: wanted).match == .notFound
          && pickFolder(in: folderRows, candidates: []).match == .notFound, "folder-candidates")
    check(folderMenuRowCount(folderRows) == 3 && folderMenuRowCount([folderRow("Add new folder…", "")]) == 0, "folder-menu-rows")
    var blockedRows = folderRows
    blockedRows[1].actions = []
    check(pickFolder(in: blockedRows, candidates: wanted).path == home
          && pickFolder(in: [blockedRows[1]], candidates: wanted).match == .disabled(0), "folder-candidate-unavailable")
    let variants = [item("Paste and Match Style"), item("粘贴并匹配样式"), item("Paste…"), item("Copy")]
    check(findContextPasteItem(in: variants) == .notFound
          && findContextPasteItem(in: variants + [item("  pASTe\n")]) == .found(4)
          && findContextPasteItem(in: [item("粘贴")]) == .found(0), "paste-exact")
    check(findContextPasteItem(in: [item("Paste", enabled: false)]) == .disabled(0)
          && findContextPasteItem(in: [item("Paste", actions: [])]) == .disabled(0)
          && findContextPasteItem(in: [item("Paste"), item("粘贴")]) == .ambiguous, "paste-unpressable")
    let uploading = NodeInfo(role: "AXStaticText", label: "正在上传")
    let failed = NodeInfo(role: "AXStaticText", value: "Upload failed")
    let progress = NodeInfo(role: "AXProgressIndicator")
    check(detectUploadBusy(in: ready + [progress]) && detectUploadBusy(in: ready + [uploading])
          && gate(ready + [uploading]) == "attachment-uploading", "upload-status")
    check(["Failed to attach", "Upload failed", "Unsupported file", "无法附加", "上传失败", "Paste failed"].allSatisfy {
        detectAttachmentError(in: ready + [NodeInfo(role: "AXStaticText", label: $0)]) == $0
    } && gate(ready + [failed]) == "attachment-error", "upload-error")
    let history = [uploading, failed, progress] + ready + [
        NodeInfo(role: "AXStaticText", label: "Uploading", inSidebar: true),
        NodeInfo(role: "AXHeading", label: "Uploading / Upload failed"), uploading, failed]
    check(!detectUploadBusy(in: history) && detectAttachmentError(in: history) == nil, "ignore-history")
    check(detectUploadBusy(in: [preview, uploading] + ready)
          && detectAttachmentError(in: [preview, failed] + ready) != nil, "attachment-before-composer")
    // Gemini 1.159 draws the upload spinner before the chip, named after the same file.
    let spinner = NodeInfo(role: "AXProgressIndicator", help: "3E9123C6.png")
    let uploadingChip = NodeInfo(role: "AXButton", help: "3E9123C6.png", desc: "Preview attachment")
    check(detectUploadBusy(in: [spinner, uploadingChip] + ready) && !detectUploadBusy(in: [uploadingChip] + ready)
          && !detectUploadBusy(in: [NodeInfo(role: "AXProgressIndicator", help: "other.png"), uploadingChip] + ready),
          "upload-spinner-before-chip")
    check(detectUploadBusy(in: [NodeInfo(role: "AXTextArea", label: "Assign a task", help: "Uploading")]), "composer-help")
    check(!detectUploadBusy(in: [NodeInfo(role: "AXTextArea", label: "Assign a task", value: "Uploading")])
          && detectAttachmentError(in: ready + [NodeInfo(role: "AXStaticText", label: "Upload failed", inHistory: true)]) == nil,
          "ignore-prompt-and-transcript")
    check(!isNewChatButton(NodeInfo(role: "AXButton", label: "New chat", ident: "sidebar.conversation.c2"))
          && isNewChatButton(NodeInfo(role: "AXButton", ident: "sidebar.new_chat")), "new-chat-not-sidebar-row")
    // New-task identity (real tree shape after New chat)
    var nc: [NodeInfo] = [
        NodeInfo(role: "AXWindow", label: "Gemini — New chat"),
        NodeInfo(role: "AXTextArea", label: "Ask Gemini", value: ""),
        NodeInfo(role: "AXButton", label: "Neon High, Choose model", ident: "tab_stop_model_selector"),
        NodeInfo(role: "AXButton", label: "Task", ident: "chat-input-mode-assign")
    ]
    check(windowTitle(nc) == "New chat" && isNewChatWindow(nc), "title")
    check(!isNewChatWindow([NodeInfo(role: "AXWindow", label: "Gemini — Fix build")]), "title-other")
    check(!isComposer(nc[1], mode: "new"), "chat-composer-not-task")
    check(currentModel(nc) == "Neon High" && modelMatches("Neon High", "neon high") && modelMatches(nil, ""), "model")
    check(!modelMatches("Neon High", "High") && !modelMatches("3.1 Pro", "Pro") && !modelMatches(nil, "Pro"), "model-substring")
    let fallbackSelector = NodeInfo(role: "AXPopUpButton", label: "Pro，选择模型")
    check(isModelSelectorButton(nc[2]) && isModelSelectorButton(fallbackSelector)
          && isModelSelectorButton(NodeInfo(role: "AXMenuButton", label: "Neon，切换模型"))
          && isModelSelectorButton(NodeInfo(role: "AXButton", label: "Neon, Choose model")), "selector-roles")
    check(!isModelSelectorButton(NodeInfo(role: "AXStaticText", ident: "tab_stop_model_selector"))
          && !isModelSelectorButton(NodeInfo(role: "AXButton", label: "Neon, Choose model", ident: "sidebar.x")), "selector-exclusions")
    check(currentModel([fallbackSelector, nc[2]]) == "Neon High" && currentModel([nc[2], nc[2]]) == nil, "selector-priority")
    let neon = NodeInfo(role: "AXButton", label: "Deeper analysis, Neon")
    let pro = NodeInfo(role: "AXMenuItem", label: "Deeper analysis, 3.1 Pro")
    let high = NodeInfo(role: "AXRadioButton", label: "高性能， Neon  High ", selected: true)
    check(findModelMenuOption([neon, pro], want: " neon ") == .found(index: 0, selected: false), "option-tail")
    check(findModelMenuOption([neon], want: "Deeper analysis, Neon") == .found(index: 0, selected: false), "option-full")
    check(findModelMenuOption([pro], want: "Pro") == .failure("model-not-found"), "option-version")
    check(findModelMenuOption([neon, neon], want: "Neon") == .failure("model-option-ambiguous"), "option-duplicate")
    check(findModelMenuOption([high], want: "neon high") == .found(index: 0, selected: true), "option-selected")
    check(findModelMenuOption([NodeInfo(role: "AXButton", label: "Neon", enabled: false)], want: "Neon")
          == .failure("model-option-disabled"), "option-disabled")
    check(findModelMenuOption([NodeInfo(role: "AXHeading", label: "Neon")], want: "Neon")
          == .failure("model-not-found"), "option-wrong-role")
    let neonQuota = NodeInfo(role: "AXButton", label: "Deeper analysis, Limit resets December 21 at 4:38 AM", enabled: false)
    let heliumOpt = NodeInfo(role: "AXButton", label: "Everyday help, Helium", selected: true)
    check(findModelMenuOption([heliumOpt, neonQuota], want: "Neon")
          == .quotaLimited(detail: "Deeper analysis, Limit resets December 21 at 4:38 AM"), "option-quota-limited")
    check(newTaskGate(nc, wantModel: "", selection: conflict) == "conversation-changed", "new-conflict")
    check(taskSwitchGate(nc, complete: true, selection: .none) == nil, "task-switch-ok")
    check(taskSwitchGate(nc, complete: false, selection: .unknown(reason: "partial")) == "tree-incomplete", "task-switch-incomplete")
    check(taskSwitchGate(nc.filter { $0.role != "AXTextArea" }, complete: true, selection: .none) == "composer-unverified", "task-switch-missing")
    check(taskSwitchGate(nc + [nc[1]], complete: true, selection: .none) == "composer-unverified", "task-switch-duplicate")
    var ncDraft = nc; ncDraft[1].value = "my words"
    check(taskSwitchGate(ncDraft, complete: true, selection: .none) == "draft-present", "task-switch-draft")
    check(taskSwitchGate(nc + [folderChip], complete: true, selection: .none) == "folder-present", "task-switch-folder")
    check(taskSwitchGate(nc + [NodeInfo(role: "AXButton", label: "Remove image")], complete: true, selection: .none) == "attachment-present", "task-switch-att")
    var ncTitle = nc; ncTitle[0].label = "Gemini — Old task"
    check(taskSwitchGate(ncTitle, complete: true, selection: .none) == "title-changed", "task-switch-title")
    var ncId = nc; ncId[3].ident = "chat-input-mode-chat"
    check(taskSwitchGate(ncId, complete: true, selection: .none) == "task-mode-missing", "task-switch-id")
    check(taskSwitchGate(nc + [NodeInfo(role: "AXButton", label: "X", ident: "sidebar.conversation.c9", selected: true)], complete: true, selection: .selected(id: "c9", source: .button))
          == "conversation-changed", "task-switch-conv")
    check(newTaskGate(nc, wantModel: "", selection: .none) == "task-mode-lost", "new-gate-chat-mode")
    var ncSelected = nc
    ncSelected[3].selected = true
    let chatAskUnselected = NodeInfo(role: "AXButton", label: "Chat", ident: "chat-input-mode-ask")
    let chatAskSelected = NodeInfo(role: "AXButton", label: "Chat", ident: "chat-input-mode-ask", selected: true)
    check(newTaskGate(ncSelected + [chatAskUnselected], wantModel: "Neon High", selection: .none) == nil
          && resolveComposer(LiveTree(nodes: ncSelected + [chatAskUnselected]), mode: "new") == nil,
          "new-gate-task-selected-ask-placeholder")
    check(newTaskGate(ncSelected + [chatAskSelected], wantModel: "Neon High", selection: .none) == "task-mode-lost"
          && resolveComposer(LiveTree(nodes: ncSelected + [chatAskSelected]), mode: "new") == "composer-wrong-mode",
          "new-gate-task-chat-conflict")
    nc[1].label = "Assign a task"
    check(newTaskGate(nc + [chatAskSelected], wantModel: "Neon High", selection: .none) == "task-mode-lost",
          "new-gate-explicit-chat-blocks-assign-placeholder")
    check(newTaskGate(nc, wantModel: "Neon High", selection: .none) == nil, "new-gate-ok")
    check(newTaskGate(nc, wantModel: "Pro", selection: .none) == "model-mismatch", "new-gate-model")
    check(newTaskGate(ncTitle.enumerated().map { $0.offset == 1 ? nc[1] : $0.element }, wantModel: "", selection: .none) == "title-changed", "new-gate-title")
    // Send confirmation
    check(!sendConfirmed(pressed: false, started: false, emptied: true, elapsed: 2), "confirm-press-false-emptied")
    check(!sendConfirmed(pressed: false, started: true, emptied: true, elapsed: 2, newTask: true, newConversationSelected: true)
          && !sendConfirmed(pressed: true, started: true, emptied: true, elapsed: 2, newTask: true)
          && sendConfirmed(pressed: false, started: false, emptied: false, elapsed: 0, newTask: true, tagged: true)
          && sendConfirmed(pressed: true, started: false, emptied: true, elapsed: 1, newTask: true, newConversationSelected: true),
          "confirm-new-task-evidence")
    func turnEvidence(_ title: String, _ label: String, _ selected: String = "c2") -> (Bool, Bool) {
        newTaskEvidence([NodeInfo(role: "AXWindow", label: title),
                         NodeInfo(role: "AXButton", label: "[GD:own]", ident: "sidebar.conversation.c1"),
                         NodeInfo(role: "AXButton", label: label, ident: "sidebar.conversation.c2"),
                         NodeInfo(role: "AXButton", label: "Stop")],
                        marker: "[GD:own]", beforeIds: ["c1"], selectedId: selected)
    }
    check(turnEvidence("Other", "[GD:own:T2]") == (false, false)
          && turnEvidence("Other", "Other", "c1") == (false, false)
          && turnEvidence("Other", "Other") == (false, true)
          && turnEvidence("New chat", "[GD:own]") == (true, false)
          && turnEvidence("[GD:own]", "[GD:peer]") == (true, false), "new-task-tag-or-selection")
    let owned = "[GD:a-1:T2] é"
    func mayClear(_ original: String?, _ current: String?, _ verified: Bool = true, _ attempted: Bool = false) -> Bool {
        ownsDraft(original: original, written: owned, current: current, verified: verified, sendAttempted: attempted)
    }
    check(mayClear("", owned) && !mayClear(nil, owned) && !mayClear(" ", owned) && !mayClear("", owned + "x")
          && !mayClear("", owned.decomposedStringWithCanonicalMapping) && !mayClear("", owned, false)
          && !mayClear("", owned, true, true) && !mayClear("", nil)
          && !ownsDraft(original: "", written: "[GD:]", current: "[GD:]", verified: true, sendAttempted: false),
          "rollback-ownership")
    check(isStrayBlank(" ") && isStrayBlank("\u{3000}\n") && !isStrayBlank("") && !isStrayBlank(nil) && !isStrayBlank(" a"), "stray-blank")
    check(interactiveWindow(241, 241, false) && !interactiveWindow(240, 600, false)
          && !interactiveWindow(800, 240, false) && !interactiveWindow(800, 500, true)
          && !interactiveWindow(800, 500, nil), "thumbnail-guard")
    check(sendConfirmed(pressed: false, started: true, emptied: false, elapsed: 0), "confirm-press-false-started")
    check(sendConfirmed(pressed: true, started: false, emptied: true, elapsed: 0.5) && !sendConfirmed(pressed: true, started: false, emptied: true, elapsed: 0.1), "confirm-pressed")
    // Receipt consistency: anything possibly mutated/written/sent is never fallbackSafe.
    for extra: [String: Any] in [["uiMutated": true], ["textWritten": true], ["submitted": true], ["sendState": "unknown"], ["pressReported": false],
                                 ["submissionUnconfirmed": true], ["clickedStop": true]] {
        var e = extra; e["fallbackSafe"] = true
        check((fail("x", "y", extra: e)["fallbackSafe"] as? Bool) == false, "receipt-\(extra.keys.first!)")
    }
    check((fail("x", "y", phase: "after-send", extra: ["fallbackSafe": true])["fallbackSafe"] as? Bool) == false, "receipt-phase")
    let cleanFail = fail("x", "y", extra: ["fallbackSafe": true])
    check((cleanFail["fallbackSafe"] as? Bool) == true && (cleanFail["uiMutated"] as? Bool) == false, "receipt-clean")
    let operation = OperationContext(command: "send")
    operation.uiMutated = true
    let writeFailure = fail("native-error", "test", ctx: operation, extra: ["fallbackSafe": true, "uiMutated": false])
    check(writeFailure["uiMutated"] as? Bool == true && writeFailure["fallbackSafe"] as? Bool == false, "receipt-write-sealed")
    operation.navigationAttempted = true
    operation.modelSwitchAttempted = true
    operation.popoverDismissed = false
    let caught = operation.failure("native-error", "test", fallbackAllowed: true)
    check(caught["uiMutated"] as? Bool == true && caught["fallbackSafe"] as? Bool == false
          && caught["navigationAttempted"] as? Bool == true && caught["modelSwitchAttempted"] as? Bool == true
          && caught["popoverDismissed"] as? Bool == false, "receipt-catch-sealed")
    operation.popoverDismissed = true
    let completed = operation.success(["submitted": true])
    check(completed["fallbackSafe"] as? Bool == false && completed["modelSwitchAttempted"] as? Bool == true
          && completed["uiMutated"] as? Bool == true && completed["navigated"] as? Bool == true, "receipt-success")
    // Reply identity gate (raw untruncated AXHeading > 300 chars, shortTag boundary, taskRoot, title, model)
    let longPrefix = String(repeating: "a", count: 350)
    let replyNodes: [NodeInfo] = [
        NodeInfo(role: "AXWindow", label: "Gemini — Fix build [GD:cf0e0d]"),
        NodeInfo(role: "AXButton", label: "Fix build [GD:cf0e0d], Ready", ident: "sidebar.conversation.c1", selected: true),
        NodeInfo(role: "AXButton", label: "Other [GD:other1], Ready", ident: "sidebar.conversation.c2", selected: false),
        NodeInfo(role: "AXButton", label: "3.1 Pro, Choose model", ident: "tab_stop_model_selector"),
        NodeInfo(role: "AXHeading", label: "\(longPrefix) [GD:cf0e0d-10d0dd] /tmp/tasks/gd_123/turn-1-10d0dd/TASK.md")
    ]
    let replyColonNodes = Array(replyNodes.prefix(4)) + [
        NodeInfo(role: "AXHeading", label: "[GD:510d84:T2] /tmp/tasks/gd_510/turn-2-0a7d96/TASK.md")
    ]
    func focus(_ n: [NodeInfo], id: String = "c1", title: String = "", tag: String = "cf0e0d", root: String = "/tmp/tasks/gd_123") -> Bool {
        let target = FocusTarget(["convId": id, "expectedTitle": title, "shortTag": tag, "taskRoot": root])
        return confirmFocusGate(n, selection: resolveSelection(n), target: target)
    }
    check(focus(replyNodes, title: "Fix build [GD:cf0e0d]", tag: "cf0e0d-10d0dd")
          && modelMatches(currentModel(replyNodes), "3.1 Pro"), "reply-gate-ok")
    check(focus(replyNodes) && focus(replyColonNodes, tag: "510d84", root: "/tmp/tasks/gd_510"), "reply-tag-hyphen-colon")
    check(!focus(replyNodes, id: "c2") && !focus(replyNodes, title: "Wrong title"), "reply-target-title")
    check(!focus(replyNodes, tag: "other1") && !focus(replyNodes, tag: "cf0e0d-10d0"), "reply-tag-boundary")
    check(!focus(replyNodes, root: "/tmp/tasks/gd_999") && !focus(replyNodes, root: "/tasks/gd_123"), "reply-root")
    check(!focus(replyNodes, tag: "") && !focus(replyNodes, root: ""), "reply-missing-marker")
    func focusTag(_ tag: String, id: String = "c1", root: String = "", tagOnly: Bool = true) -> Bool {
        confirmFocusGate(replyNodes, selection: resolveSelection(replyNodes),
                         target: FocusTarget(["convId": id, "shortTag": tag, "taskRoot": root, "tagOnly": tagOnly]))
    }
    check(focusTag("cf0e0d-10d0dd") && !focusTag("cf0e0d") && !focusTag("cf0e0d-10d0") && !focusTag("cf0e0d-10d0dd", id: "c2")
          && !focusTag("cf0e0d-10d0dd", tagOnly: false) && !focusTag("cf0e0d-10d0dd", root: "/tmp/tasks/gd_999"), "reply-tag-only")
    check(!modelMatches(currentModel(replyNodes), "Neon High"), "reply-model")
    check(stripSidebarStatus("Fix, update， 已完成") == "Fix, update", "focus-status-suffix")
    var stale = replyNodes
    stale[0].label = "Gemini — Other"
    check(!focus(stale), "focus-title-not-synced")
    check(!focus(replyNodes + [unselected[0]]), "focus-row-unique")
    let sameTitle = replyNodes + [NodeInfo(role: "AXButton", label: "Fix build [GD:cf0e0d], In progress", ident: "sidebar.conversation.c3")]
    check(focus(replyNodes, tag: "", root: "") && !focus(sameTitle, tag: "", root: "") && focus(sameTitle), "focus-title-disambiguation")
    let replyBase = Array(replyNodes.prefix(2))
    let splitHeadings = replyBase + [
        NodeInfo(role: "AXHeading", label: "[GD:cf0e0d-10d0dd]"),
        NodeInfo(role: "AXHeading", label: "/tmp/tasks/gd_123/turn-1-10d0dd/TASK.md")
    ]
    check(!focus(splitHeadings), "focus-split-headings")
    for role in ["AXTextArea", "AXTextField", "AXStaticText"] {
        check(!focus(replyBase + [NodeInfo(role: role, value: replyNodes[4].label)]), "focus-reject-\(role)")
    }
    check(!focus(replyBase + [NodeInfo(role: "AXHeading", value: replyNodes[4].label, inSidebar: true)]), "focus-sidebar")
    check(!focus(replyBase + [NodeInfo(role: "AXHeading", label: "cf0e0d /tmp/tasks/gd_123/turn-1-ab/TASK.md")]), "focus-bare-tag")
    for suffix in ["", "/turn-1-xyz/TASK.md", "/turn-1-ab/TASK.md.bak", "/turn-1-ab/TASK.md/other"] {
        check(!focus(replyBase + [NodeInfo(role: "AXHeading", label: "[GD:cf0e0d] /tmp/tasks/gd_123" + suffix)]), "focus-invalid-path-\(suffix)")
    }
    // Microsecond PID start-time check
    let selfStartUs = processStartUs(getpid())
    check(selfStartUs != nil && (selfStartUs ?? 0) > 0, "proc-start-us-self")
    check(matchesExpectedStartUs(selfStartUs, selfStartUs), "proc-start-us-exact")
    let legacySecUs = ((selfStartUs ?? 0) / 1_000_000) * 1_000_000
    check(matchesExpectedStartUs(selfStartUs, legacySecUs), "proc-start-us-legacy-sec")
    check(!matchesExpectedStartUs(2_000_001, 2_000_000, exact: true), "cancel-rejects-coarse-start")
    check(!matchesExpectedStartUs(1_700_000_123_456, 1_700_000_123_457), "proc-start-us-micro-strict")
    check(!matchesExpectedStartUs(selfStartUs, (selfStartUs ?? 0) + 5_000_000), "proc-start-us-mismatch")
    check(matchesExpectedStartUs(nil, nil), "proc-start-us-optional")
    check(matchesExpectedStartUs(123456, 123456, exact: true)
          && !matchesExpectedStartUs(123456, 123457, exact: true)
          && !matchesExpectedStartUs(nil, 123456, exact: true), "media-pid-microseconds")
    let paste = OperationContext(command: "paste-image")
    let refused = paste.failure("clipboard-changed", "test", fallbackAllowed: true)
    check(refused["pasteAttempted"] as? Bool == false && refused["pasteState"] as? String == "not-pasted"
          && refused["fallbackSafe"] as? Bool == false && refused["uiMutated"] as? Bool == false, "paste-refused")
    paste.uiMutated = true
    paste.pasteAttempted = true
    paste.pasteState = "unknown"
    paste.recordMedia(LiveTree(nodes: chips))
    let afterPaste = paste.failure("native-error", "test")
    check(afterPaste["phase"] as? String == "after-paste" && afterPaste["attachmentKeys"] as? [String] == keys
          && afterPaste["attachmentCount"] as? Int == 3 && afterPaste["readComplete"] as? Bool == true
          && afterPaste["stillUploading"] as? Bool == false && afterPaste["menuClosed"] as? Bool == true
          && afterPaste["pasteAttempted"] as? Bool == true && afterPaste["uiMutated"] as? Bool == true
          && afterPaste["fallbackSafe"] as? Bool == false && JSONSerialization.isValidJSONObject(afterPaste), "paste-catch")
    // 2A evidence: atomic post-paste observation transitions (no stale count/uploading mixed with incomplete/drifted)
    var obsSeq = PasteObservationState()
    obsSeq.recordVerified(attachmentCount: 1, uploading: true)
    obsSeq.recordIncomplete()
    check(obsSeq.readComplete == false && obsSeq.attachmentCount == nil && obsSeq.stillUploading == nil, "paste-obs-complete-then-incomplete")
    var obsDrift = PasteObservationState()
    obsDrift.recordVerified(attachmentCount: 1, uploading: false)
    obsDrift.recordDrifted()
    check(obsDrift.readComplete == true && obsDrift.attachmentCount == nil && obsDrift.stillUploading == nil, "paste-obs-complete-then-drifted")
    var obsEmpty = PasteObservationState()
    obsEmpty.finalizeNoSample()
    check(obsEmpty.readComplete == false && obsEmpty.attachmentCount == nil && obsEmpty.stillUploading == nil, "paste-obs-no-sample")
    var obsUploading = PasteObservationState()
    obsUploading.recordVerified(attachmentCount: 1, uploading: true)
    check(obsUploading.readComplete == true && obsUploading.attachmentCount == 1 && obsUploading.stillUploading == true, "paste-obs-uploading")
    // P1 #2: media send (skipPrep: true) must NOT overwrite sidebarBefore with nil inside addEvidence
    let sendMediaCtx = OperationContext(command: "send", skipPrep: true)
    let sendMediaReceipt = sendMediaCtx.success(["submitted": true, "sidebarBefore": ["prev_conv"]])
    check(sendMediaReceipt["sidebarBefore"] as? [String] == ["prev_conv"], "media-send-preserves-sidebar-before")
    // P2 #5: menu open after valid snapshot -> closeMenu succeeds right at deadline -> no stale count/uploading
    var obsMenuTimeout = PasteObservationState()
    obsMenuTimeout.recordVerified(attachmentCount: 1, uploading: true)
    obsMenuTimeout.recordIncomplete() // recorded upon entering !now.menus.isEmpty before closeMenu
    obsMenuTimeout.finalizeNoSample()
    check(obsMenuTimeout.readComplete == false && obsMenuTimeout.attachmentCount == nil && obsMenuTimeout.stillUploading == nil, "paste-obs-menu-close-timeout")

    let pasteIncomplete = OperationContext(command: "paste-image")
    pasteIncomplete.baselineAttachments = 0
    pasteIncomplete.readComplete = false
    let incompleteReceipt = pasteIncomplete.failure("paste-unconfirmed", "test", phase: "after-paste")
    check(incompleteReceipt["baselineAttachments"] as? Int == 0 && incompleteReceipt["attachmentCount"] == nil
          && incompleteReceipt["readComplete"] as? Bool == false && incompleteReceipt["stillUploading"] == nil, "paste-incomplete-evidence")
    let pasteUploading = OperationContext(command: "paste-image")
    pasteUploading.baselineAttachments = 0
    pasteUploading.attachmentCount = 1
    pasteUploading.readComplete = true
    pasteUploading.stillUploading = true
    let uploadingReceipt = pasteUploading.failure("paste-unconfirmed", "test", phase: "after-paste")
    check(uploadingReceipt["baselineAttachments"] as? Int == 0 && uploadingReceipt["attachmentCount"] as? Int == 1
          && uploadingReceipt["readComplete"] as? Bool == true && uploadingReceipt["stillUploading"] as? Bool == true, "paste-uploading-evidence")

    // 2A + Wave A5 monotonic transition-sampled folder foreground duration
    let t0 = Date(timeIntervalSince1970: 1000)
    var fgNever = FolderForegroundTracker()
    fgNever.beginTracking(hasUserWindow: true)
    fgNever.sample(geminiFront: false, at: t0)
    fgNever.sample(geminiFront: false, at: t0.addingTimeInterval(1.2))
    fgNever.finish(at: t0.addingTimeInterval(1.5))
    check(fgNever.totalMs == 0 && fgNever.measurementAvailable, "folder-fg-never-front-zero")
    var fgAlt = FolderForegroundTracker()
    fgAlt.beginTracking(hasUserWindow: true)
    fgAlt.sample(geminiFront: true, at: t0)
    fgAlt.sample(geminiFront: false, at: t0.addingTimeInterval(0.35))
    fgAlt.sample(geminiFront: true, at: t0.addingTimeInterval(0.80))
    fgAlt.sample(geminiFront: false, at: t0.addingTimeInterval(1.05))
    fgAlt.finish(at: t0.addingTimeInterval(1.2))
    check(fgAlt.totalMs == 600, "folder-fg-alternating-sum")
    let fgCtx = OperationContext(command: "prepare")
    fgCtx.beginFolderForeground(hasUserWindow: true)
    fgCtx.folderForegroundSampler.sampleNow(geminiFront: true, at: t0)
    fgCtx.folderForegroundSampler.sampleNow(geminiFront: false, at: t0.addingTimeInterval(0.42))
    fgCtx.beginFolderForeground(hasUserWindow: true)
    fgCtx.folderForegroundSampler.sampleNow(geminiFront: true, at: t0.addingTimeInterval(1.0))
    fgCtx.folderForegroundSampler.sampleNow(geminiFront: false, at: t0.addingTimeInterval(1.15))
    let fgReceipt = fgCtx.success(["phase": "prepared"])
    check(fgReceipt["folderForegroundMs"] as? Int == 570 && fgReceipt["folderMeasurementAvailable"] as? Bool == true, "folder-foreground-ms-sum")
    let fgUnmeasured = OperationContext(command: "prepare")
    fgUnmeasured.beginFolderForeground(hasUserWindow: false)
    let unmeasuredReceipt = fgUnmeasured.success(["phase": "prepared"])
    check(unmeasuredReceipt["folderForegroundMs"] == nil && unmeasuredReceipt["folderMeasurementAvailable"] as? Bool == false, "a5-folder-fg-unmeasured-nil")

    // Wave A2 + A5 dedicated self-test checks
    var waveAChecks: [String] = []
    func waveCheck(_ name: String, _ passed: Bool) {
        if passed { waveAChecks.append(name) } else { failures.append(name) }
    }
    var sessionSamples = 0
    func asleepSession() -> [String: Any] {
        sessionSamples += 1
        return ["ok": true, "displayAsleep": true]
    }
    waveCheck("a2-draft-rollback-session-gate",
        sessionBlockCode(asleepSession(), checkSession: false) == nil && sessionSamples == 0 &&
        sessionBlockCode(asleepSession()) == "display-asleep" && sessionSamples == 1)
    waveCheck("a2-send-session-gate",
        sessionBlockCode(["ok": true, "ready": true]) == nil &&
        sessionBlockCode(["ok": true, "locked": true]) == "screen-locked" &&
        sessionBlockCode(["ok": true, "onConsole": false]) == "screen-locked" &&
        sessionBlockCode(["ok": true, "displayAsleep": true]) == "display-asleep" &&
        sessionBlockCode(["ok": false]) == "session-state-unknown")
    let displayFailure = sessionSnapshot(screenLocked: false, onConsole: true, displayError: .failure,
                                         sampledAtMs: 1) { [] }
    waveCheck("a2-display-list-error", displayFailure["ok"] as? Bool == false &&
              sessionBlockCode(displayFailure) == "session-state-unknown")
    var busyCode = ""
    do { try checkMenuInput(folder: true, quiet: false) }
    catch DriverError.code(let code, _, _) { busyCode = code }
    catch {}
    waveCheck("a5-menu-input-isolation", busyCode == "input-busy" &&
              (try? checkMenuInput(folder: false, quiet: false)) != nil &&
              !mayReopenMenu(attempt: 1, picked: false, code: busyCode, retryCodes: folderMenuRetryCodes))
    let busyPrep = OperationContext(command: "prepare")
    func safeBusy(_ extra: [String: Any] = [:]) -> Bool {
        busyPrep.failure("input-busy", "test", extra: extra)["inputBusyRetrySafe"] as? Bool == true
    }
    check(!safeBusy(), "input-busy-missing-tree")
    busyPrep.readComplete = true
    busyPrep.menuClosed = true
    busyPrep.attachmentCount = 0
    busyPrep.stillUploading = false
    check(safeBusy(), "input-busy-untouched")
    check(busyPrep.failure("input-busy", "test", phase: "after-send")["inputBusyRetrySafe"] as? Bool == false
          && !safeBusy(["submitted": true]) && !safeBusy(["sendState": "unknown"]), "input-busy-send")
    busyPrep.readComplete = false
    check(!safeBusy(), "input-busy-incomplete")
    busyPrep.readComplete = true
    busyPrep.uiMutated = true
    check(!safeBusy(), "input-busy-unexplained-mutation")
    busyPrep.navigationAttempted = true
    check(safeBusy() && !safeBusy(["textWritten": true]) && !safeBusy(["pressReported": false]), "input-busy-navigation")
    for flag in [\OperationContext.modelSwitchAttempted, \.pasteAttempted, \.folderMutationAttempted,
                 \.folderSelectionAttempted, \.nonNavigationMutation, \.folderConnected] {
        busyPrep[keyPath: flag] = true
        check(!safeBusy(), "input-busy-side-effect")
        busyPrep[keyPath: flag] = false
    }
    busyPrep.menuClosed = false
    check(!safeBusy(), "input-busy-open-menu")
    var pauseClock = Date(timeIntervalSince1970: 0), typing = 5
    func pause(_ maxMs: Int) -> Bool? {
        inputPause(maxMs: maxMs, active: { typing -= 1; return typing >= 0 }, now: { pauseClock },
                   sleep: { pauseClock = pauseClock.addingTimeInterval($0) })["quiet"] as? Bool
    }
    check(pause(10_000) == true && abs(pauseClock.timeIntervalSince1970 - 0.5) < 0.01, "input-pause-found")
    typing = 1_000
    check(pause(2_000) == false && abs(pauseClock.timeIntervalSince1970 - 2.5) < 0.15, "input-pause-timeout")
    let taskPrep = OperationContext(command: "prepare")
    taskPrep.readComplete = true
    taskPrep.menuClosed = true
    taskPrep.attachmentCount = 0
    taskPrep.stillUploading = false
    taskPrep.markTaskSwitch()
    check(taskPrep.uiMutated && taskPrep.failure("input-busy", "test")["inputBusyRetrySafe"] as? Bool == true, "input-busy-task-switch")
    check(taskPrep.failure("tree-incomplete", "test")["navigationOnlyMutation"] as? Bool == true, "nav-only-mutation-prepare")
    check(OperationContext(command: "send").failure("tree-incomplete", "test")["navigationOnlyMutation"] as? Bool == false, "nav-only-mutation-send-blocked")
    for flag in [\OperationContext.modelSwitchAttempted, \.composerCleared, \.nonNavigationMutation,
                 \.pasteAttempted, \.folderMutationAttempted, \.folderSelectionAttempted, \.folderConnected] {
        taskPrep[keyPath: flag] = true
        check(taskPrep.failure("tree-incomplete", "test")["navigationOnlyMutation"] as? Bool == false, "nav-only-mutation-side-effect")
        taskPrep[keyPath: flag] = false
    }
    check(taskPrep.failure("tree-incomplete", "test", extra: ["textWritten": true])["navigationOnlyMutation"] as? Bool == false, "nav-only-mutation-text-written")
    check(taskPrep.failure("tree-incomplete", "test", extra: ["menuClosed": false])["navigationOnlyMutation"] as? Bool == false, "nav-only-mutation-menu-open")
    func menuActionBlocked(_ sample: [String: Any], expected: String) -> Bool {
        var actions = 0
        do {
            try withMenuSession(sample) { actions += 1 }
        } catch DriverError.code(let code, _, _) {
            return actions == 0 && code == expected
        } catch {}
        return false
    }
    waveCheck("a5-session-before-menu-open",
              menuActionBlocked(["ok": true, "locked": true], expected: "screen-locked") &&
              menuActionBlocked(["ok": false], expected: "session-state-unknown"))
    waveCheck("a5-session-before-folder-press",
              menuActionBlocked(asleepSession(), expected: "display-asleep") &&
              (try? withMenuSession(["ok": true, "ready": true]) { true }) == true)
    let endAssertion = DisplayAssertionEnd()
    var releases = 0
    let endQueue = DispatchQueue(label: "tensa.self-test.release")
    DispatchQueue.concurrentPerform(iterations: 4) { _ in
        endQueue.sync { endAssertion.once { releases += 1 } }
    }
    waveCheck("a2-assertion-release-once", releases == 1)

    let missing = FolderForegroundSampler()
    missing.start(hasUserWindow: true) { nil }
    let unavailable = missing.stopAndJoin()
    waveCheck("a5-folder-fg-all-nil", unavailable.totalMs == nil &&
              unavailable.sampleCount == 0 && !unavailable.measurementAvailable)
    waveCheck("a5-folder-fg-all-false", fgNever.totalMs == 0 &&
              fgNever.sampleCount == 2 && fgNever.measurementAvailable)
    var gap = FolderForegroundTracker()
    gap.beginTracking(hasUserWindow: true)
    gap.sample(geminiFront: true, atNs: 0)
    gap.sample(geminiFront: nil, atNs: 20_000_000)
    gap.sample(geminiFront: false, atNs: 60_000_000)
    gap.finish(atNs: 80_000_000)
    waveCheck("a5-folder-fg-gap", gap.totalMs == 60 && gap.sampleCount == 2)

    func exerciseFocus(_ name: String, before: FocusTop = .gemini, after: FocusTop = .original,
                       closed: Bool = true, paste: Bool = false, start: UInt64? = 1,
                       typed: Bool = false, typedDuringRaise: Bool = false,
                       active: Bool = false, focused: Bool = false, switchedToGemini: Bool = false, stale: Bool = false,
                       expectedRaises: Int = 0, expectedActivations: Int = 0) {
        var raises = 0, activations = 0
        executeFocusRestore(menuClosed: closed, isPaste: paste, startUs: start,
            identityMatches: { $0 == 1 && (!stale || raises == 0) },
            top: { raises == 0 ? before : after },
            geminiActive: { active || (raises > 0 && switchedToGemini) },
            geminiFocused: { focused },
            userInteracted: { typed || (raises > 0 && typedDuringRaise) },
            raise: { raises += 1; return true }, activate: { activations += 1 })
        waveCheck("a5-focus-" + name, raises == expectedRaises && activations == expectedActivations)
    }
    exerciseFocus("cross-space", before: .original, active: true, focused: true, expectedActivations: 1)
    exerciseFocus("cross-space-input", before: .original, typed: true, focused: true)
    exerciseFocus("cross-space-other", before: .other, focused: true)
    exerciseFocus("cross-space-paste", before: .original, paste: true, focused: true)
    exerciseFocus("cross-space-open", before: .original, closed: false, focused: true)
    waveCheck("b4-dedup", sameAXWindow(false, 7, 42, 7, 42) && !sameAXWindow(false, 7, 0, 7, 0)
        && !sameAXWindow(false, 6, 42, 7, 42) && sameAXWindow(true, 7, nil, 7, nil))
    let emptyInventory = GeminiInventory(errors: [kAXWindowsAttribute: .success, kAXMainWindowAttribute: .noValue,
                                                    kAXFocusedWindowAttribute: .attributeUnsupported])
    var incomplete = emptyInventory
    incomplete.complete = false
    waveCheck("b4-initializing", initializingInventory(emptyInventory, cgCount: 0)
        && !initializingInventory(emptyInventory, cgCount: nil) && !initializingInventory(emptyInventory, cgCount: 1)
        && !initializingInventory(incomplete, cgCount: 0))
    let budgetNow = Date(timeIntervalSince1970: 100)
    let budgetEnd = budgetNow.addingTimeInterval(18)
    waveCheck("b4-space-budget", spaceWriteBudget(budgetEnd, deadlineMs: 110000, now: budgetNow)
        && !spaceWriteBudget(budgetEnd, deadlineMs: 109999, now: budgetNow)
        && !spaceWriteBudget(budgetEnd, deadlineMs: nil, now: budgetNow)
        && !spaceWriteBudget(budgetNow, deadlineMs: 128000, now: budgetNow))
    waveCheck("b4-unreachable", missingWindowCode(emptyInventory, emptyInventory, 4, 4) == spaceUnreachable &&
        missingWindowCode(emptyInventory, incomplete, 4, 4) == incompleteInventory &&
        missingWindowCode(emptyInventory, emptyInventory, nil, nil) == incompleteInventory &&
        missingWindowCode(emptyInventory, emptyInventory, 4, 5) == incompleteInventory)
    waveCheck("b4-dialog", isTooltip("AXToolTip") && blockingWindow("", "", "open-panel") &&
        blockingWindow("AXSheet", "", "") && blockingWindow("", "AXDialog", ""))
    waveCheck("b4-state", spaceState(fullscreen: true, visible: false, minimized: false) == "isolated-fullscreen" &&
        spaceState(fullscreen: false, visible: true, minimized: false) == "shared-space" &&
        spaceState(fullscreen: false, visible: false, minimized: false) == "isolated-space" &&
        spaceState(fullscreen: true, visible: true, minimized: true) == "minimized")
    waveCheck("b4-idempotent", spaceAction(fullscreen: true, visible: false, isolate: true) == .unchanged &&
        spaceAction(fullscreen: false, visible: true, isolate: false) == .unchanged &&
        spaceAction(fullscreen: false, visible: false, isolate: false) == .manual &&
        spaceAction(fullscreen: false, visible: false, isolate: true) == .manual &&
        spaceAction(fullscreen: true, visible: false, isolate: false) == .write &&
        spaceAction(fullscreen: false, visible: true, isolate: true) == .write)
    for desired in [true, false] {
        var writes = 0, reads = 0
        var ticks: UInt64 = 0
        let (err, confirmed) = changeFullScreenOnce(desired, write: {
            writes += 1
            return .attributeUnsupported
        }, poll: { condition in
            for _ in 0..<5 {
                ticks += 500_000_000
                if condition() { return true }
            }
            return false
        }, read: { reads += 1; return reads == 1 ? nil : desired }, now: { ticks })
        waveCheck(desired ? "b4-isolate-once" : "b4-recall-once",
                  confirmed && err.rawValue == -25205 && writes == 1 && reads == 3)
    }
    waveCheck("b4-return", mayReturnToUser(.gemini, activeAllowed: true, matched: true, interacted: false) &&
        !mayReturnToUser(.other, activeAllowed: true, matched: true, interacted: false) &&
        !mayReturnToUser(.gemini, activeAllowed: true, matched: false, interacted: false) &&
        !mayReturnToUser(.gemini, activeAllowed: true, matched: true, interacted: true))
    exerciseFocus("menu-input", closed: false, typed: true)
    exerciseFocus("same-app-switch", before: .other)
    exerciseFocus("third-app", after: .other, expectedRaises: 1)
    exerciseFocus("during-raise", typedDuringRaise: true, expectedRaises: 1)
    exerciseFocus("active-gemini", active: true)
    exerciseFocus("active-focused", before: .gemini, active: true, focused: true, expectedRaises: 0, expectedActivations: 0)
    exerciseFocus("switch-gemini", switchedToGemini: true, expectedRaises: 1)
    exerciseFocus("missing-start", start: nil)
    exerciseFocus("stale-window", stale: true, expectedRaises: 1)
    exerciseFocus("already-front", before: .original)
    exerciseFocus("menu-open", closed: false, expectedRaises: 1)
    exerciseFocus("paste", paste: true, expectedRaises: 1)
    exerciseFocus("normal", expectedRaises: 1, expectedActivations: 1)
    if evaluateSessionState(screenLocked: false, onConsole: true, displaySleepStates: [false]) == SessionStateEvaluation(locked: false, displayAsleep: false, onConsole: true, ready: true)
        && evaluateSessionState(screenLocked: false, onConsole: true, displaySleepStates: [true, false]).displayAsleep == false
        && evaluateSessionState(screenLocked: false, onConsole: true, displaySleepStates: [true, true]).displayAsleep == true
        && evaluateSessionState(screenLocked: false, onConsole: true, displaySleepStates: []).displayAsleep == true
        && evaluateSessionState(screenLocked: true, onConsole: true, displaySleepStates: [false]).ready == false
        && evaluateSessionState(screenLocked: false, onConsole: false, displaySleepStates: [false]).ready == false {
        waveAChecks.append("a2-session-state-eval")
    } else {
        failures.append("a2-session-state-eval")
    }
    if unmeasuredReceipt["folderForegroundMs"] == nil && unmeasuredReceipt["folderMeasurementAvailable"] as? Bool == false {
        waveAChecks.append("a5-folder-fg-unmeasured-nil")
    }
    let sampler = FolderForegroundSampler()
    var probeHits = 0
    let timerFired = DispatchSemaphore(value: 0)
    sampler.start(hasUserWindow: true) {
        probeHits += 1
        if probeHits == 2 { timerFired.signal() }
        return true
    }
    _ = timerFired.wait(timeout: .now() + 2)
    let stoppedSnap = sampler.stopAndJoin()
    let hitsAfterStop = probeHits
    Thread.sleep(forTimeInterval: 0.035)
    if !stoppedSnap.active && (stoppedSnap.totalMs ?? 0) > 0 && stoppedSnap.sampleCount >= 2 && probeHits == hitsAfterStop {
        waveAChecks.append("a5-folder-fg-sampler-barrier")
    } else {
        failures.append("a5-folder-fg-sampler-barrier")
    }
    let focusOk = decideFocusRestore(menuClosed: false, isPaste: false, windowIdMatched: true, pidAlive: true, topIsGemini: true, geminiActive: false, userInteracted: false) == .raiseOnly
        && decideFocusRestore(menuClosed: true, isPaste: true, windowIdMatched: true, pidAlive: true, topIsGemini: true, geminiActive: false, userInteracted: false) == .raiseOnly
        && decideFocusRestore(menuClosed: true, isPaste: false, windowIdMatched: false, pidAlive: true, topIsGemini: true, geminiActive: false, userInteracted: false) == .none
        && decideFocusRestore(menuClosed: true, isPaste: false, windowIdMatched: true, pidAlive: false, topIsGemini: true, geminiActive: false, userInteracted: false) == .none
        && decideFocusRestore(menuClosed: true, isPaste: false, windowIdMatched: true, pidAlive: true, topIsGemini: false, geminiActive: false, userInteracted: false) == .none
        && decideFocusRestore(menuClosed: true, isPaste: false, windowIdMatched: true, pidAlive: true, topIsGemini: true, geminiActive: true, userInteracted: false) == .none
        && decideFocusRestore(menuClosed: true, isPaste: false, windowIdMatched: true, pidAlive: true, topIsGemini: true, geminiActive: false, userInteracted: true) == .none
        && decideFocusRestore(menuClosed: true, isPaste: false, windowIdMatched: true, pidAlive: true, topIsGemini: true, geminiActive: false, userInteracted: false) == .restoreFocus
    if focusOk {
        waveAChecks.append("a5-focus-restore-matrix")
    } else {
        failures.append("a5-focus-restore-matrix")
    }
    if menuOpenTimeout(folder: true) == 0.15 && menuOpenTimeout(folder: false) == 0.35 && folderSettlePause() == 0.15 && folderPressTimeout() == 0.15
        && menuPollInterval(folder: true) == 0.04 && menuPollInterval(folder: false) == 0.06 {
        waveAChecks.append("a5-menu-timeout-isolation")
    } else {
        failures.append("a5-menu-timeout-isolation")
    }

    // 2A safe New chat retry decision
    let oldSelBtn = NodeInfo(role: "AXButton", label: "Old task", ident: "sidebar.conversation.old1", selected: true)
    let otherSelBtn = NodeInfo(role: "AXButton", label: "Other task", ident: "sidebar.conversation.old2", selected: true)
    let cleanOldChat = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "Gemini — Old task"), oldSelBtn, NodeInfo(role: "AXTextArea", label: "Ask Gemini")], selection: .selected(id: "old1", source: .button))
    let otherOldChat = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "Gemini — Other task"), otherSelBtn, NodeInfo(role: "AXTextArea", label: "Ask Gemini")], selection: .selected(id: "old2", source: .button))
    let draftOldChat = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "Gemini — Old task"), oldSelBtn, NodeInfo(role: "AXTextArea", label: "Ask Gemini", value: "my draft")], selection: .selected(id: "old1", source: .button))
    let attachOldChat = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "Gemini — Old task"), oldSelBtn, NodeInfo(role: "AXTextArea", label: "Ask Gemini"), NodeInfo(role: "AXButton", label: "Remove attachment")], selection: .selected(id: "old1", source: .button))
    let folderAppearedChat = LiveTree(nodes: cleanOldChat.nodes + [folderChip, NodeInfo(role: "AXButton", label: "project")], selection: .selected(id: "old1", source: .button))
    let newChatTree = LiveTree(nodes: [NodeInfo(role: "AXWindow", label: "New chat"), NodeInfo(role: "AXTextArea", label: "Ask Gemini")])
    let incompleteTree = LiveTree(nodes: cleanOldChat.nodes, truncated: true, selection: .selected(id: "old1", source: .button))
    let oldSel = cleanOldChat.selection
    let noFolder = cleanOldChat.folder
    check(evaluateNewChatRetry(presses: 1, tree: cleanOldChat, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .retry, "new-chat-retry-clean")
    check(evaluateNewChatRetry(presses: 2, tree: cleanOldChat, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .stop, "new-chat-retry-cap-2")
    check(evaluateNewChatRetry(presses: 1, tree: cleanOldChat, initialSelection: oldSel, initialFolder: noFolder, canNav: false) == .stop, "new-chat-retry-unverified")
    check(evaluateNewChatRetry(presses: 1, tree: newChatTree, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .stop, "new-chat-retry-already-new")
    check(evaluateNewChatRetry(presses: 1, tree: incompleteTree, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .stop, "new-chat-retry-incomplete")
    check(evaluateNewChatRetry(presses: 1, tree: otherOldChat, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .stop, "new-chat-retry-selection-drifted")
    check(evaluateNewChatRetry(presses: 1, tree: draftOldChat, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .refuse("draft-present"), "new-chat-retry-draft")
    check(evaluateNewChatRetry(presses: 1, tree: attachOldChat, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .refuse("attachment-present"), "new-chat-retry-attachment")
    check(evaluateNewChatRetry(presses: 1, tree: folderAppearedChat, initialSelection: oldSel, initialFolder: noFolder, canNav: true) == .refuse("folder-present"), "new-chat-retry-new-folder")
    // 2A end-to-end New chat press state machine tests
    var pressCount = 0
    // Lazy switch happens AFTER final poll (during sleep) and is caught by fresh re-read before retry
    let lazyAfterPoll = executeNewChatPressFlow(
        initialSelection: oldSel, initialFolder: noFolder,
        pressFirst: { pressCount += 1; return false },
        pollAfterPress: { _ in false },
        refreshTree: { newChatTree },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in pressCount += 1; return true }
    )
    check(lazyAfterPoll == .opened && pressCount == 1, "new-chat-lazy-switch-after-poll-no-duplicate")
    pressCount = 0
    var secondPoll = 0
    let retryWin = executeNewChatPressFlow(
        initialSelection: oldSel, initialFolder: noFolder,
        pressFirst: { pressCount += 1; return false },
        pollAfterPress: { _ in secondPoll += 1; return secondPoll == 2 },
        refreshTree: { cleanOldChat },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in pressCount += 1; return true }
    )
    check(retryWin == .opened && pressCount == 2, "new-chat-failed-press-retries-once")
    pressCount = 0
    let draftBlocked = executeNewChatPressFlow(
        initialSelection: oldSel, initialFolder: noFolder,
        pressFirst: { pressCount += 1; return false },
        pollAfterPress: { _ in false },
        refreshTree: { draftOldChat },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in pressCount += 1; return true }
    )
    check(draftBlocked == .refuse("draft-present") && pressCount == 1, "new-chat-draft-never-retries")
    pressCount = 0
    let folderBlocked = executeNewChatPressFlow(
        initialSelection: oldSel, initialFolder: noFolder,
        pressFirst: { pressCount += 1; return false },
        pollAfterPress: { _ in false },
        refreshTree: { folderAppearedChat },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in pressCount += 1; return true }
    )
    check(folderBlocked == .refuse("folder-present") && pressCount == 1, "new-chat-new-folder-never-retries")
    pressCount = 0
    let bothFailed = executeNewChatPressFlow(
        initialSelection: oldSel, initialFolder: noFolder,
        pressFirst: { pressCount += 1; return false },
        pollAfterPress: { _ in false },
        refreshTree: { cleanOldChat },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in pressCount += 1; return false }
    )
    check(bothFailed == .pressFailed && pressCount == 2, "new-chat-both-press-failed-cap-2")
    pressCount = 0
    var waitedSecond: TimeInterval = 0
    let firstOkSecondPressFail = executeNewChatPressFlow(
        initialSelection: oldSel, initialFolder: noFolder,
        pressFirst: { pressCount += 1; return true },
        pollAfterPress: { w in waitedSecond = w; return false },
        refreshTree: { cleanOldChat },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in pressCount += 1; return false }
    )
    check(firstOkSecondPressFail == .didNotAppear && pressCount == 2 && waitedSecond == 4.5, "new-chat-first-ok-second-false-preserved")
    // Forced New chat reset on an already-New-chat page must fail closed when AXPress fails (never fall through via pollAfterPress).
    var forcedPolls = 0
    let forcedFail = executeNewChatPressFlow(
        initialSelection: .none, initialFolder: noFolder, forceNewChat: true,
        pressFirst: { false },
        pollAfterPress: { _ in forcedPolls += 1; return true },
        refreshTree: { newChatTree },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in true }
    )
    let forcedOk = executeNewChatPressFlow(
        initialSelection: .none, initialFolder: noFolder, forceNewChat: true,
        pressFirst: { true },
        pollAfterPress: { _ in true },
        refreshTree: { newChatTree },
        canNavigateCurrent: { _ in true },
        pressSecond: { _ in false }
    )
    check(forcedFail == .pressFailed && forcedPolls == 0 && forcedOk == .opened, "new-chat-force-reset-fail-closed")
    // Zombie New chat detour picks a different inactive conversation first, falling back to rolledBackConvId only when alone.
    let rbRow = NodeInfo(role: "AXButton", label: "Rolled back", ident: "sidebar.conversation.c_rb", inSidebar: true)
    let busyOther = NodeInfo(role: "AXButton", label: "Running, In progress", ident: "sidebar.conversation.c_busy", inSidebar: true)
    let idleOther = NodeInfo(role: "AXButton", label: "Old completed", ident: "sidebar.conversation.c_other", inSidebar: true)
    check(pickDetourRowIndex([rbRow, busyOther, idleOther], preferredConvId: "c_rb") == 2
          && pickDetourRowIndex([rbRow, busyOther], preferredConvId: "c_rb") == 0
          && pickDetourRowIndex([busyOther], preferredConvId: "c_rb") == nil,
          "zombie-new-chat-detour-row")
    // 2A brief wait when New chat page momentarily shows Stop button
    let busyNewChat = LiveTree(nodes: newChatTree.nodes + [NodeInfo(role: "AXButton", label: "Stop", ident: "stop_button")])
    var busyTree = busyNewChat
    var busyPolls = 0
    runNewChatBusyWait(tree: &busyTree) { accept in
        for sample in [busyNewChat, newChatTree] {
            busyPolls += 1
            if accept(sample) { return true }
        }
        return false
    }
    check(busyPolls == 2 && busyTree.first(isStopButton) == nil, "new-chat-busy-wait-clears")
    var idleTree = newChatTree
    var idlePolls = 0
    runNewChatBusyWait(tree: &idleTree) { _ in idlePolls += 1; return true }
    check(idlePolls == 0, "new-chat-busy-wait-noop-when-idle")
    let prep = OperationContext(command: "prepare")
    check(prep.deadline.timeIntervalSinceNow <= 28.5, "prepare-deadline")
    let prepOffscreen = prep.failure("conversation-not-visible", "offscreen", fallbackAllowed: true)
    check(prepOffscreen["fallbackSafe"] as? Bool == true, "prepare-zero-mutation-fallback")
    prep.recordMedia(LiveTree(nodes: []))
    prep.baselineAttachments = 0
    prep.baselineAttachmentKeys = []
    prep.sidebarBefore = ["c1"]
    prep.uiMutated = true
    prep.contextStable = true
    let absent = prep.failure("folder-not-authorized", "test")
    check(absent["folderState"] as? String == "absent" && absent["folderSelectionAttempted"] as? Bool == false
          && absent["contextStable"] as? Bool == true && absent["baselineAttachments"] as? Int == 0
          && absent["baselineAttachmentKeys"] as? [String] == [] && absent["sidebarBefore"] as? [String] == ["c1"]
          && absent["menuClosed"] as? Bool == true && absent["fallbackSafe"] as? Bool == false
          && JSONSerialization.isValidJSONObject(absent), "folder-absent-receipt")
    prep.observedModel = "Neon"
    let prepared = prep.success(["phase": "prepared"])
    check(prepared["folderConnected"] as? Bool == false && prepared["connectedFolder"] as? String == ""
          && prepared["actualModelLabel"] as? String == "Neon" && prepared["currentModel"] as? String == "Neon"
          && prepared["navigationAttempted"] as? Bool == false && prepared["modelSwitchAttempted"] as? Bool == false
          && prepared["folderMutationAttempted"] as? Bool == false && prepared["fallbackSafe"] as? Bool == false,
          "prepared-receipt")
    paste.pasteState = "confirmed"
    let pasted = paste.success(["phase": "pasted"])
    check(pasted["phase"] as? String == "pasted" && pasted["pasteState"] as? String == "confirmed"
          && pasted["pasteAttempted"] as? Bool == true && pasted["attachmentKeys"] as? [String] == keys
          && pasted["menuClosed"] as? Bool == true && pasted["fallbackSafe"] as? Bool == false, "pasted-receipt")
    let detach = OperationContext(command: "detach-folder")
    let detachOffscreen = detach.failure("conversation-not-visible", "offscreen", fallbackAllowed: true)
    check(detachOffscreen["fallbackSafe"] as? Bool == true, "detach-zero-mutation-fallback")
    detach.recordMedia(LiveTree())
    let detached = detach.success(["detached": true, "alreadyAbsent": true])
    check(detached["folderState"] as? String == "absent" && detached["uiMutated"] as? Bool == false, "detached-receipt")
    // Discover classifiers
    check(isAuthScreen([NodeInfo(role: "AXButton", label: "Sign in with Google")], hasComposer: false), "discover-auth")
    check(!isAuthScreen([NodeInfo(role: "AXButton", label: "Sign in with Google")], hasComposer: true), "discover-auth-composer")
    check(isConnectorDetailsPage([NodeInfo(role: "AXButton", label: "Back", ident: "tab_stop_back_header_Connectors")], hasComposer: false), "discover-connector")
    check(hasSidebarNode([NodeInfo(role: "AXButton", label: "Toggle", ident: "sidebar_toggle")]), "discover-sidebar")
    let toggle = NodeInfo(role: "AXButton", label: "Toggle Sidebar", ident: "sidebar_toggle")
    check(collapsedSidebarToggle([NodeInfo(role: "AXTextArea", label: "What’s next?"), toggle]) == 1
          && collapsedSidebarToggle([toggle, NodeInfo(role: "AXOutline", label: "Sidebar")]) == nil
          && collapsedSidebarToggle([toggle, NodeInfo(role: "AXButton", label: "New chat")]) == nil
          && collapsedSidebarToggle([]) == nil && recognizedControls([toggle])["newChat"] == true, "collapsed-sidebar")
    // Post-send evidence ignores incomplete trees
    check(sendEvidence(nodes, complete: false) == (false, false), "evidence-incomplete")
    check(sendEvidence(nodes, complete: true).started, "evidence-started")
    check(scrollValue(current: 0, rowMid: 1500, viewMid: 500, contentHeight: 3000, viewHeight: 1000) == 0.5
          && scrollValue(current: 0.5, rowMid: -900, viewMid: 500, contentHeight: 3000, viewHeight: 1000) == 0
          && scrollValue(current: 0, rowMid: 9000, viewMid: 500, contentHeight: 3000, viewHeight: 1000) == 1
          && scrollValue(current: 0, rowMid: 10, viewMid: 5, contentHeight: 900, viewHeight: 1000) == nil, "sidebar-scroll")
    let root = "/data/gemini/gd_1"
    let sentPrompt = "[GD:ab-cd] read \(root)/turn-1/TASK.md"
    check(isRestoredPrompt(sentPrompt, sent: ["other", sentPrompt])
          && !isRestoredPrompt("[GD:ab-cd]  read \(root)/turn-1/TASK.md", sent: [sentPrompt])
          && !isRestoredPrompt(sentPrompt + "\n", sent: [sentPrompt])
          && !isRestoredPrompt(sentPrompt + " and my own words", sent: [sentPrompt])
          && !isRestoredPrompt("note " + sentPrompt, sent: [sentPrompt])
          && !isRestoredPrompt(sentPrompt, sent: [])
          && !isRestoredPrompt("no marker", sent: ["no marker"]), "restored-prompt")
    // F03 live rollback to New chat: require exactly one matching inactive target row, reject missing/duplicate/active/edited/selected.
    let ncWin = NodeInfo(role: "AXWindow", label: "Gemini — New chat")
    let ncIdleRow = NodeInfo(role: "AXButton", label: "执行任务书交付计划", ident: "sidebar.conversation.c_rb1", inSidebar: true)
    let ncBusyRow = NodeInfo(role: "AXButton", label: "执行任务书交付计划, In progress", ident: "sidebar.conversation.c_rb1", inSidebar: true)
    let ncAttnRow = NodeInfo(role: "AXButton", label: "执行任务书交付计划, Needs attention", ident: "sidebar.conversation.c_rb1", inSidebar: true)
    let rbTarget = FocusTarget(["convId": "c_rb1", "shortTag": "ab-cd", "taskRoot": root])
    let ncStopBtn = NodeInfo(role: "AXButton", label: "Stop", ident: "stop_button")
    let ncAllowBtn = NodeInfo(role: "AXButton", label: "Allow", ident: "tab_stop_Allow")
    let ncCancelBtn = NodeInfo(role: "AXButton", label: "Cancel", ident: "tab_stop_Cancel")
    let assignComposer = NodeInfo(role: "AXTextArea", label: "Assign a task")
    let replyComposer = NodeInfo(role: "AXTextArea", label: "What’s next?")
    let stateBWin = NodeInfo(role: "AXWindow", label: "Gemini — 执行任务书交付计划")
    let stateBWrongWin = NodeInfo(role: "AXWindow", label: "Gemini — 其他对话")
    let stateBHeading = NodeInfo(role: "AXHeading", label: sentPrompt)
    check(isRestoredToNewChat([ncWin, ncIdleRow], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncIdleRow, ncIdleRow], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncIdleRow], complete: true, selection: .none, target: rbTarget, sent: [], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncIdleRow], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt + " 先别发")
          && !isRestoredToNewChat([ncWin, ncBusyRow], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncAttnRow], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncIdleRow, ncStopBtn], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncIdleRow, ncAllowBtn, ncCancelBtn], complete: true, selection: .none, target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([ncWin, ncIdleRow], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          // State B (real Gemini 1.159.5 after title generation): selected target conv with 0 headings + Assign a task composer + exact draft (even with stale In progress pill).
          && isRestoredToNewChat([stateBWin, ncBusyRow, assignComposer], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([stateBWin, ncBusyRow, assignComposer], complete: false, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([stateBWin, ncBusyRow, replyComposer], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([stateBWin, ncBusyRow, assignComposer, stateBHeading], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([stateBWrongWin, ncBusyRow, assignComposer], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt)
          && !isRestoredToNewChat([stateBWin, ncBusyRow, assignComposer], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt + " 先别发")
          && !isRestoredToNewChat([stateBWin, ncBusyRow, assignComposer, ncStopBtn], complete: true, selection: .selected(id: "c_rb1", source: .button), target: rbTarget, sent: [sentPrompt], draft: sentPrompt),
          "restored-to-new-chat")
    check(restoredDraftUnchanged(expected: sentPrompt, current: sentPrompt, sent: [sentPrompt])
          && !restoredDraftUnchanged(expected: sentPrompt, current: sentPrompt + "x", sent: [sentPrompt])
          && !restoredDraftUnchanged(expected: sentPrompt, current: nil, sent: [sentPrompt])
          && !restoredDraftUnchanged(expected: sentPrompt, current: sentPrompt, sent: []),
          "restored-draft-toctou")
    // F03 reused empty convId from sidebarBefore: require matching selected row title + leading marker, reject stale/quoted/missing/foreign.
    let reusedWin = NodeInfo(role: "AXWindow", label: "Gemini — 执行任务书交付计划")
    let staleWin = NodeInfo(role: "AXWindow", label: "Gemini — 旧对话标题")
    let reusedHeading = NodeInfo(role: "AXHeading", label: sentPrompt)
    let quotedHeading = NodeInfo(role: "AXHeading", label: "请分析这条日志: \(sentPrompt)")
    let foreignHeading = NodeInfo(role: "AXHeading", label: "[GD:other-run] read \(root)/turn-1/TASK.md")
    let reusedEv = newTaskEvidence([reusedWin, ncIdleRow, reusedHeading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    let staleTitleEv = newTaskEvidence([staleWin, ncIdleRow, reusedHeading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    let missingRowEv = newTaskEvidence([reusedWin, reusedHeading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    let quotedEv = newTaskEvidence([reusedWin, ncIdleRow, quotedHeading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    let reusedForeignEv = newTaskEvidence([reusedWin, ncIdleRow, reusedHeading, foreignHeading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    let ncHeadingEv = newTaskEvidence([ncWin, ncIdleRow, reusedHeading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    check(reusedEv.tagged && !staleTitleEv.tagged && !missingRowEv.tagged && !quotedEv.tagged && !reusedForeignEv.tagged && !ncHeadingEv.tagged,
          "reused-conv-id-evidence")
    // Mixed-session guard in confirmFocusGate & sendIdentityProof: allow multi-turn same session, reject mixed A+B session.
    let t1Heading = NodeInfo(role: "AXHeading", label: "[GD:ab-cd] read \(root)/turn-1-11aa22/TASK.md")
    let sameSessT2 = NodeInfo(role: "AXHeading", label: "[GD:ab-ef:T2] read \(root)/turn-2-33bb44/TASK.md")
    let foreignSessHeading = NodeInfo(role: "AXHeading", label: "[GD:zz-99] read /data/gemini/gd_2/turn-1-55cc66/TASK.md")
    let selRb = SelectionState.selected(id: "c_rb1", source: .button)
    check(confirmFocusGate([reusedWin, ncIdleRow, t1Heading, sameSessT2], selection: selRb, target: rbTarget)
          && !confirmFocusGate([reusedWin, ncIdleRow, t1Heading, foreignSessHeading], selection: selRb, target: rbTarget),
          "mixed-session-focus-gate")
    let cleanProof = sendIdentityProof([reusedWin, ncIdleRow, t1Heading], complete: true, selection: selRb, marker: "[GD:ab-cd]")
    let mixedProof = sendIdentityProof([reusedWin, ncIdleRow, t1Heading, foreignSessHeading], complete: true, selection: selRb, marker: "[GD:ab-cd]")
    let staleProof = sendIdentityProof([staleWin, ncIdleRow, t1Heading], complete: true, selection: selRb, marker: "[GD:ab-cd]")
    let foreignTitleWin = NodeInfo(role: "AXWindow", label: "Gemini — [GD:zz-11] prior")
    let foreignTitleRow = NodeInfo(role: "AXButton", label: "[GD:zz-11] prior", ident: "sidebar.conversation.c_rb1", inSidebar: true)
    let foreignTitleProof = sendIdentityProof([foreignTitleWin, foreignTitleRow, t1Heading], complete: true, selection: selRb, marker: "[GD:ab-cd]")
    let foreignTitleEv = newTaskEvidence([foreignTitleWin, foreignTitleRow, t1Heading], marker: "[GD:ab-cd]", beforeIds: ["c_rb1"], selectedId: "c_rb1")
    check(cleanProof?["convId"] as? String == "c_rb1"
          && cleanProof?["ownLeadingMarker"] as? Bool == true
          && cleanProof?["foreignMarkerSeen"] as? Bool == false
          && mixedProof?["foreignMarkerSeen"] as? Bool == true
          && foreignTitleProof?["foreignMarkerSeen"] as? Bool == true
          && !foreignTitleEv.tagged
          && staleProof == nil,
          "send-identity-proof")
    let dialog = [NodeInfo(role: "AXButton", label: "Cancel", ident: "tab_stop_Cancel"), NodeInfo(role: "AXButton", label: "Allow", ident: "tab_stop_Allow")]
    var answered = dialog
    answered[1].enabled = false
    check(folderDialogCancel(dialog) == 0 && folderDialogCancel([dialog[0]]) == nil && folderDialogCancel(answered) == nil
          && folderDialogCancel(dialog + dialog) == nil && folderDialogCancel([]) == nil, "folder-dialog-cancel")
    let card = NodeInfo(role: "AXButton", label: "Allow once")
    var usedCard = card
    usedCard.enabled = false
    // Read from Gemini 1.159.5 with the pointer resting on the first of two pictures.
    let hovered = [NodeInfo(role: "AXButton", label: "Preview attachment", help: "385B202F.png"),
                   NodeInfo(role: "AXButton", label: "Remove attachment", help: "385B202F.png"),
                   NodeInfo(role: "AXButton", label: "Preview attachment", help: "72706B12.png")]
    check(attachmentIdentityKeys(in: hovered) == ["385B202F.png", "72706B12.png"]
          && attachmentChipIndices(in: [hovered[1]]).count == 1
          && attachmentChipIndices(in: [hovered[0], hovered[0], hovered[1]]).count == 2
          && attachmentChipIndices(in: [hovered[2], hovered[1]]).count == 2, "hovered-attachment")
    let page = recognizedControls(nodes + [NodeInfo(role: "AXButton", label: "New chat", ident: "new_chat_button")])
    check(page["composer"] == true && page["newChat"] == true
          && recognizedControls([]).values.allSatisfy { !$0 }, "recognized-controls")
    let deny = NodeInfo(role: "AXButton", label: "拒绝")
    check(awaitsApproval(dialog) && awaitsApproval([card, deny]) && awaitsApproval([card, NodeInfo(role: "AXButton", label: "Deny")])
          && !awaitsApproval([card]) && !awaitsApproval([deny]) && !awaitsApproval([usedCard, deny]) && !awaitsApproval(answered)
          && !awaitsApproval([NodeInfo(role: "AXStaticText", label: "Allow Gemini to do this?"), deny]),
          "awaits-approval")
    let halt = NodeInfo(role: "AXButton", label: "停止", ident: "tab_stop_停止"), goOn = NodeInfo(role: "AXButton", label: "继续", ident: "tab_stop_继续")
    check(awaitsApproval([halt, goOn]) && !awaitsApproval([halt]) && !awaitsApproval([goOn]), "asks-about-backup")
    // Stop decision
    check(stopDecision(nodes, complete: false, selection: resolveSelection(nodes), convId: "c1") == "incomplete", "stop-incomplete")
    check(stopDecision(nodes, complete: true, selection: resolveSelection(nodes), convId: "c2") == "not-selected", "stop-not-selected")
    check(stopDecision(nodes, complete: true, selection: resolveSelection(nodes), convId: "c1") == "press", "stop-press")
    let idle = nodes.filter { !isStopButton($0) }
    let idleClean = idle.filter { !isPendingApprovalControl($0) }
    check(stopDecision(idle, complete: true, selection: resolveSelection(idle), convId: "c1") == "idle-unverified", "stop-idle-complete-pending-approval")
    check(stopDecision(idleClean, complete: true, selection: resolveSelection(idleClean), convId: "c1") == "already-stopped", "stop-idle")
    check(stopDecision(idleClean + [NodeInfo(role: "AXButton", label: "Allow"), NodeInfo(role: "AXButton", label: "Deny")], complete: true, selection: resolveSelection(idleClean), convId: "c1") == "idle-unverified", "stop-idle-complete-awaits-approval")
    check(stopDecision(idleClean, complete: false, selection: resolveSelection(idleClean), convId: "c1") == "incomplete", "stop-idle-incomplete")

    // Wave 3B1: Dual-lane C+H scanTree, completeness gates, stale-attribute, observer-unregister
    final class MockElem {
        let info: NodeInfo
        let children: [MockElem]
        let failStale: Bool
        init(_ info: NodeInfo, _ children: [MockElem] = [], failStale: Bool = false) {
            self.info = info; self.children = children; self.failStale = failStale
        }
    }
    func runMockScan(_ root: MockElem, maxElements: Int = 2400, targetConvId: String = "") -> ScannedTree<MockElem> {
        scanTree(root, maxElements: maxElements, deadline: Date().addingTimeInterval(5),
                 scope: .window, targetConvId: targetConvId,
                 readNode: { el, _ in
                     if el.failStale { throw ReadFailure.staleElement }
                     return (el.info, el.children)
                 })
    }
    // 1. lane-long-history: 5000 history nodes preserving composer/Stop/trailing approval/error banner/selected row
    var longHistoryChildren: [MockElem] = (0..<4998).map { i in
        MockElem(NodeInfo(role: "AXStaticText", label: "msg-\(i)"))
    }
    longHistoryChildren.append(MockElem(NodeInfo(role: "AXStaticText", label: "Something went wrong")))
    longHistoryChildren.append(MockElem(NodeInfo(role: "AXButton", label: "Allow once", ident: "allow_button")))
    let longWindow = MockElem(NodeInfo(role: "AXWindow", label: "Gemini — Long Chat"), [
        MockElem(NodeInfo(role: "AXSplitGroup"), [
            MockElem(NodeInfo(role: "AXScrollArea"), [
                MockElem(NodeInfo(role: "AXOutline"), [
                    MockElem(NodeInfo(role: "AXButton", label: "Long Chat, In progress", ident: "sidebar.conversation.c1", selected: true)),
                    MockElem(NodeInfo(role: "AXButton", label: "Other", ident: "sidebar.conversation.c2"))
                ]),
                MockElem(NodeInfo(role: "AXScrollBar"))
            ]),
            MockElem(NodeInfo(role: "AXScrollArea"), longHistoryChildren)
        ]),
        MockElem(NodeInfo(role: "AXGroup"), [
            MockElem(NodeInfo(role: "AXScrollArea"), [
                MockElem(NodeInfo(role: "AXTextArea", label: "What’s next?", value: "What’s next?"))
            ]),
            MockElem(NodeInfo(role: "AXButton", label: "Stop response", ident: "stop_button"))
        ])
    ])
    let longTree = runMockScan(longWindow, maxElements: 2400)
    check(longTree.truncated && longTree.historyTruncated && longTree.controlsComplete
          && longTree.selection == .selected(id: "c1", source: .button)
          && longTree.nodes.contains(where: { isComposer($0, mode: "reply") })
          && longTree.nodes.contains(where: isStopButton)
          && longTree.nodes.contains(where: isPendingApprovalControl)
          && longTree.nodes.contains(where: { $0.label == "Something went wrong" }), "lane-long-history")

    // 2. lane-order: preorder output preserves document order (sidebar -> scrollArea -> history suffix -> composer)
    let scrollIdx = longTree.nodes.firstIndex(where: { $0.role == "AXScrollArea" }) ?? -1
    let msg4997Idx = longTree.nodes.firstIndex(where: { $0.label == "msg-4997" }) ?? -1
    let errIdx = longTree.nodes.firstIndex(where: { $0.label == "Something went wrong" }) ?? -1
    let allowIdx = longTree.nodes.firstIndex(where: { $0.label == "Allow once" }) ?? -1
    let compIdx = longTree.nodes.firstIndex(where: { isComposer($0, mode: "reply") }) ?? -1
    check(scrollIdx >= 0 && scrollIdx < msg4997Idx && msg4997Idx < errIdx && errIdx < allowIdx && allowIdx < compIdx, "lane-order")

    // 3. lane-suffix: right-to-left H DFS keeps trailing suffix and drops oldest head
    check(!longTree.nodes.contains(where: { $0.label == "msg-0" })
          && longTree.nodes.contains(where: { $0.label == "msg-4997" }), "lane-suffix")

    // 4. lane-overflow-fallback: C soft cap 900 overflow merges remaining C stack into H preserving tail
    var overflowBranches: [MockElem] = (0..<950).map { i in
        MockElem(NodeInfo(role: "AXStaticText", label: "chrome-\(i)"))
    }
    overflowBranches.append(MockElem(NodeInfo(role: "AXTextArea", label: "What’s next?", value: "What’s next?")))
    overflowBranches.append(MockElem(NodeInfo(role: "AXButton", label: "Send", ident: "send_button")))
    let overflowWindow = MockElem(NodeInfo(role: "AXWindow", label: "Gemini"), overflowBranches)
    let overflowTree = runMockScan(overflowWindow, maxElements: 1000)
    check(overflowTree.nodes.contains(where: { $0.role == "AXTextArea" })
          && overflowTree.nodes.contains(where: isSendButton)
          && !overflowTree.controlsComplete, "lane-overflow-fallback")

    // 5. lane-skip-unselected: targetConvId skips H completely when C confirms another conversation is selected
    let skipTree = runMockScan(longWindow, maxElements: 2400, targetConvId: "c2")
    check(skipTree.historySkippedUnselected && skipTree.historyScanned == 0
          && skipTree.selection == .selected(id: "c1", source: .button)
          && skipTree.controlsComplete
          && !skipTree.nodes.contains(where: { $0.label == "msg-4997" }), "lane-skip-unselected")

    // A connector scroll area is not chat history. Simulate a slow deferred pass
    // and verify a full rescan still sees the last control and enforces hard limits.
    let listRoot = MockElem(NodeInfo(role: "AXWindow"), [
        MockElem(NodeInfo(role: "AXButton", ident: ConnectorNav.connectors.rawValue)),
        MockElem(NodeInfo(role: "AXScrollArea"), overflowBranches)])
    func scanList(full: Bool, limit: Int = 1200) -> ScannedTree<MockElem> {
        let start = Date()
        var count = 0
        return scanTree(listRoot, maxElements: limit, deadline: start.addingTimeInterval(4), fullWindow: full,
            now: { start.addingTimeInterval(count >= 3 ? 3 : 0) },
            readNode: { el, _ in count += 1; return (el.info, el.children) })
    }
    let deferredList = scanList(full: false), fullList = scanList(full: true)
    check(deferredList.historyTruncated && deferredList.needsCustomizeRescan && !deferredList.controlsComplete
        && fullList.complete && fullList.historyScanned == 0 && fullList.nodes.contains(where: isSendButton)
        && !isSafeCustomizePage(LiveTree(nodes: fullList.nodes)) && scanList(full: true, limit: 900).truncated,
        "customize-rescan-no-hidden-composer")

    // 6. controls-complete-gate: missing composer or low H scan yields controlsComplete == false
    let noComposerWindow = MockElem(NodeInfo(role: "AXWindow", label: "Gemini"), [
        MockElem(NodeInfo(role: "AXScrollArea"), longHistoryChildren)
    ])
    let noComposerTree = runMockScan(noComposerWindow, maxElements: 2400)
    let tinyBudgetTree = runMockScan(longWindow, maxElements: 100)
    check(!noComposerTree.controlsComplete && !tinyBudgetTree.controlsComplete && longTree.controlsComplete, "controls-complete-gate")

    // 7. send-still-strict: sendGate refuses truncated trees (conversation-too-long when controlsComplete, tree-incomplete otherwise)
    let sendTooLong = sendGate(ready, complete: false, selection: resolveSelection(ready),
                               mode: "reply", convId: "c1", text: "hello", expectAttachments: 0,
                               expectFolder: "", composerIndex: 1, sameComposer: true, controlsComplete: true)
    let sendInc = sendGate(ready, complete: false, selection: resolveSelection(ready),
                           mode: "reply", convId: "c1", text: "hello", expectAttachments: 0,
                           expectFolder: "", composerIndex: 1, sameComposer: true, controlsComplete: false)
    check(sendTooLong == "conversation-too-long" && sendInc == "tree-incomplete", "send-still-strict")

    // 8. stop-truncated: stopDecision accepts controlsComplete; stopIdleConfirmed enforces >= 800ms + no pending approval
    let idleNoApproval = idle.filter { !isPendingApprovalControl($0) }
    check(stopDecision(nodes, complete: false, selection: resolveSelection(nodes), convId: "c1", controlsComplete: true) == "press"
          && stopDecision(idle, complete: false, selection: resolveSelection(idle), convId: "c1", controlsComplete: true) == "idle-unverified"
          && stopDecision(idleNoApproval, complete: false, selection: resolveSelection(idleNoApproval), convId: "c1", controlsComplete: true) == "already-stopped",
          "stop-truncated")
    var idleApprovalTree = ScannedTree<Int>(nodes: idle, truncated: true, controlsComplete: true, selection: resolveSelection(idle))
    idleApprovalTree.historyTruncated = true
    var idleCleanTree = ScannedTree<Int>(nodes: idleNoApproval, truncated: true, controlsComplete: true, selection: resolveSelection(idleNoApproval))
    idleCleanTree.historyTruncated = true
    check(!stopIdleConfirmed(first: idleApprovalTree, second: idleApprovalTree, elapsedMs: 900, convId: "c1")
          && !stopIdleConfirmed(first: idleCleanTree, second: idleCleanTree, elapsedMs: 500, convId: "c1")
          && stopIdleConfirmed(first: idleCleanTree, second: idleCleanTree, elapsedMs: 850, convId: "c1"),
          "stop-truncated-dual-sample")

    // 9. stale-attribute: checkedValue classifies .invalidUIElement as .staleElement; scanTree skips stale in history without ioError
    var staleErr = AXError.invalidUIElement
    let axStaleVal = AXValueCreate(.axError, &staleErr)!
    var caughtStale = false
    do { _ = try checkedValue(axStaleVal) } catch ReadFailure.staleElement { caughtStale = true } catch {}
    let staleWindow = MockElem(NodeInfo(role: "AXWindow", label: "Gemini"), [
        MockElem(NodeInfo(role: "AXScrollArea"), [
            MockElem(NodeInfo(role: "AXStaticText", label: "stale"), failStale: true),
            MockElem(NodeInfo(role: "AXStaticText", label: "ok"))
        ])
    ])
    let staleTree = runMockScan(staleWindow, maxElements: 200)
    check(caughtStale && !staleTree.ioError && staleTree.nodes.contains(where: { $0.label == "ok" }), "stale-attribute")

    check(folderFallbackCode(.disabled(0)) == "folder-unavailable"
          && folderFallbackCode(.notFound) == "folder-not-authorized", "disabled-folder-distinct")

    let staleSidebar = runMockScan(MockElem(NodeInfo(role: "AXWindow"), [
        MockElem(NodeInfo(role: "AXOutline"), [
            MockElem(NodeInfo(role: "AXRow"), failStale: true),
            MockElem(NodeInfo(role: "AXButton", label: "Other", ident: "sidebar.conversation.other"))
        ])
    ]))
    check(staleSidebar.sidebarBounded && staleSidebar.nodes.contains(where: isConversationButton), "stale-sidebar-partial")

    var foreground = false
    let scrollGuard = SidebarScrollGuard { foreground }
    var writes = 0
    func writeScroll() -> Bool { scrollGuard.write { writes += 1; return true } }
    let moved = writeScroll()
    foreground = true
    let continued = writeScroll()
    foreground = false
    let restored = writeScroll()
    check(moved && !continued && !restored && writes == 1 && scrollGuard.interrupted, "sidebar-foreground-takeover")
    let restoreGuard = SidebarScrollGuard { foreground }
    foreground = true
    check(!restoreGuard.write { writes += 1; return true } && writes == 1, "sidebar-foreground-restore")

    // 10. observer-unregister: removes all registered pairs and honors budget
    var removedNames: [String] = []
    let remCount = unregisterNotifications(entries: [("app", "n1"), ("win", "n2"), ("win", "n3")], budgetSec: 0.2) { _, name in
        removedNames.append(name)
    }
    var fakeTime = Date()
    let boundedRem = unregisterNotifications(entries: [("app", "n1"), ("win", "n2"), ("win", "n3")], budgetSec: 0.2,
                                             now: { let cur = fakeTime; fakeTime = fakeTime.addingTimeInterval(0.15); return cur }) { _, _ in }
    check(remCount == 3 && removedNames == ["n1", "n2", "n3"] && boundedRem < 3, "observer-unregister")

    // Part 2C: exercise the same guards used immediately before AX actions.
    for blank in ["   ", "\n\n", "\t", " \t\r\n ", "\u{a0}\u{a0}", "\u{200b}"] {
        var input = emptyInput
        input.value = blank
        check(isStrayBlank(blank) && mayClearBlank(LiveTree(nodes: [input]))
              && !mayClearBlank(LiveTree(nodes: [input, image])), "F01-blank-only")
    }
    for draft in ["  .  ", "\u{200b}你好", " 1", "?", "1", "👍", "USER_DRAFT_KEEP_deadcafe"] {
        var tree = cleanOldChat
        tree.nodes[2].value = draft
        check(!isStrayBlank(draft) && !mayClearBlank(tree)
              && evaluateNewChatRetry(presses: 1, tree: tree, initialSelection: oldSel, initialFolder: noFolder,
                                      canNav: true) == .refuse("draft-present"), "F01-F06-preserve-draft")
    }
    let sidebarTarget = FocusTarget(["convId": "c1"])
    var sidebar = [toggle, emptyInput]
    check(collapsedSidebarToggle(sidebar) == 0, "F02-toggle")
    sidebar.append(NodeInfo(role: "AXOutline", label: "Sidebar"))
    sidebar.append(contentsOf: (0..<48).map { NodeInfo(role: "AXButton", label: "Task \($0)", ident: "sidebar.conversation.other\($0)") })
    sidebar[3].label = "Fix build [GD:cf0e0d] (旧)"
    check(collapsedSidebarToggle(sidebar) == nil && sidebarTarget.rows(sidebar).isEmpty, "F02-F09-missing")
    sidebar += replyNodes
    check(scrollValue(current: 0, rowMid: 495, viewMid: 50, contentHeight: 500, viewHeight: 100) == 1
          && sidebarTarget.rows(sidebar) == [52] && !sidebarTarget.ambiguous(sidebar)
          && confirmFocusGate(sidebar, selection: resolveSelection(sidebar), target: sidebarTarget)
          && !confirmFocusGate(sidebar, selection: .none, target: sidebarTarget)
          && sidebarTarget.ambiguous(sidebar, otherTitles: ["Fix build [GD:cf0e0d]"])
          && sidebarTarget.ambiguous(sidebar + [sameTitle.last!]) && sidebarTarget.ambiguous(sidebar + [replyNodes[1]]), "F09-scroll-exact")
    // Tagged target (normal Tensa task / acceptance run) with a same-title sibling convId is NOT ambiguous;
    // duplicate identical convId still IS ambiguous.
    let taggedSidebarTarget = FocusTarget(["convId": "c1", "shortTag": "cf0e0d", "taskRoot": "/t"])
    check(!taggedSidebarTarget.ambiguous(sidebar + [sameTitle.last!])
          && !taggedSidebarTarget.ambiguous(sidebar, otherTitles: ["Fix build [GD:cf0e0d]"])
          && taggedSidebarTarget.ambiguous(sidebar + [replyNodes[1]]), "F09-tagged-same-title-allowed")
    check(isRestoredPrompt(sentPrompt, sent: [sentPrompt])
          && !isRestoredPrompt(sentPrompt + " 先别发", sent: [sentPrompt])
          && !isRestoredPrompt("[GD:old-tag] read", sent: [sentPrompt]), "F03-cancelled-only")
    let chip = folderState(in: [folderChip, NodeInfo(role: "AXButton", label: "ws-a")])
    check(chip.matchingLeftover(["/tmp/ws-a"]) == "/tmp/ws-a" && chip.matchingLeftover([]) == nil
          && chip.matchingLeftover(["/tmp/ws-b"]) == nil
          && folderState(in: [disabledRemove]).matchingLeftover(["/tmp/ws-a"]) == nil, "F05-window-scoped-leftovers")
    let approval = [nodes[5], NodeInfo(role: "AXButton", label: "Deny")]
    let blocked = LiveTree(nodes: [freshChat, emptyInput] + approval)
    check(OperationContext(command: "prepare").preflightRefusal(blocked) == "approval-pending"
          && leaveGuard(blocked.nodes) == "approval-pending" && !mayClearBlank(blocked)
          && gate(ready + approval) == "approval-pending", "F07-dialog-before-and-after-write")
    for uploading in [false, true] {
        let attachments = [emptyInput, image] + (uploading ? [NodeInfo(role: "AXProgressIndicator")] : [])
        for command in ["send", "prepare"] {
            let op = OperationContext(command: command)
            let code = op.preflightRefusal(LiveTree(nodes: attachments))
            let receipt = op.failure(code ?? "", "")
            check(code == "attachment-present" && receipt["attachmentCount"] as? Int == 1
                  && receipt["baselineAttachments"] as? Int == 1 && receipt["readComplete"] as? Bool == true
                  && receipt["stillUploading"] as? Bool == uploading, "F08-before-paste-\(command)")
        }
    }
    let hover = NodeInfo(role: "AXButton", label: "Remove attachment", help: "a.png")
    let add = NodeInfo(role: "AXButton", label: "Add files")
    let historyImage = NodeInfo(role: "AXButton", label: "Preview attachment", help: "old.png", inHistory: true)
    check(attachmentChipIndices(in: [add, historyImage]).isEmpty && !isAttachmentChip(historyImage)
          && OperationContext(command: "prepare").preflightRefusal(LiveTree(nodes: [emptyInput, historyImage])) == nil
          && attachmentChipIndices(in: [image, hover]) == [0]
          && attachmentChipIndices(in: [image, hover, photo]) == [0, 2], "F10-hover-and-history-count")
    check(["AXTooltip", "AXStandardWindow"].filter { !isTooltip($0) } == ["AXStandardWindow"]
          && ["AXToolTip", "AXHelpTag"].allSatisfy(isTooltip) && !isTooltip("AXDialog") && awaitsApproval(approval)
          && isBlockingDialogWindow(subrole: "AXDialog", ident: "", nodes: approval)
          && isBlockingDialogWindow(subrole: "AXSystemDialog", ident: "", nodes: approval)
          && !isBlockingDialogWindow(subrole: "AXDialog", ident: "open-panel", nodes: approval)
          && !isBlockingDialogWindow(subrole: "AXDialog", ident: "", nodes: [emptyInput]), "F11-tooltip")
    for (codes, code) in [(folderMenuRetryCodes, "folder-menu-ambiguous"), (pasteMenuRetryCodes, "paste-context-drifted")] {
        check(mayReopenMenu(attempt: 1, picked: false, code: code, retryCodes: codes)
              && !mayReopenMenu(attempt: 1, picked: true, code: code, retryCodes: codes)
              && !mayReopenMenu(attempt: 3, picked: false, code: code, retryCodes: codes)
              && !mayReopenMenu(attempt: 1, picked: false, code: "paste-unconfirmed", retryCodes: codes), "F12-reopen-only-before-pick")
    }

    // Quota Chinese labels
    check(isQuotaLimitMenuLabel("已达到使用上限") && isQuotaLimitMenuLabel("额度已用完") && isQuotaLimitMenuLabel("配额已满"), "quota-zh-labels")

    // C6-1: tree-incomplete reason classification
    check(treeReason(LiveTree(timedOut: true)) == "timed-out"
          && treeReason(LiveTree(ioError: true)) == "ipc"
          && treeReason(LiveTree(truncated: true)) == "truncated"
          && treeReason(LiveTree()) == "incomplete"
          && preflightExtra("tree-incomplete", LiveTree(timedOut: true))["reason"] as? String == "timed-out"
          && preflightExtra("approval-pending", LiveTree(timedOut: true)).isEmpty,
          "tree-incomplete-reason")

    // Onboarding Block D: request-access prompt gating (never prompts when already trusted)
    var accessPromptCalls = 0
    let alreadyTrusted = evaluateAccessRequest(checkTrusted: { true }, promptTrusted: { accessPromptCalls += 1; return true })
    let deniedAfterPrompt = evaluateAccessRequest(checkTrusted: { false }, promptTrusted: { accessPromptCalls += 1; return false })
    let grantedAfterPrompt = evaluateAccessRequest(checkTrusted: { false }, promptTrusted: { accessPromptCalls += 1; return true })
    check(accessPromptCalls == 2
          && alreadyTrusted["ok"] as? Bool == true && alreadyTrusted["trusted"] as? Bool == true && alreadyTrusted["prompted"] as? Bool == false
          && deniedAfterPrompt["ok"] as? Bool == true && deniedAfterPrompt["trusted"] as? Bool == false && deniedAfterPrompt["prompted"] as? Bool == true
          && grantedAfterPrompt["ok"] as? Bool == true && grantedAfterPrompt["trusted"] as? Bool == true && grantedAfterPrompt["prompted"] as? Bool == true,
          "request-access-prompt-gate")

    let md = nodes.enumerated().map { renderLine($0.offset, $0.element) }.joined(separator: "\n")
    return ["ok": failures.isEmpty, "failures": failures, "waveAChecks": waveAChecks, "focusPressCounts": focusPressCounts, "md": md]
}

// MARK: - Wave A2 Session State & Display Keep-Awake

func sessionBlockCode(_ sample: @autoclosure () -> [String: Any], checkSession: Bool = true) -> String? {
    guard checkSession else { return nil }
    let state = sample()
    guard state["ok"] as? Bool == true else { return "session-state-unknown" }
    if state["locked"] as? Bool == true || state["onConsole"] as? Bool == false { return "screen-locked" }
    if state["displayAsleep"] as? Bool == true { return "display-asleep" }
    return state["ready"] as? Bool == true ? nil : "session-state-unknown"
}

func readSessionState() -> [String: Any] {
    let sampledAtMs = Int64(Date().timeIntervalSince1970 * 1000)
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
        return ["ok": false, "error": "session-dict-unavailable", "sampledAtMs": sampledAtMs]
    }
    let screenLocked = (dict["CGSSessionScreenIsLocked"] as? Bool)
        ?? ((dict["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false)
    let onConsole = (dict[kCGSessionOnConsoleKey as String] as? Bool)
        ?? ((dict[kCGSessionOnConsoleKey as String] as? NSNumber)?.boolValue ?? true)
    var displayCount: UInt32 = 0
    var activeIds = [CGDirectDisplayID](repeating: 0, count: 16)
    let err = CGGetActiveDisplayList(UInt32(activeIds.count), &activeIds, &displayCount)
    return sessionSnapshot(screenLocked: screenLocked, onConsole: onConsole, displayError: err, sampledAtMs: sampledAtMs) {
        var sleepStates: [Bool] = []
        for i in 0..<Int(min(displayCount, UInt32(activeIds.count))) {
            let did = activeIds[i]
            if CGDisplayMirrorsDisplay(did) != kCGNullDirectDisplay { continue }
            sleepStates.append(CGDisplayIsAsleep(did) != 0)
        }
        return sleepStates
    }
}

func sessionSnapshot(screenLocked: Bool, onConsole: Bool, displayError: CGError, sampledAtMs: Int64,
                     sampleDisplays: () -> [Bool]) -> [String: Any] {
    guard displayError == .success else {
        return ["ok": false, "error": "display-list-unavailable", "sampledAtMs": sampledAtMs]
    }
    let sleepStates = sampleDisplays()
    let eval = evaluateSessionState(screenLocked: screenLocked, onConsole: onConsole, displaySleepStates: sleepStates)
    return [
        "ok": true,
        "locked": eval.locked,
        "displayAsleep": eval.displayAsleep,
        "onConsole": eval.onConsole,
        "ready": eval.ready,
        "activeDisplays": sleepStates.count,
        "sampledAtMs": sampledAtMs
    ]
}

// All requests, including EOF, run on the same serial queue.
final class DisplayAssertionEnd {
    private var ended = false
    func once(_ release: () -> Void) {
        guard !ended else { return }
        ended = true
        release()
    }
}

func runKeepDisplayAwake(maxDurationMs: Int) -> Never {
    var assertionID: IOPMAssertionID = 0
    let created = IOPMAssertionCreateWithName(
        kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString,
        IOPMAssertionLevel(kIOPMAssertionLevelOn),
        "Tensa Gemini Desktop active GUI task" as CFString,
        &assertionID
    )
    guard created == kIOReturnSuccess else {
        out(["ok": false, "held": false, "code": "assertion-failed", "status": Int(created)])
        exit(1)
    }
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let sigQueue = DispatchQueue(label: "tensa.keep-awake.signals")
    let end = DisplayAssertionEnd()
    let heldID = assertionID
    let releaseAndExit = {
        end.once {
            _ = IOPMAssertionRelease(heldID)
            exit(0)
        }
    }
    let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
    termSrc.setEventHandler(handler: releaseAndExit)
    termSrc.resume()
    let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
    intSrc.setEventHandler(handler: releaseAndExit)
    intSrc.resume()
    let clampedMs = min(max(maxDurationMs, 1_000), 4 * 60 * 60 * 1_000)
    let capTimer = DispatchSource.makeTimerSource(queue: sigQueue)
    capTimer.schedule(deadline: .now() + .milliseconds(clampedMs))
    capTimer.setEventHandler(handler: releaseAndExit)
    capTimer.resume()
    // Block until parent closes stdin (or dies, causing the kernel to deliver EOF).
    withExtendedLifetime((termSrc, intSrc, capTimer)) {
        _ = FileHandle.standardInput.readDataToEndOfFile()
        sigQueue.sync(execute: releaseAndExit)
    }
    exit(0)
}

// MARK: - Entry

#if TENSA_AX_FIXTURE
try runFaultFixture()
#else

let args = CommandLine.arguments
let command = args.count > 1 ? args[1] : ""
if command == "self-test" || command == "--self-test" {
    let result = selfTest()
    out(result)
    exit((result["ok"] as? Bool) == true ? 0 : 1)
}
if command == "probe" { out(probe()); exit(0) }
if command == "request-access" { out(requestAccess()); exit(0) }
if command == "session-state" { out(readSessionState()); exit(0) }
if command == "keep-display-awake" {
    let maxMs = args.count > 2 ? (Int(args[2]) ?? 7_200_000) : 7_200_000
    runKeepDisplayAwake(maxDurationMs: maxMs)
}
if command == "discover" { out(discover(OperationContext(command: command))); exit(0) }
let input = command == "observe" ? Data((readLine() ?? "").utf8) : FileHandle.standardInput.readDataToEndOfFile()
let a = ((try? JSONSerialization.jsonObject(with: input.isEmpty ? Data("{}".utf8) : input)) as? [String: Any]) ?? [:]
if command == "input-pause" { out(inputPause(maxMs: a["maxMs"] as? Int ?? 0)); exit(0) }
let ctx = OperationContext(command: command, durationMs: a["durationMs"] as? Int ?? 30_000, skipPrep: a["skipPrep"] as? Bool ?? false,
                           glance: a["refuseWhenActive"] as? Bool ?? false)
let preUiFallbackCodes: Set<String> = [
    "ax-not-trusted", "gemini-window-not-found", "tree-incomplete",
    "no-textarea", "conversation-not-visible", "gemini-active-no-focus"
]
do {
    switch command {
    case "usage-limits": out(usageLimits(a, ctx: ctx))
    case "space-status", "isolate-space", "recall-space": out(spaceCommand(command, a, ctx: ctx))
    case "snapshot":
        let window = try DriverWindow(a, ctx: ctx)
        let forWrite = a["forWrite"] as? Bool == true
        if forWrite { try window.requireInteractive() }
        let targetConvId = a["targetConvId"] as? String ?? (a["convId"] as? String ?? "")
        var tree = window.read(targetConvId: targetConvId, allowControlsComplete: !forWrite)
        // The rows seen before a task is sent tell which one is new afterwards.
        if forWrite && tree.complete { ctx.openSidebar(window, tree: &tree, targetConvId: targetConvId) }
        out(snapshotFields(tree))
    case "inspect": out(try inspect(a, ctx: ctx))
    case "prepare-connector": out(try prepareConnector(a, ctx: ctx))
    case "prepare": out(try ctx.prepare(a))
    case "paste-image": out(try ctx.pasteImage(a))
    case "detach-folder": out(try ctx.detachFolder(a))
    case "choose-folder": out(try ctx.chooseFolder(a))
    case "send": out(try ctx.send(a))
    case "stop": out(try ctx.stop(a))
    case "observe": try ConversationObserver(a, ctx: ctx).run(synthetic: args.dropFirst(2).first == "--synthetic")
    default: out(ctx.failure("usage", "unknown command")); exit(2)
    }
} catch DriverError.code(let code, let msg, let extra) {
    var merged = extra
    if code == "window-thumbnail" { merged["submitted"] = false }
    out(ctx.failure(code, msg, fallbackAllowed: !ctx.uiMutated && preUiFallbackCodes.contains(code),
                    extra: merged))
} catch {
    out(ctx.failure("native-error", String(describing: error), fallbackAllowed: false))
}
#endif
