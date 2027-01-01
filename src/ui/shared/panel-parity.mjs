// Each entry is either available on a capable host or refers to one of these reasons.
export const reasons = {
  admin: '全局配置和权限只能在工作台的设置页修改',
  system: '系统诊断、窗口管理、升级和服务操作只在工作台运行状态页提供',
  storage: '跨宿主文件清理和详细路径只在工作台磁盘空间页提供',
  host: '宿主由已认证连接决定，跨宿主选择请用工作台',
  native: '宿主原生界面专用，侧栏使用会话列表和宿主菜单',
  local: '侧栏在本机保存已处理状态，工作台提供跨端同步',
  template: '全局模板管理请在工作台主页操作',
  browser: '浏览器登录和连接管理由宿主接管',
  folder: '系统文件选择和授权请在工作台操作，侧栏可选最近目录或手填',
  archive: '侧栏保持简洁列表，批量归档和查看已归档会话在工作台筛选区操作'
};

export const methods = {
  'clipboard.copy':'yes', 'nativeSubagents.report':'native', 'panel.preferences':'yes',
  'templates.list':'yes', 'templates.resolve':'yes', 'templates.save':'template', 'templates.remove':'template',
  'workspaces.gitStatus':'yes', 'workspaces.recent':'yes', 'workspaces.pickDirectory':'folder',
  'attention.activateTarget':'yes', 'notifications.test':'system',
  'sessions.list':'yes', 'sessions.detail':'yes', 'sessions.handoffSummary':'yes', 'sessions.archive':'yes',
  'sessions.delete':'archive', 'sessions.pin':'archive', 'sessions.rename':'archive',
  'sessions.clearFinished':'yes', 'sessions.previewArchive':'yes', 'sessions.dismissAttention':'local',
  'codex.history.inspect':'system', 'codex.history.organize':'system',
  'runs.start':'yes', 'runs.fork':'yes', 'runs.enqueue':'yes', 'runs.steer':'yes', 'runs.queue.get':'yes',
  'runs.queue.cancel':'yes', 'runs.queue.update':'yes', 'runs.queue.retry':'yes', 'runs.events':'yes',
  'runs.prompt':'yes', 'runs.verify':'yes', 'runs.handoff':'yes', 'runs.abort':'yes',
  'worktree.inspect':'yes', 'worktree.apply':'yes', 'worktree.cleanup':'yes',
  'settings.get':'yes', 'settings.save':'admin', 'probes.get':'system', 'status.get':'yes',
  'usage.insights':'yes', 'usage.prices':'admin',
  'storage.inventory':'storage', 'storage.cleanupWorktrees':'storage', 'storage.cleanupBackups':'storage',
  'backend.clearCooldown':'system', 'backend.scheduleQuotaReminder':'yes', 'backend.cancelQuotaReminder':'yes',
  'backend.refreshQuota':'yes', 'quota.awaitSwitch':'yes', 'quota.cancelAwaitSwitch':'yes',
  'gemini.access.request':'system', 'gemini.access.reveal':'system',
  'gemini.space.status':'system', 'gemini.space.isolate':'system', 'gemini.space.recall':'system',
  'gemini.prepareConnector':'system', 'gemini.connectorSetupStatus':'system', 'gemini.cancelConnectorSetup':'system',
  'gemini.authorizeFolder':'folder', 'gemini.folderAuthorization':'folder',
  'onboarding.status':'system', 'onboarding.dismiss':'system', 'onboarding.trial':'system',
  'claude.wake.status':'yes', 'claude.wake.set':'admin', 'codex.remind.status':'yes', 'codex.remind.set':'admin', 'slots.releaseIsolated':'system',
  'daemon.restartIfIdle':'system', 'update.status':'system', 'update.check':'system'
};

// Event bindings in source order. Bare entries are supported. A /suffix records the exception.
export const controls = {
  'native/components/blocker-question-card': `
    onChange Submit.blocker-card Change.change Change.change KeyDown.if Click.blocker-fill`,
  'native/components/claude-wake': `
    CheckedChange.claude-wake/admin CheckedChange.codex-remind/admin`,
  'native/components/context-handoff': `
    onOpenNewRunDraft Click.handoff.open Click.handoff.dismiss`,
  'native/components/folder-authorize': `
    Click.authorize/folder Click.pick/folder`,
  'native/components/gemini-space': `
    Click.gemini-space-/system`,
  'native/components/handoff-dialog': `
    Click.if KeyDown.if Click.close Change.edit Click.dialog Click.close Click.submit`,
  'native/components/isolated-slots': `
    onJump/system Click.isolated-release-all/system Click.isolated-release-all-confirm-btn/system
    Click.isolated-release-all-cancel-btn/system Click.e/system Click.isolated-release-one/system
    Click.e/system`,
  'native/components/quota-strip': `
    onOpen Click.onOpen/system`,
  'native/components/overview-and-aux': `
    Click.sidebar-trigger/native PointerEnter.schedulePrefetchDetail/native
    PointerLeave.cancelPrefetch/native PointerDown.prefetchDetailNow/native Click.if/native
    Click.handleApproval/native Click.ov-release-slot/native
    Click.inline/native Click.overview-toggle-swept/native Click.overview-clear/native
    Click.setApprovalError/native Click.setAbortError/native Jump.actions.openInAuxPane/native
    Open.actions/native Click.overview-load-more-history/native Click.aux-tab/native
    AuxClick.if/native KeyDown.aux-tab/native Click.e.preventDefault/native
    PointerDown.startDrag/native KeyDown.if/native Close.actions.closeAuxPane/native
    ToggleFullscreen.actions.openFullPage/native OpenNewRunDraft.actions.openFullPage/native
    SelectionChange.inline/native`,
  'native/components/quota-reminder': `
    onMessage Click.e`,
  'native/components/settings-view': `
    Click.codex-history-/system Change.codex-history-mode/admin onToggleCollapse
    Click.onToggleCollapse onBack onCancelLeave onNavigateSession onOpenWorkbench
    Click.copyWithKey/system Click.verify-host-bridge/system Click.cancel-connector/system
    Click.prepare-connector/system Click.manage-local-tools/system Click.update-local-tools/system
    Toggle.setManualOpenOverride/system Click.handlers.handlePick/folder Change.setInput/folder
    KeyDown.if/folder Click.handlers.handleManualAdd/folder Click.handlers.remove/folder onKeyDown
    onBack CheckUpdate.inline/system CopyUpgrade.handleCopyUpgrade/system
    DismissUpdate.handleDismissUpdate/system Click.requestBack Click.settings-page-
    Click.panel-open-settings Click.open-onboarding/system Click.page-reprobe/system Click.settingsPage.open Click.health-
    KeyDown.health- Message.setMsg Click.health-clear-cooldown-/system
    Click.health-gemini-space/system Click.health-refresh-quota- Toggle.setChecksOpenOverride/system
    Click.gemini-access-request/system Click.gemini-access-reveal/system
    Click.local-tools-action/system Click.daemon-restart-btn/system Click.copyToClipboard/system
    Click.daemon-details-toggle Jump.navigateToSession/system Click.copy-diagnostics-summary
    CheckedChange.toggle-auto-check-daily/system NavigateSession.navigateToSession
    Change.ui-language/admin Change.default-backend-select/admin Click.default-backend-quick-switch/admin Change.const/admin
    Change.patchDraft/admin CheckedChange.patchDraft/admin
    CheckedChange.toggle-desktop-notifications/admin Change.select-desktop-notifications/admin
    Click.test-notification/system Change.select-quota-display-mode/admin
    CheckedChange.toggle-host-native/admin Change.global-max-concurrent/admin Blur.const/admin
    Change.const/admin Change.hard-timeout-/admin Change.idle-timeout-/admin
    CheckedChange.inherit-proxy-/admin CheckedChange.isolate-env-/admin
    ToggleCollapse.setCollapsedOverrides CheckedChange.patchDraft/admin
    Change.const/admin Change.patchDraft/admin Change.patchDraft/admin Change.const/admin
    Change.patchDraft/admin Change.patchDraft/admin CheckedChange.patchDraft/admin
    CheckedChange.patchDraft/admin Change.agy-max-concurrent/admin Blur.const/admin
    Change.gemini-mode-/admin Change.gemini-folder-access/admin
    CheckedChange.gemini-folder-access-readonly/admin Change.gemini-max-concurrent/admin
    Blur.const/admin CheckedChange.gemini-process-patrol/admin Change.gemini-process-patrol-sec/admin
    Blur.const/admin CheckedChange.patchDraft/admin CheckedChange.gemini-auto-images/admin
    CheckedChange.gemini-structured-delivery/admin Change.gemini-host-mode/admin
    Change.gemini-host-connector/admin Focus.setEditingConnector/admin Blur.setEditingConnector/admin
    Change.const/admin Click.switch-default-bridge/admin Click.gemini-image-folders-toggle/folder
    CheckedChange.gemini-vision-autoconnect/admin Change.gemini-guard-launcher/admin Blur.const/admin
    Change.gemini-guard-tun/admin Blur.const/admin Change.gemini-guard-tz/admin Blur.const/admin
    Change.claude-cache-ttl/admin
    Change.claude-compact-window/admin Blur.const/admin CheckedChange.patchDraft/admin
    Change.codex-service-tier/admin Change.setCustomTier/admin Click.settings-continue-edit/admin
    Click.settings-discard-back/admin Click.resetDraft/admin Click.settings-save/admin`,
  'native/components/storage-cleanup-panel': `
    onClick/storage onClick/storage Change.storage-force/storage Change.setPending/storage`,
  'native/components/usage-insights-panel': `
    onChange Click.onChange Focus.if Blur.setActive MouseLeave.if KeyDown.if MouseEnter.setActive Click.usage-sort- onRefresh/admin onAuto/admin
    Change.onAuto/admin Click.usage-prices-refresh/admin onNavigateSession Change.setBackend
    Change.setDays Click.usage-refresh Click.usage-kpi- Click.usage-tab- Refresh.updatePrices/admin
    Auto.updatePrices/admin Click.usage-session-`,
  'native/components/verification-result': `
    onToggle Click.retry Click.onToggle Click.loadOutput`,
  'native/components/workspace-composer': `
    Click.ctx-handoff-btn onAnswerChange onClick onClick Change.queue-input KeyDown.queue-input steer
    retry save edit-cancel edit withdraw cancel Click.stickRef.current Click.ws-open-native/native
    Change.onAnswerChange Click.dismissNotice Click.conflict-jump Click.quota-clear.clear/system
    Click.quota-model.model Click.quota-switch.switch Click.quota-cancel-switch.cancelSwitch
    Click.selectSession Message.if Click.quota-handoff Click.quota-resume
    Click.quota-clear.clear/system Click.updateQuotes Click.forkConfirm.handleFork
    Click.forkConfirm.cancel Click.route-preview Click.route.reset Change.resizeDraft KeyDown.if
    OpenChange.if Click.perm-opt- OpenChange.setCtxOpen OpenChange.setSpeedOpen
    Click.wake-parent-toggle/native Click.composer-stop Click.composer-send`,
  'native/components/workspace-handoff': `
    Change.update Change.const`,
  'native/components/workspace-header': `
    onKey onClose onToggleFullscreen/native onSelectionChange Click.ws-more Click.ws-more-worktree
    Click.ws-more-diagnostics Click.ws-more-fork Click.ws-more-archive onClick Click.ws-more-
    Click.ws-more-switch-/native Click.onClose/native Click.ws-diagnostics-toggle Click.handleFork
    Click.if Click.ws-dock/native Click.ws-fork-lineage Click.copyText Click.ws-diag-copy
    Click.setDiagOpen`,
  'native/components/workspace-sidebar': `
    onKey onCommit/archive onCancel/archive Click.rename-input/archive MouseDown.e.stopPropagation/archive
    Change.rename-input/archive Blur.finish/archive KeyDown.if/archive onClose/archive onPin/archive
    onRename/archive onFork/archive onCopyCwd/archive onArchive/archive onDelete/archive
    onPointer/archive onPointer/archive KeyDown.row-menu/archive Click.row-menu-/archive
    Open.onOpenHealth/system onBack Click.ws-back Click.ws-history-toggle Click.select Focus.setTabStop
    KeyDown.hist-filters onSearchOpen onOpenHealth/system onDismissAttention/local Click.page.more
    Click.embedded-history-toggle Click.embedded-sweep Click.ws-dismiss-attention
    Commit.shellManage.onRenameSession/archive Cancel.shellManage.setRenaming/archive
    ContextMenu.canRowMenu/archive PointerEnter.schedulePrefetch PointerLeave.cancelHoverPrefetch
    PointerDown.prefetchNow Click.if Click.row-more/archive Click.setHostFilter/host
    Click.ws-clear/archive Click.const/archive Home.shell.onHome ReturnHost.shell.onBack/native
    Click.archived-back/archive Click.new-run-btn Click.shellManage.setArchivedView/archive Click.undo-archive/archive
    Click.shell.onSettings KeyDown.onSearchKeyDown PointerDown.setKbdNav Blur.setKbdNav Focus.if
    Change.setSearch Click.side-filter Scroll.canRowMenu/archive Click.page-dock/native
    Close.shellManage.setRowMenu/archive Pin.shellManage.onPinSession/archive
    Rename.shellManage.setRenaming/archive Fork.shellManage.onForkSession/archive
    CopyCwd.shellManage.onCopyCwd/archive Archive.shellManage.onArchiveSession/archive
    Delete.shellManage.onDeleteSession/archive`,
  'native/components/workspace-turn': `
    Click.user-steer Click.ctx.recover Click.errObj.retry Click.errObj.direct
    Click.action-error-close onCopy onCopy Click.pre-copy
    Click.pre-copy Click.pre-copy Click.e.preventDefault Click.ctx.setTraceFilter
    Click.ctx.setTraceFilter Click.ctx.setTraceFilter Click.trace-expand-earlier
    Click.trace-collapse-earlier Click.ctx.toggleExpandedThinking Click.ctx.toggleExpandedTool
    Click.trace-expand-more Click.ctx.copyText Click.ctx.loadPrompt Click.ctx.togglePrompt
    Copy.ctx.copyCode Copy.ctx.copyCode Copy.ctx.copyCode Copy.ctx.copyCode Toggle.ctx.toggleVerify`,
  'native/components/workspace': `
    onStickChange markIntent onScroll onEmbeddedScopeChange onClose onToggleFullscreen/native
    onOpenNewRunDraft onSelectionChange onSearchOpen onOpenHealth/system Scroll.onStreamScroll
    StickChange.setStickToBottom onSearchShortcut onOpenNewRunDraft Click.ws-worktree-btn onClose
    onToggleFullscreen/native onSelectionChange Back.panelHead Home.goHome New.adapter
    UndoArchive.handleUndoArchive/archive PinSession.handlePinSession/archive RenameSession.handleRenameSession/archive
    ArchiveSession.handleRowArchiveSession/archive DeleteSession.handleDeleteSession/archive
    ForkSession.handleRowForkSession/archive CopyCwd.handleRowCopyCwd/archive
    MouseDown.e.preventDefault Click.e.preventDefault Click.ws-history-scrim onSearchOpen onOpenHealth/system
    DismissAttention.canDismissAttention/local Sweep.handleEmbeddedSweep/local
    ToggleHistory.setShowAllHistory OpenSession.selectSession Scroll.onStreamScroll
    Click.embedded-empty-show-all Click.ws-trial-run Click.ws-copy-example/native
    Click.ws-detail-retry Click.activate-gemini AnswerChange.invalidateAnswer Back.setWtView
    Copy.copyText Cleaned.setWtView QuoteLine.composerDisabledReason`,
  'native/components/worktree-inspector': `
    onBack onCleaned onQuoteLine onCopy MouseDown.e.preventDefault Click.quoteRow
    Click.setGroupCollapsed Click.wt-expand-file Click.loadMore Click.wt-copy Click.wt-manual
    Click.wt- KeyDown.wt-view Click.wt-back Click.load Click.wt-file-chip Click.wt-toggle-all
    Click.setConfirm Click.runAction Click.setConfirm Click.wt-cleanup Change.setAllowDirty
    Change.setCommitMsg Click.wt-apply Click.wt-merge Click.wt-cleanup`,
  'native/bindings': `
    CheckedChange.inline CollapseComplete.inline onCheckedChange onCheckedChange Click.if
    onOpenChange onPointerDown onPointerDown onKeyDown onPointerDown onPointerDown onOpenChange
    Click.trigger.props`,
  'native/shared': `
    Copy.copyCallback Click.onCopy onCopy onCopy onCopy onCopy onCopy onCopy onCopy`,
  'shared/home-composer': `
    onOpenSession onOpenHealth/system Submitted.if Click.template-item- Click.template-delete-/template
    Click.template-delete-confirm-/template Click.e/template Dismiss.if/system TrialStarted.if/system
    VisibilityChange.setOnboardingVisible/system Submit.e.preventDefault
    Change.form.editPrompt KeyDown.if Close.setConfirmDeleteId KeyDown.if Click.form.retryTemplates
    Click.template-clear Click.template-save-open/template Click.form.chooseHost/host
    Click.form.chooseCwd Click.close/folder Change.form.chooseCwd KeyDown.if
    Click.form.choosePermission Click.home-worktree Click.form.toggleWebSearch
    Click.form.toggleLinkConversation/host Click.form.handleClearBackendCooldown/system
    Click.ws-trial-run Click.onOpenSession Open.onOpenHealth/system Click.if/template KeyDown.save-template-modal/template
    Submit.save-template-modal/template Click.setSaveModalOpen/template Change.setSaveName/template
    Change.setSaveWhen/template Change.setSaveInstructions/template Click.setSaveModalOpen/template`,
  'shared/hover-tip': `
    PointerEnter.show PointerLeave.hide PointerDown.hide Blur.hide Focus.if
    PointerEnter.clearTimeout PointerLeave.leave PointerDown.leave Blur.leave`,
  'shared/new-run-dialog': `
    onClose onSubmitted onRefreshError Click.worktree-base- Click.verify-toggle Change.verify-input
    onClose Click.new-run-shade KeyDown.new-run-dialog Submit.new-run-dialog Click.onClose
    Change.chooseBackend Change.chooseHost/host Click.dialog-clear-cooldown-/system
    Change.toggleLinkConversation/host Change.toggleWake/host Click.changeAssociation/host
    Change.chooseModel Change.editCustomModel Change.chooseEffort Change.chooseCwd
    Click.handlePickDirectory/folder Click.chooseCwd Change.choosePermission Change.toggleWorktree
    Change.toggleWebSearch Change.editPrompt Click.form.retryTemplates Click.form.clearTemplate
    Click.onClose`,
  'shared/onboarding': `
    onDismiss/system onTrialStarted/system onVisibilityChange/system
    Click.onboard-copy-login/system Click.onboard-gemini-reveal/system
    Click.onboard-gemini-request/system Click.onboard-wake/system Click.onboard-trial/system
    Click.onboard-recheck/system Click.onboard-copy-codex/system
    Click.onboard-copy-claude/system Click.onboard-copy-claude/system
    Click.onboard-gemini-reveal/system Click.onboard-gemini-request/system
    Click.onboard-dismiss/system`,
  'shared/release-info': `
    Click.release-check-update/system Click.release-open/system Click.update-copy-cmd/system
    Click.update-dismiss/system PointerDown.handleDialogPointerDown/system
    PointerUp.handleDialogPointerUp/system Close.handleDialogClose/system Click.release-close/system
    Click.release-done/system`,
  'shared/settings-index': `
    onHome onReturnHost/native Click.page-home Click.page-back/native onHome onBack
    onReturnHost/native onHome onReturnHost/native Click.settings-back Click.settingsPage.open`,
  'shared/unified-model-picker': `
    onClose onKeyDown Click.setOpen onClick onClick Click.choose Click.form.chooseModel
    Click.form.chooseModel Click.form.chooseModel Change.form.editCustomModel KeyDown.if`,
  'web/main': `
    Display.setDisplay ListAccess.setCanList onReady onBatch onAuthError/browser onStateChange
    Click.toggleCreate Click.expand Click.openWorkbenchPage Click.showHelp Click.changeTab Click.returnToSessions
    Click.embedded-scope-session Click.embedded-scope-all Click.toggleCreate Click.panel-search
    Click.returnToSessions Click.changeTab Click.setAuthCopyFailed/browser Click.showHelp Copy.call
    Click.setError Click.setError Click.openForm OpenHealth.openHealth/system Submitted.setCreating
    RefreshError.setError Settings.changeTab OpenNewRunDraft.canStart SelectionChange.if
    EmbeddedScopeChange.embedded SearchOpen.openSearch OpenHealth.openHealth/system Back.returnToSessions
    Home.homeAfterSettings.current Back.leaveSettings OpenWorkbench.openWorkbenchPage
    CancelLeave.homeAfterSettings.current NavigateSession.if Close.closeForm Submitted.setCreating
    RefreshError.setError Click.rememberSection/browser`,
  'web/navigation': `
    onCopy Click.handleCopy key Click.panel-more onClick Click.panel-more- Click.launch Click.reload
    Click.reload Copy.copyText`,
  'shared/api': `
    onReady/browser onBatch/browser onStateChange/browser onAuthError/browser`,
  'web/panel-api': `
    onCapabilitiesChanged`,
  'web/panel': `
    onCapabilitiesChanged onReady onStateChange onDisplay onListAccess`,
};
