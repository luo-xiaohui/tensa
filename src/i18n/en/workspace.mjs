export const groups = {
  permissionHint: [
    '切换工具权限范围，本轮可能重建缓存',
    '切换权限范围，本轮可能重建缓存'
  ],
  windowSource: [
    '实测上报',
    '历史记录',
    '模型规格表',
    '默认估算',
    '未上报'
  ]
};

export const messages = {
  // quota-resume.mjs
  '历史记录仅存任务摘要，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。':
    'History only contains a task summary. Auto-redispatch stopped and your draft was kept — dispatch the full task again from the original host.',
  '原始任务已被截断，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。':
    'The original task was truncated. Auto-redispatch stopped and your draft was kept — dispatch the full task again from the original host.',
  '原任务包含已脱敏的敏感内容，已停止自动重派，请使用带摘要另开或从原宿主重新派发':
    'The original task contains redacted sensitive content. Auto-redispatch stopped — use “Hand off” or dispatch again from the original host.',
  '原始任务内容为空，已停止自动重派。': 'The original task is empty. Auto-redispatch stopped.',

  // blocker-question-card.mjs
  '等待你答复': 'Waiting for your reply',
  '{0}. {1}（可多选）': '{0}. {1} (multiple choice)',
  '补充说明': 'Additional notes',
  '你的答复': 'Your answer',
  '如需附带图片，请确认路径后在原宿主或新任务中附上':
    'To attach images, verify the paths and attach them in the original host or a new task',
  '问题或选项较多，已仅展示前 5 问 / 6 项': 'Showing only the first 5 questions and 6 options',
  '请至少选择一个选项或输入补充说明': 'Select at least one option or enter a note',
  '发送答复': 'Send reply',
  '填入输入框编辑': 'Edit in composer',

  // workspace-stream.mjs
  '{0}（改动前）': '{0} (before change)',

  // workspace-quota.mjs
  '交接草稿与当前会话不匹配，请刷新后重试。': 'Handoff draft doesn’t match the current session. Refresh and try again.',
  '本轮原任务包含图片附件，无法自动完整重建。已保留草稿和冷却，请从原宿主携带附件重新派发。':
    'This turn included image attachments and can’t be rebuilt automatically. Your draft and cooldown were kept — dispatch again with attachments from the original host.',
  '无法读取原始完整任务，已停止自动重派并保留草稿。':
    'Couldn’t read the original full task. Auto-redispatch stopped and your draft was kept.',
  '读取原始任务失败，已停止自动重派并保留草稿。':
    'Failed to read the original task. Auto-redispatch stopped and your draft was kept.',
  '守护进程未确认恢复续跑': 'Service didn’t confirm resume',
  '已定位到先前恢复的任务': 'Opened the previously resumed task',
  '加载交接草稿失败': 'Failed to load handoff draft',
  '操作失败，请再试一次': 'Action failed. Try again.',
  '恢复续跑失败': 'Failed to resume',
  '{0} 当前账号可能无法访问原会话，请使用「带摘要另开」审阅草稿后继续。':
    '{0} The current account may not have access to the original session. Use “Hand off” to review the draft and continue.',
  '{0} 原会话已有新的失败轮次。请关闭「唤醒主对话」后重新确认交接草稿。':
    '{0} The original session has a newer failed turn. Turn off “Wake main chat on completion” and reconfirm the handoff draft.',

  // workspace-helpers.mjs
  '静态回退': 'Static fallback',
  '目录({0})': 'Catalog ({0})',
  '实时目录': 'Live catalog',
  '暂无事件': 'No events yet',
  '已允许': 'Allowed',
  '未开启': 'Off',
  '暂缺': 'Unavailable',
  '不支持': 'Unsupported',
  '估算': 'Estimated',
  '精确报告': 'Reported',
  '[Tensa 运行诊断]': '[Tensa runtime diagnostics]',
  '是（停止未响应，正占用并发名额）': 'Yes (stop unconfirmed, holding concurrency slot)',
  '否': 'No',

  // workspace-header.mjs
  '恢复会话中…': 'Restoring session…',
  '归档中…': 'Archiving…',
  '恢复会话': 'Restore session',
  '再次点击确认归档': 'Click again to archive',
  '更多会话操作': 'More session actions',
  '会话更多操作': 'Session actions',
  '返回对话流': 'Back to conversation',
  '看改动': 'View changes',
  '审阅独立工作区': 'Review worktree',
  '只读复核中': 'Read-only review in progress',
  '只读复核完成，可清理临时副本': 'Read-only review done; temporary copy can be cleaned up',
  '已应用': 'Applied',
  '已合并': 'Merged',
  '收起运行诊断': 'Hide diagnostics',
  '运行诊断': 'Diagnostics',
  '复制当前上下文开一个新会话，原会话不受影响':
    'Copy current context into a new session without affecting this one',
  '再次点击确认分叉': 'Click again to fork',
  '再次点击确认恢复会话': 'Click again to restore session',
  '切换会话': 'Switch session',
  '关闭面板': 'Close panel',
  '会话操作': 'Session actions',
  '查看运行诊断': 'Show diagnostics',
  '诊断': 'Diagnostics',
  '再次点击沿用上下文分叉': 'Click again to fork with context',
  '确认分叉': 'Confirm fork',
  '视图': 'View',
  '收回到右侧侧栏': 'Dock to side panel',
  '分叉自：{0}（{1}），点击跳转源会话': 'Forked from: {0} ({1}). Click to open source session',
  '复制会话 ID · {0}': 'Copy session ID · {0}',
  '累计用时': 'Total time',
  '用时': 'Time',
  '累计 Token': 'Total tokens',
  '缓存': 'Cache',
  '已复制诊断': 'Diagnostics copied',
  '复制脱敏诊断': 'Copy redacted diagnostics',
  '关闭运行诊断': 'Close diagnostics',
  '模型与目录': 'Model & catalog',
  '当前阶段': 'Current phase',
  '最近事件间隔': 'Since last event',
  '联网检索': 'Web search',
  '缓存命中来源': 'Cache hit source',
  '并发名额状态': 'Concurrency slot',
  '正占用并发名额（需手动清理）': 'Holding concurrency slot (manual cleanup required)',
  '正常': 'Normal',

  // workspace-composer.mjs
  '已暂停': 'Paused',
  '暂停': 'Paused',
  '待核实': 'Unverified',
  '发送中': 'Sending',
  '切入': 'Steer',
  '继续': 'Resume',
  '启动时锁定': 'Locked at start',
  '逐轮可调': 'Adjustable per turn',
  'Antigravity CLI 权限在启动时锁定；如需变更请新建会话':
    'Antigravity CLI permissions are locked at start; start a new session to change them',
  'Gemini Desktop 支持逐轮调整权限等级': 'Gemini Desktop supports changing permissions per turn',
  '支持在当前会话逐轮切换权限（受全局/平台上限约束）；跨只读切换时本轮可能重建缓存':
    'Switch permissions per turn (within global and backend ceilings); crossing read-only may rebuild the cache',
  '已关闭': 'Off',
  '{0}（按配置）': '{0} (configured)',
  '{0}（实测）': '{0} (observed)',
  '已整理 {0} 次': { count: 0, one: 'Compacted {0} time', other: 'Compacted {0} times' },
  '约 {0} 时自动整理': 'Auto-compact around {0}',
  '当前后端未上报上下文与 Token 用量': 'This backend doesn’t report context or token usage',
  '上下文窗口': 'Context window',
  '上下文与缓存': 'Context & cache',
  '已达自动整理线（已用 {0} / 触发线 {1}）': 'Auto-compact threshold reached ({0} used / {1} trigger)',
  '接近自动整理线（已用 {0} / 触发线 {1}）': 'Approaching auto-compact threshold ({0} used / {1} trigger)',
  '自动整理触发线：{0}': 'Auto-compact trigger: {0}',
  '触发线 {0}': 'Trigger {0}',
  '上下文窗口上限：{0}': 'Context window limit: {0}',
  '窗口上限 {0}': 'Window limit {0}',
  '自动整理触发线': 'Auto-compact trigger',
  '自动整理次数': 'Auto-compactions',
  '窗口来源': 'Window source',
  '缓存命中（近轮 / 累计）': 'Cache hit (latest / total)',
  '缓存 TTL 估算剩余': 'Est. cache TTL remaining',
  '新输入 Token': 'New input tokens',
  '缓存读取': 'Cache read',
  '输出 Token': 'Output tokens',
  '估算费用': 'Est. cost',
  '（订阅不扣费）': ' (included in subscription)',
  '带摘要开新会话': 'Start new session with summary',
  '运行统计': 'Run stats',
  '生成速度': 'Generation speed',
  '平均输出速率': 'Avg. output speed',
  '总轮次': 'Total turns',
  '{0} 轮': { count: 0, one: '{0} turn', other: '{0} turns' },
  '累计输出': 'Total output',
  '当前后端暂未上报生成速率': 'This backend doesn’t report generation speed',
  '换到的账号也没有额度': 'The new account is also out of quota',
  '再换一个': 'Switch again',
  '等你切号': 'Waiting for account switch',
  '切好后自动继续': 'Will resume automatically after switching',
  '切号后已自动继续': 'Resumed automatically after switching',
  '自动继续失败': 'Auto-resume failed',
  '当前账号打不开原会话': 'Current account can’t open this session',
  '用「带摘要另开」接着做': 'Use “Hand off” to continue',
  '{0} 额度用完': '{0} quota reached',
  '{0} 还能用': '{0} still available',
  '到工作台切号后继续': 'Switch account in Workbench to resume',
  '另有 {0} 个 {1} 会话也停着。': {
    count: 0,
    one: '{0} other {1} session is also paused.',
    other: '{0} other {1} sessions are also paused.'
  },
  '30 秒内切号并继续不会打扰主对话，做完会自动唤醒它。':
    'Switching accounts and resuming within 30s won’t disturb the main chat; it will wake automatically when done.',
  '编辑排队追问': 'Edit queued follow-up',
  '追问待重试：{0}': 'Retry pending: {0}',
  '已排队追问：{0}': 'Queued: {0}',
  '立即切入': 'Steer now',
  '重试发送': 'Retry send',
  '保存（⌘↵）': 'Save (⌘↵)',
  '取消（Esc）': 'Cancel (Esc)',
  '取消编辑（Esc）': 'Cancel edit (Esc)',
  '撤回编辑': 'Withdraw to edit',
  '取消排队追问': 'Cancel queued follow-up',
  '查看 {0} 条新动态并回到底部': {
    count: 0,
    one: 'View {0} new update and jump to bottom',
    other: 'View {0} new updates and jump to bottom'
  },
  '{0} 条新动态': { count: 0, one: '{0} new update', other: '{0} new updates' },
  '回到底部': 'Jump to bottom',
  '回到底部 ↓': 'Jump to bottom ↓',
  '宿主内置子代理 · 只读观测': 'Host built-in subagent · Read-only',
  '跳转原生页面': 'Open native view',
  '前往冲突会话（{0}）': 'Open conflicting session ({0})',
  '前往冲突会话': 'Open conflicting session',
  '换 {0} 继续': 'Continue with {0}',
  '再去切号': 'Switch again',
  '去切号': 'Switch account',
  '撤销': 'Cancel',
  '查看续跑任务': 'View resumed task',
  '带摘要另开': 'Hand off',
  '解除该后端限额冷却并重发该轮原始指令': 'Clear quota cooldown and resend the original prompt for this turn',
  '解除该后端限额冷却并立即续跑当前会话': 'Clear quota cooldown and resume this session now',
  '首轮分叉尚未建立后端会话，将以原父会话上下文重新创建分叉':
    'First forked turn has no backend session yet; will fork again from the parent session',
  '首轮尚未建立后端会话，将以原任务与当前配置重新派发':
    'First turn has no backend session yet; will retry with the original task and settings',
  '已切号，继续': 'Resume now',
  '已切号 · 重发原指令': 'Resend prompt',
  '已切号 · 重新创建分叉': 'Fork again',
  '已切号 · 以原任务重派': 'Retry task',
  '排队追问': 'Queued follow-ups',
  '移除引用': 'Remove quote',
  '最近完成轮另开，不打断当前轮 · ': 'Starts fresh from last completed turn without interrupting · ',
  '仅用于新追问 · ': 'Applies to new follow-ups only · ',
  '权限已适配 · ': 'Permission adapted · ',
  '查看摘要': 'View summary',
  '运行中，追问将排队…': 'Running — queue a follow-up…',
  '继续追问…': 'Follow up…',
  'Enter 排队追问 · ⌘Enter 立即切入 · Shift+Enter 换行 · ⌘. 停止':
    'Enter to queue · ⌘Enter to steer · Shift+Enter for newline · ⌘. to stop',
  'Enter 排队追问 · 当前不支持立即切入 · Shift+Enter 换行 · ⌘. 停止':
    'Enter to queue · Steer unavailable · Shift+Enter for newline · ⌘. to stop',
  'Enter 发送，Shift+Enter 换行': 'Enter to send, Shift+Enter for newline',
  '追问输入框': 'Follow-up input',
  '追问（Enter 排队，⌘Enter 立即切入，Shift+Enter 换行，⌘. 停止）':
    'Follow-up (Enter to queue, ⌘Enter to steer, Shift+Enter for newline, ⌘. to stop)',
  '追问（Enter 排队，当前不支持立即切入，Shift+Enter 换行，⌘. 停止）':
    'Follow-up (Enter to queue, steer unavailable, Shift+Enter for newline, ⌘. to stop)',
  '继续追问（Enter 发送，Shift+Enter 换行）': 'Follow up (Enter to send, Shift+Enter for newline)',
  '当前会话不支持立即切入，已加入追问队列。':
    'Steer isn’t supported for this session; added to follow-up queue.',
  '会话权限': 'Session permission',
  '当前不可切换权限': 'Permissions can’t be changed right now',
  '下轮将切换为：{0}': 'Next turn permission: {0}',
  '当前会话权限等级：{0}': 'Session permission: {0}',
  '新会话': 'New session',
  '目标后端或权限上限不支持此选项': 'Not supported by the target backend or permission ceiling',
  '允许在工作区内读写文件，不运行命令。': 'Read and write files in the workspace without running commands.',
  '{0} 不支持此权限模式': '{0} doesn’t support this permission mode',
  '当前后端': 'Current backend',
  '可选权限受目标后端和全局上限约束。':
    'Available permissions are limited by the target backend and global ceiling.',
  '上下文窗口 · {0}': 'Context window · {0}',
  '性能统计': 'Performance stats',
  '性能统计 · {0} tok/s': 'Performance stats · {0} tok/s',
  '统计': 'Stats',
  '完成后唤醒主对话：已开启': 'Wake main chat on completion: On',
  '完成后唤醒主对话：已关闭': 'Wake main chat on completion: Off',
  '完成后唤醒主对话：已开启（点击关闭）': 'Wake main chat on completion: On (click to turn off)',
  '完成后唤醒主对话：已关闭（点击开启）': 'Wake main chat on completion: Off (click to turn on)',
  '正在中止当前运行': 'Stopping current run',
  '确认停止': 'Confirm stop',
  '停止当前运行': 'Stop current run',
  '带摘要新开会话': 'Start new session with summary',
  '加入追问队列': 'Queue follow-up',
  '发送追问': 'Send follow-up',

  // workspace.mjs
  '只读试跑': 'Read-only trial',
  '只读自检：列出当前目录的顶层文件，用 3 句话说明这个项目做什么。不要修改任何文件，也不要运行命令。':
    'Read-only check: list the top-level files in this directory and summarize what this project does in 3 sentences. Don’t edit files or run commands.',
  '上次会话已不存在，请从历史列表中选择。': 'The previous session no longer exists. Choose one from history.',
  '加载会话记录失败': 'Failed to load session history',
  '当前宿主仅支持查看': 'This host is read-only',
  '独立工作区已清理，无法续聊': 'Worktree was cleaned up; follow-ups unavailable',
  '该会话已清理，请先恢复会话后再继续追问': 'This session is archived. Restore it to continue.',
  '等待进程回收，暂不可发送追问': 'Waiting for process cleanup; follow-ups unavailable',
  'Gemini Desktop 会话暂不支持分叉': 'Forking isn’t supported for Gemini Desktop sessions',
  'Antigravity CLI 会话暂不支持分叉': 'Forking isn’t supported for Antigravity CLI sessions',
  '请先恢复会话再创建分叉': 'Restore the session before forking',
  '请等当前任务结束后再创建分叉': 'Wait for the current task to finish before forking',
  '带独立工作区的会话暂不支持分叉': 'Forking isn’t supported for worktree sessions',
  '后端会话 ID 就绪后可创建分叉': 'Forking is available once the backend session ID is ready',
  '工作目录写入冲突：会话「{0}」正在写入同一目录，请等待其完成或前往查看。':
    'Working folder write conflict: session “{0}” is writing to the same folder. Wait for it to finish or open it.',
  '工作目录写入冲突：已有其他写任务正在同一目录运行，请稍后重试。':
    'Working folder write conflict: another write task is running in the same folder. Try again later.',
  '限额恢复冲突：该任务已在会话「{0}」中恢复或正在恢复，请勿重复派发。':
    'Quota resume conflict: this task is already resuming or resumed in session “{0}”. Don’t dispatch again.',
  '限额恢复冲突：该任务已有正在进行的恢复请求，请勿重复派发。':
    'Quota resume conflict: a resume request is already in progress. Don’t dispatch again.',
  '{0} 结果未确认：请先检查会话，原样重试会复用同一请求。':
    '{0} Result unconfirmed: check the session first; retrying with the same input reuses the original request.',
  '{0}{1}': '{0} {1}',
  '交接失败，请检查原会话和目录后重试。': 'Handoff failed. Check the source session and folder, then try again.',
  '宿主未提供摘要交接，请打开工作台切换后端。':
    'Summary handoff is unavailable in this host. Open Workbench to switch backends.',
  '请填写模型名称。': 'Enter a model name.',
  '守护进程未确认追问入队': 'Service didn’t confirm queuing the follow-up',
  '刚才那个任务已经结束，这条还没有发出。请看一下现在的进度，再发一次。':
    'The previous task already ended, so this message wasn’t sent. Check the latest status and send again.',
  '追问入队失败': 'Failed to queue follow-up',
  '守护进程未确认接受追问': 'Service didn’t confirm the follow-up',
  '发送追问失败': 'Failed to send follow-up',
  '额度用完，排队追问需手动重试。': 'Quota reached. Retry the queued follow-up manually.',
  '重试排队追问失败': 'Failed to retry queued follow-up',
  '后台守护进程尚在旧版本，空闲自动重启或重启后台后即可使用立即切入（已保留草稿）。':
    'The background service is running an older version. Wait for it to restart when idle or restart it to use Steer (draft kept).',
  '插话被拒绝，草稿已保留。': 'Steer was rejected. Your draft was kept.',
  '插话投递待核实，已保留草稿，未自动重发。':
    'Steer delivery is unverified. Your draft was kept and wasn’t resent.',
  '旧进程尚未确认退出，切入指令已暂存待发队列，待进程回收后会自动发送。':
    'Previous process exit is unconfirmed. Your steer was queued and will send once cleanup completes.',
  '立即切入失败': 'Failed to steer',
  '编辑排队追问失败': 'Failed to edit queued follow-up',
  '放回输入框的是脱敏后的内容，请补全再发。':
    'Redacted text was restored to the composer. Fill in the missing details before sending.',
  '这条追问已经发出或被改过，没有撤回。请核对最新内容。':
    'This follow-up was already sent or edited and couldn’t be withdrawn. Check the latest state.',
  '取消排队追问失败': 'Failed to cancel queued follow-up',
  '任务已停止，但应用里连着的还是旧版 Tensa，停止时没能暂停排队的追问。如果有，可能已经开始。重启这个应用后恢复正常。':
    'Task stopped, but this app is connected to an older Tensa service that couldn’t pause queued follow-ups. Any queued item may have started. Restart the app to fix this.',
  '中止任务失败': 'Failed to stop task',
  '请基于当前上下文继续独立分析并给出改进建议。':
    'Continue analyzing independently from the current context and suggest improvements.',
  '分叉已创建，会话暂时无法刷新。请勿重复创建。':
    'Fork created, but the session list couldn’t refresh. Don’t fork again.',
  '创建分叉失败': 'Failed to fork session',
  '归档会话失败': 'Failed to archive session',
  '恢复会话失败': 'Failed to restore session',
  '还没有已完成的轮次，请等当前轮结束后重试。':
    'No completed turn yet. Wait for the current turn to finish and try again.',
  '交接信息与当前轮次不匹配。': 'Handoff package doesn’t match the current turn.',
  '原任务说明不完整或已脱敏，请手动填写完整指令。':
    'The original prompt is incomplete or redacted. Enter the full instruction manually.',
  '原任务包含已脱敏的内容，请手动填写完整指令。':
    'The original prompt contains redacted content. Enter the full instruction manually.',
  '仅保存了部分任务说明，请手动补充完整内容。':
    'Only part of the original prompt was saved. Complete it manually.',
  '原任务说明为空，请手动填写。': 'The original prompt is empty. Enter it manually.',
  '当前后端权限上限为「{0}」，无法从「{1}」提权至「{2}」，请前往设置调高权限上限。':
    'This backend permission ceiling is “{0}”, so “{1}” can’t be elevated to “{2}”. Raise the ceiling in Settings.',
  '读取原任务说明失败，请手动填写。': 'Failed to load the original prompt. Enter it manually.',
  '清除失败，请重试。': 'Failed to dismiss. Try again.',
  '清理失败，请刷新后核对。': 'Failed to clear finished sessions. Refresh and check again.',
  '返回子代理对话流': 'Back to subagent conversation',
  '看子代理改了什么': 'View subagent changes',
  '查看独立工作区改动和可用操作': 'View worktree changes and actions',
  '改动': 'Changes',
  '“ 引用': '“ Quote',
  '当前对话暂无子代理': 'No subagents in this chat yet',
  '在这个对话里委派后会显示在这里；其他对话的会话在「全部」里。':
    'Subagents delegated from this chat appear here. Sessions from other chats are under “All”.',
  '查看全部': 'View all',
  '暂无选中的子代理会话': 'No subagent session selected',
  '请在主对话中派发任务，或选择已有会话。':
    'Dispatch a task from the main chat, or choose an existing session.',
  '选择已有会话，或点击「新建」委派任务。':
    'Choose an existing session, or click “New” to delegate a task.',
  '在主对话里说「让子代理只读看看这个项目」即可':
    'Say “Ask a subagent to inspect this project read-only” in the main chat',
  '让子代理只读看看这个项目': 'Ask a subagent to inspect this project read-only',
  '已复制示例说法': 'Example copied',
  '复制示例说法': 'Copy example prompt',
  '重试中…': 'Retrying…',
  '该会话暂无轮次记录，正在同步…': 'No turns yet, syncing…',
  '正在加载会话记录…': 'Loading session history…',
  '未能激活 Gemini 窗口': 'Couldn’t focus the Gemini window',
  '子代理执行中…': 'Subagent running…',
  '续跑已开始，完成后会自动唤醒原主对话。':
    'Resume started. The main chat will wake automatically when done.',
  '独立工作区已清理。': 'Worktree cleaned up.'
};
