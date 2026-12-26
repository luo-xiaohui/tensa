// Compiled only by the fault-injection tests. No AX calls or real windows.
import Foundation

func runFaultFixture() throws {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    let state = try JSONSerialization.jsonObject(with: data) as! [String: Any]
    let p = state["payload"] as! [String: Any]
    let selected = state["selected"] as! String
    let draft = state["draft"] as! String
    let rows = state["rows"] as! [[String: String]]
    let current = rows.first { $0["id"] == selected }
    var nodes = [NodeInfo(role: "AXWindow", label: "Gemini — " + (current?["title"] ?? "New chat"))]
    if state["collapsed"] as? Bool == true {
        nodes.append(NodeInfo(role: "AXButton", ident: "sidebar_toggle"))
    } else {
        for row in rows {
            nodes.append(NodeInfo(role: "AXButton", label: row["title"]!, ident: conversationPrefix + row["id"]!,
                                  selected: row["id"] == selected))
        }
    }
    nodes.append(NodeInfo(role: "AXTextArea", label: "Ask Gemini", value: draft))
    if let tag = p["shortTag"] as? String, !tag.isEmpty,
       let root = p["taskRoot"] as? String, !root.isEmpty,
       selected == (p["convId"] as? String ?? "") {
        nodes.append(NodeInfo(role: "AXHeading", label: "[GD:\(tag)] 请读取 \(root)/turn-1-abcdef/TASK.md", inHistory: true))
    }
    if state["approval"] as? Bool == true {
        nodes += [NodeInfo(role: "AXButton", label: "Allow once"), NodeInfo(role: "AXButton", label: "Deny")]
    }
    if let folder = state["folder"] as? String, !folder.isEmpty {
        nodes += [NodeInfo(role: "AXButton", label: "Remove", help: "Remove this selection", enabled: state["disabled"] as? Bool != true),
                  NodeInfo(role: "AXButton", label: folderBaseName(folder))]
    }
    let files = state["files"] as! [String]
    for name in files { nodes.append(NodeInfo(role: "AXButton", label: "Preview attachment", help: name)) }
    if state["hover"] as? Bool == true {
        nodes.append(NodeInfo(role: "AXButton", label: files.isEmpty ? "Add files" : "Remove attachment", help: files.first ?? ""))
    }
    if state["uploading"] as? Bool == true { nodes.append(NodeInfo(role: "AXProgressIndicator")) }
    let tree = LiveTree(nodes: nodes, selection: resolveSelection(nodes))
    let target = FocusTarget(p)
    let op = OperationContext(command: "prepare")
    var result = snapshotFields(tree)
    result["refusal"] = op.preflightRefusal(tree) ?? ""
    result["clear"] = mayClearBlank(tree) && isStrayBlank(draft)
    result["toggle"] = collapsedSidebarToggle(nodes) != nil
    result["ambiguous"] = target.ambiguous(nodes, otherTitles: Set(state["otherTitles"] as? [String] ?? []))
    result["matches"] = target.rows(nodes).map { nodes[$0].ident }
    result["confirmed"] = confirmFocusGate(nodes, selection: tree.selection, target: target)
    result["ownFolder"] = tree.folder.matchingLeftover(p["leftoverFolders"] as? [String] ?? []) != nil
    result["folderRefusal"] = tree.folder.refusal(expecting: p["expectFolder"] as? String ?? "") ?? ""
    result["composerGuardCode"] = composerGuard(nodes, expectAttachments: state["baseline"] as? Int ?? 0, expectFolder: "") ?? ""
    let dialogApproval = (state["extraDialogs"] as? [[String: Any]] ?? []).contains { dlg in
        let subrole = dlg["subrole"] as? String ?? ""
        let ident = dlg["ident"] as? String ?? ""
        let dlgNodes: [NodeInfo] = (dlg["approvalPending"] as? Bool == true)
            ? [NodeInfo(role: "AXButton", label: "Allow once"), NodeInfo(role: "AXButton", label: "Deny")]
            : [NodeInfo(role: "AXStaticText", label: "Info")]
        return isBlockingDialogWindow(subrole: subrole, ident: ident, nodes: dlgNodes)
    }
    result["dialogApproval"] = dialogApproval
    result["restore"] = isRestoredPrompt(draft, sent: p["sentTexts"] as? [String] ?? [])
    let folderMenu = state["menu"] as? String == "folder"
    result["reopen"] = mayReopenMenu(attempt: 1, picked: state["picked"] as? Bool == true, code: "menu-unexpected",
                                     retryCodes: folderMenu ? folderMenuRetryCodes : pasteMenuRetryCodes)
    out(result)
}
