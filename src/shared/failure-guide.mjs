/**
 * One explanation per failure code, shared by the workbench and the MCP results.
 *
 * Whether a message reached Gemini is never guessed from the code: the same code can come from either
 * side of Send. It comes from recorded evidence only, and stays "unknown" without it.
 */
export const FAILURE_EVIDENCE = 'failure-evidence';

const FAILED = new Set(['failed', 'input_required', 'auth_required', 'paused_quota', 'cancel_unconfirmed']);
const RETRY = 'retry', WAIT = 'wait', USER = 'user', REPORT = 'report';
const DOCTOR = '再试一次。仍然失败时，请运行 tensa doctor 查看原因。';

/** codes · kind · who acts · what happened · what to do */
const GUIDE = [
  // Limits and sign-in: nothing is broken
  ['quota-exceeded model-quota-exceeded backend-quota-cooldown', 'quota', WAIT, '用量已达上限。', '等额度恢复，或换一个后端。'],
  ['claude-auth-required', 'login', USER, 'Claude Code 需要登录。', '在终端运行 claude，输入 /login 登录后重试。'],
  ['codex-auth-required', 'login', USER, 'Codex 需要登录。', '在终端运行 codex login，完成后重试。'],
  ['agy-auth-required', 'login', USER, 'Antigravity CLI 需要登录。', '在终端运行 agy 完成登录后重试。'],
  ['gemini-auth-required', 'login', USER, 'Gemini 桌面端需要登录。', '在 Gemini 里登录后重试。'],
  ['auth-required account-changed', 'login', USER, '登录状态变了，或需要重新登录。', '确认登录的账号后重试。'],

  // The user's own content or attention
  ['composer-draft-or-unknown draft-present composer-draft-present composer-has-attachments attachment-present', 'yours', USER,
    'Gemini 的输入框里有还没发出的内容，Tensa 没有动它。', '在 Gemini 里发送或清空输入框，再重试。'],
  ['approval-pending', 'yours', USER, 'Gemini 在等你确认一个操作，所以没有发送。', '在 Gemini 里处理弹框，再重试。'],
  ['gemini-active-no-focus', 'yours', WAIT, '你正在用 Gemini，所以没有切换对话。', '用完后重试。'],
  ['gemini-not-on-chat-page', 'yours', USER, 'Gemini 没有停在聊天页面。', '在 Gemini 里回到聊天页面，再重试。'],
  ['gemini-window-not-found window-thumbnail', 'yours', USER, '看不到 Gemini 的主窗口。', '打开或还原 Gemini 的主窗口，再重试。'],
  ['composer-unverified', 'yours', USER, 'Gemini 的输入框不是空的，所以没有发送。', '看一下输入框里有没有残留的文字或空格，清掉后重试。'],
  ['screen-locked', 'yours', USER, '电脑锁屏了，操作不了 Gemini。', '解锁后重试。'],
  ['folder-not-authorized', 'yours', USER, 'Gemini 还没有这个文件夹的权限。', '在设置的“可以访问的文件夹”里授权，再重试。'],

  // Gemini's window did not behave as expected
  ['composer-not-mounted no-textarea new-chat-failed no-new-chat task-mode-missing', 'interface', RETRY,
    'Gemini 的输入框没有及时出现。', '重试一次。反复出现时，重启 Gemini。'],
  ['tree-incomplete inspect-failed native-error pre-send-ax-error context-unstable', 'interface', RETRY,
    '没能完整读到 Gemini 的界面。', '重试一次。反复出现时，重启 Gemini。'],
  ['send-not-ready send-missing no-send-button composer-write-failed', 'interface', RETRY,
    'Gemini 的发送按钮没有准备好。', '先看输入框里有没有残留的文字，清掉后重试。'],
  ['composer-changed composer-text-changed text-changed task-mode-lost', 'interface', USER,
    'Gemini 的输入框在操作途中变了，所以没有继续。', '看一下输入框里有没有残留的文字，清掉后重试。'],
  ['composer-ambiguous composer-state-unknown composer-wrong-mode idle-unverified menu-unexpected not-new-task', 'interface', REPORT,
    '没认出 Gemini 的输入框，所以没有继续。', '重试一次。仍然失败，可能是 Gemini 更新后界面变了，请反馈给 Tensa。'],
  ['model-selector-missing model-selector-disabled model-selector-ambiguous model-popover-missing model-popover-ambiguous model-popover-present popover-not-dismissed model-not-selected model-switch-unavailable model-mismatch', 'interface', USER,
    '没能切换 Gemini 的模型。', '在 Gemini 里选好模型，再把 Tensa 的模型改成“保持当前模型”后重试。'],
  ['model-not-found model-option-ambiguous model-option-disabled', 'interface', USER,
    'Gemini 的模型菜单里没有可用的目标模型。', '换一个模型，或改成“保持当前模型”，再重试。'],
  ['gemini-launch-timeout gemini-not-running', 'interface', RETRY, 'Gemini 没有及时启动。', '确认 Gemini 已打开，再重试。'],
  ['gemini-ui-error', 'interface', RETRY, 'Gemini 自己报错，没有完成回答。', '在 Gemini 原对话里看一下报错，再重试。'],

  // Conversations
  ['selection-unconfirmed selection-drifted vision-selection-drifted conversation-not-selected conversation-not-visible conversation-not-found conversation-ambiguous conversation-changed title-changed window-changed window-identity-mismatch task-marker-unconfirmed', 'conversation', USER,
    '没能确认切到了正确的对话，为免发错地方已经停下。', '在 Gemini 里打开原对话，再重试。对话已删除时，新开一个任务。'],
  ['conversation-busy conversation-busy-after-attach', 'conversation', WAIT, 'Gemini 还在回答这个对话的上一条。', '等它答完再重试。'],
  ['conversation-too-long', 'conversation', USER, '对话太长，没法可靠地读取界面。', '新开一个任务继续。'],
  ['missing-conv-id', 'conversation', USER, '没有记录到原来的对话，不能续聊。', '新开一个任务。'],
  ['submission-unknown send-unknown click-send-ax-error delivery-unknown', 'conversation', USER, '没能确认消息有没有发出去。', '先看原对话。确实没有发出，再重试。'],

  // Pictures and folders
  ['attachment-not-detected attachment-rejected attachment-upload-stuck attachment-uploading attachment-error attachment-changed attachment-removed attachments-changed attachment-count-mismatch attachment-ambiguous-no-retry composer-cleanup-required image-not-submitted clipboard-changed clipboard-guard-unavailable pasteboard-unavailable paste-inserted-text paste-context-drifted paste-item-ambiguous paste-item-disabled paste-item-missing paste-unconfirmed paste-count-unexpected paste-timeout paste-failed paste-no-effect paste-ambiguous paste-rejected pasteboard-changed pasteboard-stale pasteboard-restore-failed clipboard-restore-failed', 'image', USER,
    '图片没有全部贴好。', '在 Gemini 的输入框里删掉残留的图片，再重试。'],
  ['invalid-image invalid-images symlink', 'image', USER, '有图片不能用。', '确认图片在项目文件夹里，格式是 png、jpg 或 webp。'],
  ['relay-prepare-failed relay-not-connected vision-unconfirmed vision-folder-changed', 'image', USER, '图片文件夹没有准备好。', '把图片放在项目文件夹里，再重试。'],
  ['folder-mismatch folder-present folder-cleanup-required folder-connect-unconfirmed folder-detach-unconfirmed folder-connect-failed folder-detach-failed folder-not-found folder-unconfirmed folder-ambiguous folder-menu-not-closed folder-missing folder-item-ambiguous folder-item-disabled disabled-remove folder-menu-ambiguous folder-menu-not-dismissed folder-picker-missing folder-panel-missing folder-remove-disabled dialog-not-closed', 'interface', RETRY,
    'Gemini 的文件夹没有连好。', '重试一次。反复出现时，在 Gemini 里新建一个空对话，去掉已选的文件夹。'],

  // While working
  ['stall-timeout codex-idle-timeout', 'stuck', USER, '任务很久没有进展，已经停下。', '看一下原对话里有没有等待确认的提示，再重试。'],
  ['gemini-hard-timeout', 'stuck', USER, '任务超过了时间上限。', '把任务拆小一些，再重试。'],
  ['gemini-app-exited', 'stuck', USER, 'Gemini 退出了，任务没有完成。', '重新打开 Gemini，看原对话做到哪一步，再决定是否重试。'],
  ['gemini-deadlock-detected', 'stuck', USER, 'Gemini 卡住了。', '重启 Gemini，再重试。'],
  ['gemini-idle-no-delivery', 'task', USER, 'Gemini 停下了，但没有交回结果。', '看原对话里的回答，再决定是否重试。'],
  ['worker-reported-failure', 'task', USER, '子代理说它没法完成这个任务。', '按下面的原因调整任务，再重试。'],
  ['invalid-blocker', 'task', USER, '子代理在等你补充信息。', '看它的问题，直接回复。'],
  ['delivery-conflict delivery-rotation-failed', 'task', USER, '交回的结果不完整或互相矛盾。', '看原对话里的回答，核对后再决定是否重试。'],
  ['agy-incomplete-tools agy-missing-result agy-empty-output claude-missing-result claude-empty-result codex-missing-result', 'task', RETRY, '子代理结束了，但没有给出完整的结果。', '重试一次。'],
  ['cancel-unconfirmed orphan-kill-unconfirmed probe-cleanup-unconfirmed', 'stuck', USER, '没能确认任务已经停下。', '先别在同一个文件夹里派新的写任务。等 Tensa 确认，或在工作台里清理。'],

  // Setup
  ['mac-agent-issue-failed mac-agent-bridge-offline host-not-connected', 'setup', USER, 'Gemini 连不上本机工具。', '在设置里看 Gemini 的“高级”，确认 MCP 扩展已接好，再重试。'],
  ['ax-not-trusted', 'setup', USER, 'Tensa 没有辅助功能权限，操作不了 Gemini。', '在系统设置的“隐私与安全性 → 辅助功能”里打开 node（Tensa 的后台进程）的开关，再重试。'],
  ['gemini-launcher-required launcher-not-found', 'setup', USER, '找不到设置里指定的 Gemini 启动器。', '在设置里检查启动器路径。'],
  ['clash-tun-down', 'setup', USER, 'TUN 虚拟网卡尚未开启。', '开启 TUN 后重试。'],
  ['cwd-blocked-by-guardrail', 'setup', USER, '这个工作目录受保护，不能派任务。', '换一个项目文件夹。'],
  ['cwd-write-conflict', 'setup', WAIT, '同一个文件夹里已经有写任务在跑。', '等它结束，或使用 worktree。'],
  ['backend-disabled backend-not-enabled', 'setup', USER, '这个后端没有启用。', '在设置里启用后重试。'],
  ['claude-not-found codex-not-found', 'setup', USER, '找不到这个命令行工具。', '确认它已安装，再运行 tensa doctor。'],
  ['claude-version-too-old', 'setup', USER, 'Claude Code 版本太旧。', '升级 Claude Code 后重试。'],
  ['cua-daemon-unavailable cua-script-failed cua-incompatible cua-script-too-large native-unavailable native-helper-failed', 'system', REPORT, '操作 Gemini 的辅助程序出错了。', DOCTOR],
  ['claude-exit-error', 'system', RETRY, 'Claude Code 提前退出了。', '看下面的原因，处理后重试。'],
  ['codex-turn-failed', 'system', RETRY, 'Codex 这一轮没有完成。', '看下面的原因，处理后重试。'],
  ['handshake-timeout handshake-failed rpc-timeout', 'system', RETRY, '子代理没有及时启动。', '重试一次。'],
  ['cli-frame-too-large', 'system', USER, '子代理一次输出的内容太大。', '把任务拆小，或让它把结果写进文件。'],
  ['backend-error', 'system', REPORT, '出错了，原因没有归类。', DOCTOR]
];

const BY_CODE = new Map(GUIDE.flatMap(([codes, kind, action, what, next]) =>
  codes.split(' ').map(code => [code, { kind, action, what, next }])));

export const knownFailureCodes = () => [...BY_CODE.keys()];

/** Kinds that are not a fault of the program, so statistics list them apart. */
export const EXTERNAL_KINDS = new Set(['quota', 'login', 'yours']);
export const failureKind = code => BY_CODE.get(code)?.kind || 'other';

const SENT_TEXT = {
  'not-sent': '消息没有发出。',
  sent: '消息已经发出。',
  'followup-not-sent': '任务已经发出，后来补充的图片没有发出。',
  unknown: '不确定消息有没有发出。'
};

/** Some guards only name themselves inside the message, under a code that says nothing. */
function lookup(code, message) {
  const known = BY_CODE.get(code);
  if (known && code !== 'backend-error') return known;
  return BY_CODE.get(message && knownFailureCodes().find(name => name.includes('-') && message.includes(name))) || known;
}

/** Short advice for an error that is not tied to a finished run. */
export function failureHint(code, message) {
  const entry = lookup(code, String(message || ''));
  return entry ? entry.what + entry.next : '';
}

/** Finds what the backend recorded about this failure among the events of the run. */
export function failureEvidence(events) {
  const payload = (events || []).findLast?.(ev => ev?.type === 'delivery_warning' && ev.payload?.code === FAILURE_EVIDENCE)?.payload;
  if (!payload) return null;
  const { sent, stage, phase, causeCode, reason, geminiVersion } = payload;
  return { sent: Object.hasOwn(SENT_TEXT, sent) ? sent : 'unknown', stage, phase, causeCode, reason, geminiVersion };
}

/**
 * Explains a run that ended without completing, or returns null when there is nothing to explain.
 * `sent` appears for Gemini only: the other backends have no separate window to look at. Pass `events` as
 * null while they are not loaded: the advice stays careful, but nothing is claimed about the message.
 */
export function explainFailure(run, events = null) {
  if (!run?.errorCode || !FAILED.has(run.status)) return null;
  const entry = lookup(run.errorCode, String(run.errorMessage || ''));
  const evidence = run.backend === 'gemini-desktop' ? failureEvidence(events) : null;
  const sent = run.backend === 'gemini-desktop' ? evidence?.sent || 'unknown' : undefined;
  const out = {
    code: run.errorCode,
    kind: entry?.kind || 'other',
    action: entry?.action || REPORT,
    what: entry?.what || '',
    next: entry?.next || DOCTOR,
    ...(sent && events && { sent, sentText: evidence || sent !== 'unknown' ? SENT_TEXT[sent] : '没有记录消息是否发出。' }),
    ...(evidence?.causeCode && { causeCode: evidence.causeCode }),
    ...(evidence?.geminiVersion && { geminiVersion: evidence.geminiVersion })
  };
  // Sending twice is worse than asking, so an open question about Send outranks the usual advice.
  if (sent === 'unknown') {
    const known = out.action === USER ? out.next : '';
    out.action = USER;
    out.next = known.includes('原对话') ? known : `先看 Gemini 的原对话有没有收到消息。${known ? `没收到的话：${known}` : '没收到再重试。'}`;
  } else if (sent === 'followup-not-sent') {
    out.action = USER;
    out.next = '看 Gemini 的原对话。它还在等图片时，续聊并重新附上图片。';
  } else if (sent === 'sent' && [RETRY, REPORT].includes(out.action)) {
    out.action = USER;
    out.next = '先看 Gemini 的原对话做到了哪一步，再决定续聊还是重来。';
  }
  // A main agent may re-dispatch on this flag alone. Only Gemini proves that nothing started: the other
  // backends can stop after editing files, whatever the code says.
  out.retrySafe = sent === 'not-sent' && BY_CODE.get(run.errorCode)?.action === RETRY;
  return out;
}
