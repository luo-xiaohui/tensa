import ApplicationServices
import Foundation

final class Node {
    let attributes: [String: String]
    let children: [Node]
    let selectedRows: [Node]
    let selected: Bool
    let size: CGSize?
    let windowId: CGWindowID?
    var opened = false
    var pressed = false

    init(_ role: String, _ children: [Node] = [], selectedRows: [Node] = [], selected: Bool = false,
         description: String = "", title: String = "", value: String = "", id: String = "",
         subrole: String = "", size: CGSize? = nil, windowId: CGWindowID? = nil) {
        self.children = children
        self.selectedRows = selectedRows
        self.selected = selected
        self.size = size
        self.windowId = windowId
        attributes = [kAXRoleAttribute: role, kAXDescriptionAttribute: description, kAXTitleAttribute: title,
                      kAXValueAttribute: value, kAXIdentifierAttribute: id, kAXSubroleAttribute: subrole]
    }
}

func heading(_ text: String) -> Node { Node(kAXHeadingRole, description: text) }
func line(_ text: String) -> Node { Node(kAXStaticTextRole, value: text) }
func thinking(_ steps: String...) -> Node {
    Node(kAXButtonRole, steps.map(line), description: "Thinking it through", value: "Expanded")
}
func window(_ nodes: [Node], title: String = "", width: Int = 70, subrole: String = kAXStandardWindowSubrole, windowId: CGWindowID? = nil) -> Node {
    Node(kAXWindowRole, nodes, title: title, subrole: subrole, size: CGSize(width: width, height: 70), windowId: windowId)
}

@main
enum Fixtures {
    static func main() {
        let tree = AXTree<Node>(text: { $0.attributes[$1] ?? "" }, children: {
            $0.opened = true
            return $0.children
        }, size: { $0.size }, selectedRows: { $0.selectedRows }, isSelected: { $0.selected }, press: {
            $0.pressed = true
            return true
        }, windowId: { $0.windowId }, windowIdSupported: true)
        func scan(_ windows: [Node], turn: Int, autoExpand: Bool = false) -> Snapshot {
            var args = ["--tag", "tag", "--turn", String(turn)]
            if autoExpand { args.append("--auto-expand") }
            let options = Options(args)!
            return Scanner(tree: tree, options: options, deadline: .now() + .seconds(2)).scan(windows: windows)
        }

        let hidden = Node(kAXButtonRole, [line("hidden step"), line("Complete")],
                          description: "Current summary", value: "Collapsed", id: "thinking_disclosure")
        let otherDisclosure = Node(kAXButtonRole, [line("filename"), line("folder")],
                                   description: "Attachments", value: "Expanded")
        let collapsed = scan([window([heading("[GD:tag] prompt"), otherDisclosure, hidden])], turn: 1)
        precondition(collapsed.matched && !collapsed.expanded && !collapsed.complete)
        precondition(collapsed.thinkingTitle == "Current summary" && collapsed.steps.isEmpty && !hidden.opened)
        let titled = Node(kAXButtonRole, [line("hidden")], description: "Another summary", title: "Show thinking", value: "Collapsed")
        precondition(scan([window([heading("[GD:tag] prompt"), titled])], turn: 1).thinkingTitle == "Another summary" && !titled.opened)
        let mixed = scan([window([heading("[GD:tag] prompt"), thinking("earlier step"), titled])], turn: 1)
        precondition(mixed.steps == ["earlier step"] && !mixed.expanded && mixed.thinkingTitle == "Another summary")
        let dynamicCollapsed = Node(kAXButtonRole, [], description: "完成代码审查并输出评估结果文档。", value: "Collapsed")
        let liveCollapsed = scan([window([heading("[GD:tag] prompt"), dynamicCollapsed])], turn: 1)
        precondition(liveCollapsed.matched && !liveCollapsed.expanded && liveCollapsed.thinkingTitle == "完成代码审查并输出评估结果文档。")
        let singleNestedStep = Node(kAXButtonRole, [Node(kAXGroupRole, [Node("AXLayoutArea", [line("阅读任务书文件了解权限边界")])])],
                                    description: "阅读任务书文件了解权限边界", value: "Expanded")
        let firstLiveStep = scan([window([heading("[GD:tag] prompt"), singleNestedStep])], turn: 1)
        precondition(firstLiveStep.matched && firstLiveStep.expanded && firstLiveStep.steps == ["阅读任务书文件了解权限边界"])
        // Real live Gemini.app structure: leaf AXButton (Expanded) followed by sibling AXGroup holding nested AXStaticText rows.
        let siblingLogGroup = Node(kAXGroupRole, [
            Node(kAXButtonRole, [], description: "Thinking it through", value: "Expanded"),
            Node(kAXGroupRole, [
                Node(kAXGroupRole, [Node(kAXGroupRole, [line("阅读任务文件以了解具体指令")])]),
                Node(kAXGroupRole, [Node(kAXGroupRole, [line("Running MCP tool")])]),
                line("Complete")
            ])
        ])
        let liveSibling = scan([window([heading("[GD:tag] prompt"), siblingLogGroup])], turn: 1)
        precondition(liveSibling.matched && liveSibling.expanded && liveSibling.complete
            && liveSibling.steps == ["阅读任务文件以了解具体指令", "Running MCP tool"])
        // Multiple siblings after an expanded disclosure button: pendingDisclosure must reset after consuming
        // the immediately following thinking container so subsequent sibling nodes are not misread or clobber expanded.
        let multiSiblingGroup = Node(kAXGroupRole, [
            Node(kAXButtonRole, [], description: "Thinking it through", value: "Expanded"),
            Node(kAXGroupRole, [
                Node(kAXGroupRole, [Node(kAXGroupRole, [line("Reading task brief")])]),
                line("Complete")
            ]),
            Node(kAXGroupRole, [
                Node(kAXGroupRole, [Node(kAXGroupRole, [line("Unrelated sibling body text")])])
            ]),
            line("Trailing sibling caption")
        ])
        let multiSibling = scan([window([heading("[GD:tag] prompt"), multiSiblingGroup])], turn: 1)
        precondition(multiSibling.matched && multiSibling.expanded && multiSibling.complete
            && multiSibling.steps == ["Reading task brief"])
        let multiSiblingExpandedPreserve = Node(kAXGroupRole, [
            Node(kAXButtonRole, [], description: "Thinking it through", value: ""),
            Node(kAXGroupRole, [
                Node(kAXGroupRole, [Node(kAXGroupRole, [line("First step")])])
            ]),
            Node(kAXGroupRole, [])
        ])
        let preserved = scan([window([heading("[GD:tag] prompt"), multiSiblingExpandedPreserve])], turn: 1)
        precondition(preserved.matched && preserved.expanded && preserved.steps == ["First step"])

        let previousBody = Node(kAXTextAreaRole, [heading("[GD:tag:T2] content inside an older answer")])
        let previousResponse = Node(kAXGroupRole, [previousBody, Node(kAXGroupRole)], description: "Older answer")
        let recentResponse = Node(kAXGroupRole, [Node(kAXTextAreaRole)], description: "Answer to main prompt")
        let streamed = Node(kAXButtonRole, [Node(kAXGroupRole, [Node("AXLayoutArea", [line("B"), line("C")])])],
                            description: "Working on the task", value: "Expanded")
        let main = window([
            Node(kAXOutlineRole, [heading("[GD:tag:T2] sidebar")]),
            Node(kAXGroupRole, [heading("[GD:tag:T2] sidebar")], id: "sidebar.container"),
            heading("[GD:tag] older turn"), previousResponse,
            Node(kAXGroupRole, (0..<1820).map { _ in Node(kAXStaticTextRole) }),
            heading("[GD:tag:T2] prompt"), otherDisclosure, hidden, thinking("A"),
            heading("A Markdown heading"), streamed, recentResponse, thinking("response control"),
            heading("[GD:tag:T2:C1] continue"), thinking("D"), Node(kAXTextAreaRole),
            heading("[GD:tag:T2:N1] nudge"), thinking("E", "已完成"),
            heading("[GD:tag:T3] next turn"), thinking("next turn step"),
            Node(kAXGroupRole, [Node(kAXTextAreaRole), Node(kAXButtonRole, description: "Stop response", id: "stop_button")])
        ])
        let result = scan([
            window([heading("[GD:tag:T2] settings"), thinking("settings")], title: "Settings"),
            window([heading("[GD:tag:T2] dialog"), thinking("dialog")], subrole: kAXDialogSubrole),
            window([heading("[GD:tag:T2] tiny"), thinking("tiny")], width: 59),
            main
        ], turn: 2)
        precondition(result.ok && result.matched && result.expanded && result.complete && result.hasStop)
        precondition(result.steps == ["A", "B", "C", "D", "E"] && result.visited < 1800)
        precondition(!previousResponse.children[0].opened && !hidden.opened)

        let firstTurn = scan([window([
            heading("[GD:tag] prompt"), thinking("first"), Node(kAXTextAreaRole),
            heading("[GD:tag:C1] continue"), thinking("continue"), Node(kAXTextAreaRole),
            heading("[GD:tag:T1:N1] nudge"), thinking("nudge"),
            heading("[GD:other:C1] different tag"), thinking("foreign")
        ])], turn: 1)
        precondition(firstTurn.steps == ["first", "continue", "nudge"])
        let continuationOnly = scan([window([heading("[GD:tag:T2:C2] virtualized chat"), thinking("visible")])], turn: 2)
        precondition(continuationOnly.matched && continuationOnly.steps == ["visible"])
        precondition(!scan([window([heading("[GD:tag:T2] prompt"), thinking("other turn")])], turn: 1).matched)
        let capped = scan([window([heading("[GD:tag] beyond cap")] + (0..<6100).map { _ in line("newer text") })], turn: 1)
        precondition(!capped.matched && capped.visited == 6000)

        func scanSelected(_ windows: [Node], args: [String] = ["--selected-conversation"]) -> SelectedConversationSnapshot {
            let options = Options(args)!
            return Scanner(tree: tree, options: options, deadline: .now() + .seconds(2)).scanSelectedConversation(windows: windows)
        }

        func convRow(_ convId: String, _ title: String, selected: Bool = false) -> Node {
            Node(kAXRowRole, [
                Node(kAXCellRole, [
                    Node(kAXButtonRole, selected: selected, description: title, id: "sidebar.conversation.\(convId)")
                ])
            ])
        }

        // Selected conversation via AXOutline kAXSelectedRowsAttribute without expanding all outline children.
        let unselectedRow = Node(kAXRowRole, [Node(kAXButtonRole, description: "任务书执行与交付", id: "sidebar.conversation.c_other")])
        let selectedRow = convRow("c_target_123", "任务书执行与交付")
        let outline = Node(kAXOutlineRole, [unselectedRow, selectedRow], selectedRows: [selectedRow])
        let selectedWin = window([Node(kAXGroupRole, [outline])], title: "Gemini — 任务书执行与交付")
        let selectedRes = scanSelected([selectedWin])
        precondition(selectedRes.ok && selectedRes.found && selectedRes.convId == "c_target_123" && selectedRes.title == "任务书执行与交付")
        precondition(selectedRes.windowTitle == "Gemini — 任务书执行与交付" && !selectedRes.tagMatched)
        precondition(!outline.opened && !unselectedRow.opened)

        // When outline exists with empty selectedRows and no selected conversation button, convId is empty and tag fallback does NOT falsely fire.
        let emptyOutline = Node(kAXOutlineRole, [unselectedRow], selectedRows: [])
        let emptyOutlineWin = window([emptyOutline, heading("[GD:abc123-xyz] prompt")], title: "Gemini — New chat")
        let emptyOutlineRes = scanSelected([emptyOutlineWin], args: ["--selected-conversation", "--tag", "abc123"])
        precondition(emptyOutlineRes.ok && !emptyOutlineRes.found && emptyOutlineRes.convId.isEmpty && !emptyOutlineRes.tagMatched)

        // Empty selectedRows fallback: hit unique explicitly selected sidebar.conversation.<ID> button in outline rows, ignoring distractor rows.
        let distractorRows = [
            Node(kAXRowRole, [Node(kAXCellRole, [line("Recent")])]),
            Node(kAXRowRole, [Node(kAXCellRole, [Node(kAXButtonRole, selected: true, description: "Settings", id: "sidebar.settings")])]),
            convRow("c_other", "其他对话", selected: false),
            convRow("c_fallback_1", "目标对话", selected: true)
        ]
        let fallbackOutlineWin = window([Node(kAXGroupRole, [Node(kAXOutlineRole, distractorRows, selectedRows: [])])], title: "Gemini — 目标对话")
        let fallbackOutlineRes = scanSelected([fallbackOutlineWin])
        precondition(fallbackOutlineRes.ok && fallbackOutlineRes.found && fallbackOutlineRes.convId == "c_fallback_1")
        precondition(fallbackOutlineRes.title == "目标对话" && fallbackOutlineRes.windowTitle == "Gemini — 目标对话" && !fallbackOutlineRes.tagMatched)

        // Malformed/incomplete identifier (empty convId after prefix) must NOT confirm or fall back to title/tag.
        let malformedRow = Node(kAXRowRole, [
            Node(kAXCellRole, [Node(kAXButtonRole, selected: true, description: "Broken", id: "sidebar.conversation.")])
        ])
        let malformedWin = window([Node(kAXOutlineRole, [malformedRow], selectedRows: []), heading("[GD:abc123-xyz] prompt")], title: "Gemini — Broken")
        let malformedRes = scanSelected([malformedWin], args: ["--selected-conversation", "--tag", "abc123"])
        precondition(malformedRes.ok && !malformedRes.found && malformedRes.convId.isEmpty && !malformedRes.tagMatched)

        // Selected conversation button outside AXOutline (non-sidebar) must NOT be accepted.
        let outsideSelectedBtn = Node(kAXButtonRole, selected: true, description: "Outside", id: "sidebar.conversation.c_outside")
        let nonSidebarWin = window([
            Node(kAXGroupRole, [outsideSelectedBtn]),
            Node(kAXOutlineRole, [convRow("c_idle", "Idle")], selectedRows: []),
            heading("[GD:abc123-xyz] prompt")
        ], title: "Gemini — Outside")
        let nonSidebarRes = scanSelected([nonSidebarWin], args: ["--selected-conversation", "--tag", "abc123"])
        precondition(nonSidebarRes.ok && !nonSidebarRes.found && nonSidebarRes.convId.isEmpty && !nonSidebarRes.tagMatched)

        // Multiple explicitly selected conversation buttons in outline must be rejected (no title/tag fallback).
        let multiSelectedOutline = Node(kAXOutlineRole, [
            convRow("c_dup_1", "First", selected: true),
            convRow("c_dup_2", "Second", selected: true)
        ], selectedRows: [])
        let multiSelectedWin = window([multiSelectedOutline, heading("[GD:abc123-xyz] prompt")], title: "Gemini — First")
        let multiSelectedRes = scanSelected([multiSelectedWin], args: ["--selected-conversation", "--tag", "abc123"])
        precondition(multiSelectedRes.ok && !multiSelectedRes.found && multiSelectedRes.convId.isEmpty && !multiSelectedRes.tagMatched)

        // Budget exhaustion while scanning outline rows must NOT confirm an earlier candidate.
        let budgetRows = [convRow("c_budget_1", "First hit", selected: true)]
            + (0..<6100).map { i in convRow("c_pad_\(i)", "Pad \(i)") }
        let budgetWin = window([Node(kAXOutlineRole, budgetRows, selectedRows: []), heading("[GD:abc123-xyz] prompt")], title: "Gemini — First hit")
        let budgetRes = scanSelected([budgetWin], args: ["--selected-conversation", "--tag", "abc123"])
        precondition(budgetRes.ok && !budgetRes.found && budgetRes.convId.isEmpty && !budgetRes.tagMatched)

        // Window isolation: target --window-id and main-window filtering must isolate outline fallback per window.
        let dialogWin = window([Node(kAXOutlineRole, [convRow("c_dialog", "Dialog", selected: true)], selectedRows: [])],
                               title: "Gemini — Dialog", subrole: kAXDialogSubrole, windowId: 100)
        let win101 = window([Node(kAXGroupRole, [Node(kAXOutlineRole, [convRow("c_win_101", "Win 101", selected: true)], selectedRows: [])])],
                            title: "Gemini — Win 101", windowId: 101)
        let win102 = window([Node(kAXGroupRole, [Node(kAXOutlineRole, [convRow("c_win_102", "Win 102", selected: true)], selectedRows: [])])],
                            title: "Gemini — Win 102", windowId: 102)
        let win102Empty = window([
            Node(kAXGroupRole, [Node(kAXOutlineRole, [convRow("c_win_102_idle", "Idle")], selectedRows: [])]),
            heading("[GD:abc123-xyz] prompt")
        ], title: "Gemini — Win 102", windowId: 102)
        let win102Hit = scanSelected([dialogWin, win101, win102], args: ["--selected-conversation", "--window-id", "102"])
        precondition(win102Hit.ok && win102Hit.found && win102Hit.convId == "c_win_102" && win102Hit.title == "Win 102")
        precondition(win102Hit.windowId == 102 && !win102Hit.windowNotFound && !win102Hit.tagMatched)
        let win102Miss = scanSelected([dialogWin, win101, win102Empty], args: ["--selected-conversation", "--window-id", "102", "--tag", "abc123"])
        precondition(win102Miss.ok && !win102Miss.found && win102Miss.convId.isEmpty && !win102Miss.tagMatched)
        precondition(win102Miss.windowId == 102 && !win102Miss.windowNotFound)
        let ignoreDialogRes = scanSelected([dialogWin, win102])
        precondition(ignoreDialogRes.ok && ignoreDialogRes.found && ignoreDialogRes.convId == "c_win_102")

        // Reject ambiguity across outlines, not just within the first row group.
        let validRow = convRow("c_valid", "Valid", selected: true)
        let validOutline = Node(kAXOutlineRole, [validRow])
        let otherOutline = Node(kAXOutlineRole, [convRow("c_else", "Else", selected: true)])
        precondition(!scanSelected([window([validOutline, otherOutline])]).found)
        for invalid in ["", "bad id", "a\u{01}b", String(repeating: "a", count: 257)] {
            let malformed = convRow(invalid, "Invalid", selected: true)
            precondition(!scanSelected([window([Node(kAXOutlineRole, [validRow, malformed])])]).found)
        }
        let wrongRole = Node(kAXStaticTextRole, selected: true, id: "sidebar.conversation.c_fake")
        let wrongRows = [Node(kAXRowRole, [outsideSelectedBtn]), Node(kAXRowRole, [Node(kAXCellRole, [
            wrongRole, Node(kAXGroupRole, [outsideSelectedBtn])
        ])])]
        precondition(!scanSelected([window([Node(kAXOutlineRole, wrongRows)])]).found)
        let badSelectedRows = Node(kAXOutlineRole, [validRow], selectedRows: [Node(kAXRowRole)])
        precondition(!scanSelected([window([badSelectedRows])]).found && !badSelectedRows.opened)
        let expired = Scanner(tree: tree, options: Options(["--selected-conversation"])!, deadline: .now())
            .scanSelectedConversation(windows: [fallbackOutlineWin])
        precondition(expired.timedOut && !expired.found)

        // A recycled button or a late selection change invalidates the snapshot.
        var drifting = tree
        var probes = 0
        drifting.isSelected = { node in
            if node.selected { probes += 1 }
            return node.selected && probes == 1
        }
        let drift = Scanner(tree: drifting, options: Options(["--selected-conversation"])!, deadline: .now() + .seconds(2))
            .scanSelectedConversation(windows: [window([validOutline])])
        precondition(probes == 2 && !drift.found)

        // When sidebar is collapsed (no AXOutline), fallback matches [GD:<prefix>- / [GD:<prefix>: / [GD:<prefix>] headings.
        for label in ["[GD:abc123-deadbe] first turn", "[GD:abc123:T2] resume turn", "[GD:abc123] plain tag"] {
            let collapsedSidebarWin = window([Node(kAXGroupRole, [heading(label)])], title: "Gemini — 任务书执行与交付")
            let fallbackRes = scanSelected([collapsedSidebarWin], args: ["--selected-conversation", "--tag", "abc123"])
            precondition(fallbackRes.ok && fallbackRes.convId.isEmpty && fallbackRes.tagMatched)
            precondition(fallbackRes.windowTitle == "Gemini — 任务书执行与交付")
        }
        let wrongTagWin = window([Node(kAXGroupRole, [heading("[GD:abc1234] other session")])], title: "Gemini — Other")
        let wrongTagRes = scanSelected([wrongTagWin], args: ["--selected-conversation", "--tag", "abc123"])
        precondition(wrongTagRes.ok && wrongTagRes.convId.isEmpty && !wrongTagRes.tagMatched)

        // --auto-expand presses a collapsed thinking disclosure ONLY while actively streaming (hasStop == true).
        let collapsedWhileRunning = Node(kAXButtonRole, [], description: "Thinking it through", value: "Collapsed")
        let stopBtn = Node(kAXButtonRole, description: "Stop response", id: "stop_button")
        let autoExpRes = scan([window([stopBtn, heading("[GD:tag] prompt"), collapsedWhileRunning])], turn: 1, autoExpand: true)
        precondition(autoExpRes.matched && autoExpRes.hasStop && !autoExpRes.expanded && autoExpRes.autoExpanded && collapsedWhileRunning.pressed)

        // Completed run (no stop_button) must NEVER be auto-expanded.
        let collapsedDone = Node(kAXButtonRole, [], description: "Thinking it through", value: "Collapsed")
        let doneRes = scan([window([heading("[GD:tag] prompt"), collapsedDone])], turn: 1, autoExpand: true)
        precondition(doneRes.matched && !doneRes.hasStop && !doneRes.autoExpanded && !collapsedDone.pressed)

        // Already expanded disclosure must NOT be pressed again.
        let alreadyExpanded = Node(kAXButtonRole, [line("step 1")], description: "Thinking it through", value: "Expanded")
        let expandedRes = scan([window([stopBtn, heading("[GD:tag] prompt"), alreadyExpanded])], turn: 1, autoExpand: true)
        precondition(expandedRes.matched && expandedRes.expanded && !expandedRes.autoExpanded && !alreadyExpanded.pressed)

        print("Gemini AX fixture checks passed")
    }
}
