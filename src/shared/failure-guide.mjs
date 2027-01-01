/**
 * One explanation per failure code, shared by the workbench and the MCP results.
 *
 * Whether a message reached Gemini is never guessed from the code: the same code can come from either
 * side of Send. It comes from recorded evidence only, and stays "unknown" without it.
 */
import { createTranslator, msg } from '../i18n/core.mjs';
import { HANDOFF_ERROR_CODES } from './handoff-contract.mjs';

const zh = createTranslator({ locale: 'zh-CN', catalog: {} });

export const FAILURE_EVIDENCE = 'failure-evidence';

const FAILED = new Set(['cancelled', 'failed', 'input_required', 'auth_required', 'paused_quota', 'cancel_unconfirmed']);
const RETRY = 'retry', WAIT = 'wait', USER = 'user', REPORT = 'report';
const DOCTOR = msg('再试一次。仍然失败时，请运行 tensa doctor 查看原因。');

/** codes · kind · who acts · what happened · what to do */
const GUIDE = [
  ['historical-run', 'task', USER, msg('这是较早的轮次。'), msg('请从最新一轮继承改动。')],
  ['unsafe-worktree', 'task', USER, msg('原独立工作区含有无法安全复制的文件。'), msg('请仅带摘要继续。')],
  ['shared-workspace', 'task', USER, msg('原任务使用共享工作区。'), msg('请核对目录后带摘要继续。')],
  ['evidence-incomplete', 'task', USER, msg('改动记录不完整。'), msg('请先只读核对原文件。')],
  ['host-scope-denied', 'task', USER, msg('当前面板无权读取原会话。'), msg('请在原会话所在的面板或本机工作台重试。')],
  ['handoff-backend-incompatible', 'interface', USER, msg('当前服务版本不支持交接。'), msg('请更新并重启服务。')],
  ['handoff-invalid-params', 'task', USER, msg('交接信息有误。'), msg('请重新选择原会话和轮次。')],
  ['handoff-param-conflict', 'task', USER, msg('交接选项互相冲突。'), msg('请只选择一种继续方式。')],
  ['handoff-worktree-unsupported', 'task', USER, msg('目标后端无法继承改动。'), msg('请仅带摘要继续或选择其他后端。')],
  ['handoff-source-busy', 'task', USER, msg('原任务仍在运行。'), msg('请等原任务结束后再继承改动。')],
  ['handoff-source-unconfirmed', 'task', USER, msg('原任务是否停止仍待确认。'), msg('请确认停止后再继承改动。')],
  ['handoff-worktree-unavailable', 'task', USER, msg('原独立工作区不可用。'), msg('请检查原目录或仅带摘要继续。')],
  ['handoff-snapshot-drifted', 'task', USER, msg('原文件在审阅后发生了变化。'), msg('请重新打开交接面板并核对改动。')],
  ['worktree-unique-staged-changes', 'task', USER, msg('部分暂存的改动只保存在暂存区。'), msg('请先将这些改动另存或提交。')],
  ['worktree-readonly-review', 'task', USER, msg('这是只读复核用的临时副本，不能直接应用或合并。'), msg('如需落地改动，请在原任务中操作，或直接清理此临时副本。')],
  ['worktree-cwd-missing', 'task', USER, msg('原任务目录已不存在。'), msg('请恢复目录后重试。')],
  ['handoff-evidence-incomplete', 'task', USER, msg('原轮次的摘要或改动记录不完整。'), msg('请刷新后重试，或核对原文件后直接新开会话。')],
  ['handoff-derive-failed', 'task', USER, msg('创建独立工作区失败。'), msg('请检查目录权限和可用空间后重试。')],
  ['verify-failed', 'task', USER, msg('验证未通过。'), msg('查看验证输出，修复问题后重新验证。')],
  ['verify-timeout', 'task', USER, msg('验证超时。'), msg('检查耗时较长的步骤，按需调整时限。')],
  ['verify-permission-denied', 'task', USER, msg('当前权限不支持运行验证。'), msg('请在可信的工作区手动检查改动。')],
  ['sandbox-unavailable', 'interface', USER, msg('当前环境无法受限执行验证。'), msg('请检查本机运行环境后重新验证。')],
  ['verify-workspace-mismatch', 'task', USER, msg('工作目录发生了变化。'), msg('请核对任务目录，在正确的位置重新验证。')],
  ['verify-persistence-failed', 'interface', USER, msg('无法保存验证记录。'), msg('检查磁盘空间后重新验证。')],
  ['verify-backend-incompatible', 'interface', USER, msg('当前服务版本不支持验证。'), msg('请更新并重启服务。')],
  ['verify-invalid-input', 'task', USER, msg('验证命令数量超出 8 条，或包含不支持的 Shell 语法。'), msg('请每行填写一条直接命令（1–8 条），去掉管道、重定向、&&、;、反引号或变量展开后重试。')],
  ['verify-unsupported-operation', 'task', USER, msg('当前操作不支持验证。'), msg('请在运行任务时指定验证命令。')],
  ['cancelled', 'task', USER, msg('任务已取消。'), msg('请检查已完成的改动，再决定是否继续。')],
  ['verify-cancelled', 'task', USER, msg('验证已取消。'), msg('请检查改动后重新验证。')],
  // Limits and sign-in: nothing is broken
  ['quota-exceeded model-quota-exceeded backend-quota-cooldown', 'quota', WAIT, msg('用量已达上限。'), msg('等额度恢复，或换一个后端。')],
  ['claude-auth-required', 'login', USER, msg('Claude Code 需要登录。'), msg('在终端运行 claude，输入 /login 登录后重试。')],
  ['codex-auth-required', 'login', USER, msg('Codex 需要登录。'), msg('在终端运行 codex login，完成后重试。')],
  ['agy-auth-required', 'login', USER, msg('Antigravity CLI 需要登录。'), msg('在终端运行 agy 完成登录后重试。')],
  ['gemini-auth-required', 'login', USER, msg('Gemini 桌面端需要登录。'), msg('在 Gemini 里登录后重试。')],
  ['auth-required account-changed', 'login', USER, msg('登录状态变了，或需要重新登录。'), msg('确认登录的账号后重试。')],

  // The user's own content or attention
  ['composer-draft-or-unknown draft-present composer-draft-present composer-has-attachments attachment-present', 'yours', USER,
    msg('Gemini 的输入框里有还没发出的内容，Tensa 没有动它。'), msg('在 Gemini 里发送或清空输入框，再重试。')],
  ['approval-pending', 'yours', USER, msg('Gemini 在等你确认一个操作，所以没有发送。'), msg('在 Gemini 里处理弹框，再重试。')],
  ['gemini-active-no-focus', 'yours', WAIT, msg('你正在用 Gemini，所以没有切换对话。'), msg('用完后重试。')],
  ['gemini-not-on-chat-page', 'yours', USER, msg('Gemini 没有停在聊天页面。'), msg('在 Gemini 里回到聊天页面，再重试。')],
  ['screen-locked display-asleep', 'yours', USER, msg('电脑锁屏或显示器已息屏，操作不了 Gemini。'), msg('解锁或点亮屏幕后重试。')],
  ['session-state-unknown', 'interface', RETRY, msg('暂时无法确认屏幕锁屏或息屏状态，已安全暂停操作。'), msg('确认屏幕已解锁并点亮后重试。')],
  ['input-busy', 'yours', WAIT, msg('你正在使用键盘或鼠标，Tensa 等过之后仍没有空隙；为免打扰你，这次没有打开 Gemini 的文件夹菜单。'), msg('停下键鼠操作 2–3 秒，再点重试。')],
  ['folder-unavailable', 'interface', USER, msg('Gemini 已列出这个文件夹，但暂时无法选择。'), msg('确认文件夹仍可访问，等 Gemini 中的菜单项恢复可用后重试。')],
  ['folder-not-authorized', 'yours', USER, msg('Gemini 还没有这个文件夹的权限。'), msg('在设置的“可以访问的文件夹”里授权，再重试。')],

  // Gemini's window did not behave as expected
  ['image-temp-tampered', 'task', USER, msg('图片副本已被改动，发送已停止。'), msg('请重新选择原图再发送。')],
  ['gemini-space-window-unreachable', 'interface', USER, msg('暂时找不到 Gemini 主窗口。'), msg('切到 Gemini 所在桌面，点击一次主窗口再重试。')],
  ['window-inventory-incomplete', 'interface', USER, msg('暂时看不到所有 Gemini 窗口。'), msg('请打开 Gemini 主窗口，等窗口显示完整后重试。')],
  ['gemini-hidden', 'interface', USER, msg('Gemini 窗口已隐藏。'), msg('请从程序坞打开 Gemini，再刷新窗口状态。')],
  ['window-ambiguous', 'interface', USER, msg('无法确定要操作哪个 Gemini 窗口。'), msg('请只保留一个 Gemini 主窗口再重试。')],
  ['isolated-fullscreen', 'interface', USER, msg('Gemini 正在独立桌面全屏显示。'), msg('如需返回当前桌面，请点击“召回 Gemini”。')],
  ['space-operation-failed', 'interface', RETRY, msg('Gemini 桌面操作失败。'), msg('请刷新窗口状态后重试。')],
  ['gemini-busy gemini-space-busy', 'interface', WAIT, msg('Gemini 正忙。'), msg('请等当前操作结束后再切换桌面。')],
  ['gemini-space-manual-desktop', 'interface', USER, msg('Gemini 在另一个桌面。'), msg('请打开调度中心，把 Gemini 窗口拖回当前桌面。')],
  ['gemini-space-fullscreen-unsupported', 'interface', USER, msg('这个窗口无法全屏显示。'), msg('请打开调度中心，把 Gemini 拖到独立桌面。')],
  ['gemini-space-transition-timeout space-transition-timeout', 'interface', RETRY, msg('桌面切换时间较长。'), msg('请等动画结束后刷新窗口状态。')],
  ['gemini-space-ax-recovery-timeout', 'interface', USER, msg('切换后暂时无法操作 Gemini 窗口。'), msg('请点击一次 Gemini 主窗口再重试。')],
  ['gemini-space-return-unconfirmed', 'interface', USER, msg('暂时无法确认 Gemini 是否已回来。'), msg('请打开调度中心，查看 Gemini 窗口所在的桌面。')],
  ['gemini-minimized', 'interface', USER, msg('Gemini 已最小化。'), msg('请从程序坞还原窗口，放在其他窗口后面即可。')],
  ['gemini-window-not-found window-thumbnail window-lost', 'interface', USER, msg('看不到 Gemini 的主窗口。'), msg('打开或还原 Gemini 的主窗口，再重试。')],
  ['composer-unverified', 'interface', USER, msg('Gemini 的输入框不是空的，所以没有发送。'), msg('看一下输入框里有没有残留的文字或空格，清掉后重试。')],
  ['composer-not-mounted no-textarea new-chat-failed no-new-chat task-mode-missing', 'interface', RETRY,
    msg('Gemini 的输入框没有及时出现。'), msg('重试一次。反复出现时，重启 Gemini。')],
  ['tree-incomplete discover-failed snapshot-failed inspect-failed native-error pre-send-ax-error context-unstable', 'interface', RETRY,
    msg('没能完整读到 Gemini 的界面。'), msg('重试一次。反复出现时，重启 Gemini。')],
  ['send-not-ready send-disabled send-missing no-send-button composer-write-failed', 'interface', RETRY,
    msg('Gemini 的发送按钮没有准备好。'), msg('先看输入框里有没有残留的文字，清掉后重试。')],
  ['composer-changed composer-text-changed text-changed task-mode-lost', 'interface', USER,
    msg('Gemini 的输入框在操作途中变了，所以没有继续。'), msg('看一下输入框里有没有残留的文字，清掉后重试。')],
  ['composer-ambiguous composer-state-unknown composer-wrong-mode idle-unverified menu-unexpected not-new-task', 'interface', REPORT,
    msg('没认出 Gemini 的输入框，所以没有继续。'), msg('重试一次。仍然失败，可能是 Gemini 更新后界面变了，请反馈给 Tensa。')],
  ['model-selector-missing model-selector-disabled model-selector-ambiguous model-popover-missing model-popover-ambiguous model-popover-present popover-not-dismissed model-not-selected model-switch-unavailable model-mismatch', 'interface', USER,
    msg('没能切换 Gemini 的模型。'), msg('在 Gemini 里选好模型，再把 Tensa 的模型改成“保持当前模型”后重试。')],
  ['model-not-found model-option-ambiguous model-option-disabled', 'interface', USER,
    msg('Gemini 的模型菜单里没有可用的目标模型。'), msg('换一个模型，或改成“保持当前模型”，再重试。')],
  ['gemini-launch-timeout gemini-not-running', 'interface', RETRY, msg('Gemini 没有及时启动。'), msg('确认 Gemini 已打开，再重试。')],
  ['gemini-ui-error', 'interface', RETRY, msg('Gemini 桌面端报错，没有完成回答。'), msg('请打开 Gemini 桌面端查看对应对话里的报错信息，处理后再重试。')],

  // Conversations
  ['navigation-row-unavailable', 'conversation', USER, msg('Gemini 侧栏中的目标对话暂时无法打开。'), msg('请在 Gemini 中手动打开目标对话，等侧栏加载完成后重试。')],
  ['selection-unconfirmed selection-drifted vision-selection-drifted conversation-not-selected conversation-not-visible conversation-not-found conversation-ambiguous conversation-changed title-changed window-changed process-identity-mismatch window-identity-mismatch task-marker-unconfirmed', 'conversation', USER,
    msg('没能确认切到了正确的 Gemini 对话，为免发错位置已停止操作。'), msg('请打开 Gemini 桌面端切回对应对话后再重试；如果该对话已被删除，请新开一个任务。')],
  ['conversation-busy conversation-busy-after-attach', 'conversation', WAIT, msg('Gemini 还在回答这个对话的上一条。'), msg('等它答完再重试。')],
  ['conversation-too-long', 'conversation', USER, msg('对话太长，没法可靠地读取界面。'), msg('新开一个任务继续。')],
  ['missing-conv-id', 'conversation', USER, msg('没有记录到原来的对话，不能续聊。'), msg('新开一个任务。')],
  ['submission-unknown send-unknown click-send-ax-error delivery-unknown', 'conversation', USER,
    msg('没能确认这条消息是否已发到 Gemini 桌面端。'),
    msg('请先打开 Gemini 桌面端，查看左侧最新对话与实际执行记录（输入框残留文字不能单独证明未发出）：\n1. 若已在运行或已回复：本次派发已结束，结果不会自动回传给主代理；请在 Gemini 桌面端查看（需要时手动带回结论），不要重复发送。\n2. 若已明确确认确实未发出（对话里没有该消息且未触发执行）：清空残留草稿后，再新开任务重发。')],

  // Pictures and folders
  ['composer-cleanup-required', 'image', USER,
    msg('未能确认图片是否贴好，已停止发送。'), msg('请检查 Gemini 对应会话的输入框，只移除本次任务留下的附件，再重试。')],
  ['attachment-not-detected attachment-rejected attachment-upload-stuck attachment-uploading attachment-error attachment-changed attachment-removed attachments-changed attachment-count-mismatch attachment-ambiguous-no-retry image-not-submitted clipboard-changed clipboard-guard-unavailable pasteboard-unavailable paste-inserted-text paste-context-drifted paste-menu-missing paste-item-ambiguous paste-item-disabled paste-item-missing paste-unconfirmed paste-count-unexpected paste-timeout paste-failed paste-no-effect paste-ambiguous paste-rejected pasteboard-changed pasteboard-stale pasteboard-restore-failed clipboard-restore-failed', 'image', USER,
    msg('图片没有全部贴好。'), msg('在 Gemini 的输入框里删掉残留的图片，再重试。')],
  ['invalid-image invalid-images symlink', 'image', USER, msg('有图片不能用。'), msg('确认图片在项目文件夹里，格式是 png、jpg 或 webp。')],
  ['relay-prepare-failed relay-not-connected vision-unconfirmed vision-folder-changed', 'image', USER, msg('图片文件夹没有准备好。'), msg('把图片放在项目文件夹里，再重试。')],
  ['folder-present', 'yours', USER,
    msg('Gemini 输入框里有已选中的文件夹，Tensa 没有动它。'), msg('请先核对已选文件夹，处理后再试。')],
  ['folder-mismatch folder-cleanup-required disabled-remove folder-remove-disabled folder-detach-unconfirmed folder-detach-failed folder-menu-not-dismissed folder-menu-not-closed dialog-not-closed', 'interface', USER,
    msg('Gemini 输入框里有无法安全移除的文件夹或未关闭的菜单。'), msg('请先核对已选文件夹和菜单状态，处理后再试。')],
  ['folder-connect-unconfirmed folder-unconfirmed', 'interface', USER,
    msg('无法确认 Gemini 是否已连上文件夹。'), msg('请先在 Gemini 里检查文件夹标签，再决定是否重试。')],
  ['folder-connect-failed folder-check-failed folder-menu-missing folder-not-found folder-ambiguous folder-missing folder-item-ambiguous folder-item-disabled folder-menu-ambiguous folder-picker-missing folder-panel-missing', 'interface', RETRY,
    msg('Gemini 的文件夹没有连好。'), msg('重试一次。反复出现时，在 Gemini 里新建一个空对话，去掉已选的文件夹。')],

  // While working
  ['stall-timeout codex-idle-timeout', 'stuck', USER, msg('任务长时间没有进展，已自动停止。'), msg('请先检查客户端里是否有等待确认的弹窗或卡住的步骤，处理后再重试。')],
  ['gemini-hard-timeout', 'stuck', USER, msg('任务超过了时间上限。'), msg('把任务拆小一些，再重试。')],
  ['gemini-app-exited', 'stuck', USER, msg('Gemini 桌面端已退出，任务未能完成。'), msg('请重新打开 Gemini 桌面端查看对应对话做到哪一步，再决定续聊还是新开任务。')],
  ['gemini-deadlock-detected', 'stuck', USER, msg('Gemini 卡住了。'), msg('重启 Gemini，再重试。')],
  ['gemini-idle-no-delivery', 'task', USER, msg('Gemini 桌面端已停止生成，但没有交回结果。'), msg('请打开 Gemini 桌面端查看该对话里的实际回复，再决定继续追问还是新开任务。')],
  ['worker-reported-failure', 'task', USER, msg('子代理说它没法完成这个任务。'), msg('按下面的原因调整任务，再重试。')],
  ['invalid-blocker', 'task', USER, msg('子代理在等你补充信息。'), msg('看它的问题，直接回复。')],
  ['delivery-conflict delivery-rotation-failed', 'task', USER, msg('收回的结果不完整或存在冲突。'), msg('请打开 Gemini 桌面端核对该对话里的实际回复，确认后再决定是否重试。')],
  ['delivery-rollback-unavailable', 'task', USER, msg('补图未发出，已保留上一轮结果并停止自动重试。'), msg('请核对原会话后再决定是否续聊。')],
  ['agy-incomplete-tools agy-missing-result agy-empty-output claude-missing-result claude-empty-result codex-missing-result', 'task', RETRY, msg('子代理结束了，但没有给出完整的结果。'), msg('重试一次。')],
  ['cancel-unconfirmed orphan-kill-unconfirmed probe-cleanup-unconfirmed', 'stuck', USER, msg('没能确认任务已经停下。'), msg('先别在同一个文件夹里派新的写任务。等 Tensa 确认，或在工作台里清理。')],

  // Setup
  ['mac-agent-issue-failed mac-agent-bridge-offline host-not-connected host-changed', 'setup', USER, msg('Gemini 连不上本机工具。'), msg('在设置里打开 Gemini 桌面端，按「本机工具」提示完成连接后再重试。')],
  ['connector-tab-timeout', 'setup', USER, msg('等待 Gemini 切换到 Connectors 超时。'), msg('请在 Customize 中手动选择 Connectors，再点「+ Custom」。')],
  ['connector-prefill-unverified', 'setup', USER, msg('未能确认 Gemini 已接受预填内容。'), msg('请核对 Name 和 Command。若 Next 仍为灰色，请手动重新粘贴完整命令。')],
  ['connector-window-unavailable', 'setup', USER, msg('找不到可用的 Gemini 主窗口，无法自动预填连接器。'), msg('请打开或保留一个 Gemini 主窗口，再重试或按页面步骤手动填写。')],
  ['mac-agent-lease-expired', 'stuck', USER, msg('休眠或锁屏时间过长，本机工具凭据已失效。'), msg('请打开 Gemini 桌面端查看进展，再决定续聊或新开任务。')],
  ['ax-not-trusted', 'setup', USER, msg('Tensa 没有辅助功能权限，操作不了 Gemini。'), msg('请在工作台首页或「设置 → 运行状态」中点击「前往授权」完成授权，再重试；也可以手动在系统设置的「隐私与安全性 → 辅助功能」中打开对应后台进程的开关。')],
  ['gemini-launcher-required launcher-not-found', 'setup', USER, msg('找不到可以打开的 Gemini。'), msg('确认已经安装 Gemini。如果在设置里填了启动器，再检查它的路径。')],
  ['clash-tun-down', 'setup', USER, msg('TUN 虚拟网卡尚未开启。'), msg('开启 TUN 后重试。')],
  ['cwd-blocked-by-guardrail', 'setup', USER, msg('这个工作目录受保护，不能派任务。'), msg('换一个项目文件夹。')],
  ['cwd-write-conflict', 'setup', WAIT, msg('同一个文件夹里已经有写任务在跑。'), msg('等它结束，或改用支持独立工作区的后端。')],
  ['backend-disabled backend-not-enabled', 'setup', USER, msg('这个后端没有启用。'), msg('在设置里启用后重试。')],
  ['claude-not-found codex-not-found agy-not-found', 'setup', USER, msg('找不到这个命令行工具。'), msg('确认它已安装，再运行 tensa doctor。')],
  ['claude-version-too-old', 'setup', USER, msg('Claude Code 版本太旧。'), msg('升级 Claude Code 后重试。')],
  ['assertion-failed', 'system', USER, msg('无法保持显示器唤醒。'), msg('请在任务期间保持屏幕点亮。')],
  ['dispatch-failed', 'interface', USER, msg('Gemini 任务提交失败。'), msg('请先检查对话，确认任务是否已发出。')],
  ['cua-daemon-unavailable cua-script-failed cua-incompatible cua-script-too-large native-unavailable native-helper-failed native-operation-failed native-fallback-disabled', 'system', REPORT, msg('操作 Gemini 的辅助程序出错了。'), DOCTOR],
  ['claude-exit-error', 'system', RETRY, msg('Claude Code 提前退出了。'), msg('看下面的原因，处理后重试。')],
  ['codex-turn-failed', 'system', RETRY, msg('Codex 这一轮没有完成。'), msg('看下面的原因，处理后重试。')],
  ['handshake-timeout handshake-failed rpc-timeout', 'system', RETRY, msg('子代理没有及时启动。'), msg('重试一次。')],
  ['cli-frame-too-large', 'system', USER, msg('子代理一次输出的内容太大。'), msg('把任务拆小，或让它把结果写进文件。')],
  ['backend-error', 'system', REPORT, msg('任务中途出错，没能完成。'), DOCTOR]
];

const BY_CODE = new Map(GUIDE.flatMap(([codes, kind, action, what, next]) =>
  codes.split(' ').map(code => [code, { code, kind, action, what, next }])));

export const knownFailureCodes = () => [...BY_CODE.keys()];

/** Kinds that are not a fault of the program, so statistics list them apart. */
export const EXTERNAL_KINDS = new Set(['quota', 'login', 'yours']);
export const failureKind = code => BY_CODE.get(code)?.kind || 'other';

/** Legitimate refusals span several kinds, each of which also contains faults. */
export const REFUSAL_CODES = new Set([
  'invalid-image', 'invalid-images', 'symlink', 'cwd-blocked-by-guardrail', 'cwd-write-conflict',
  'backend-disabled', 'backend-not-enabled', 'worker-reported-failure', 'invalid-blocker'
]);
export const isRefusalCode = code => REFUSAL_CODES.has(code);

const SENT_TEXT = {
  'not-sent': msg('消息没有发出。'),
  sent: msg('消息已经发出。'),
  'followup-not-sent': msg('任务已经发出，后来补充的图片没有发出。'),
  unknown: msg('不确定消息有没有发出。')
};

/** Some guards only name themselves inside the message, under a code that says nothing. */
function lookup(code, message) {
  const known = BY_CODE.get(code);
  if (known && code !== 'backend-error') return known;
  const guard = message && knownFailureCodes().find(name =>
    name !== 'composer-cleanup-required' && name.includes('-') && message.includes(name));
  return BY_CODE.get(guard) || known;
}

/** Short advice for an error that is not tied to a finished run. */
export function failureHint(code, message, format = (what, next) => what + next, t = zh) {
  const entry = lookup(code, String(message || ''));
  return entry ? format(t.render(entry.what), t.render(entry.next), entry) : '';
}

/** Finds what the backend recorded about this failure among the events of the run. */
export function failureEvidence(events) {
  const payload = (events || []).findLast?.(ev => ev?.type === 'delivery_warning' && ev.payload?.code === FAILURE_EVIDENCE)?.payload;
  if (!payload) return null;
  const { sent, stage, phase, causeCode, reason, geminiVersion } = payload;
  const evidence = { sent: Object.hasOwn(SENT_TEXT, sent) ? sent : 'unknown', stage, phase, causeCode, reason, geminiVersion };
  for (const key of ['attachmentCount', 'baselineAttachments', 'folderForegroundMs']) {
    const value = payload[key];
    if (Number.isInteger(value) && value >= 0) evidence[key] = value;
  }
  for (const key of ['readComplete', 'stillUploading', 'textWritten', 'rollbackVerified']) {
    if (typeof payload[key] === 'boolean') evidence[key] = payload[key];
  }
  return evidence;
}

/**
 * Explains a run that ended without completing, or returns null when there is nothing to explain.
 * `sent` appears for Gemini only: the other backends have no separate window to look at. Pass `events` as
 * null while they are not loaded: the advice stays careful, but nothing is claimed about the message.
 */
export function explainFailure(run, events = null, t = zh) {
  if (run?.status === 'cancelled' && !run.errorCode) run = { ...run, errorCode: 'cancelled' };
  if (!run?.errorCode || !FAILED.has(run.status)) return null;
  const entry = lookup(run.errorCode, String(run.errorMessage || ''));
  const evidence = run.backend === 'gemini-desktop' ? failureEvidence(events) : null;
  const modelLimit = run.backend === 'gemini-desktop' && entry?.kind === 'quota';
  const verifying = run.errorCode === 'sandbox-unavailable' || String(run.errorCode).startsWith('verify-');
  const sent = !verifying && !HANDOFF_ERROR_CODES.includes(run.errorCode) && run.backend === 'gemini-desktop' ? evidence?.sent || 'unknown' : undefined;
  const out = {
    code: run.errorCode,
    kind: entry?.kind || 'other',
    action: entry?.action || REPORT,
    what: modelLimit ? t('这个模型的额度用完了。') : (entry?.what ? t.render(entry.what) : ''),
    next: modelLimit ? t('Neon 和 Helium 的额度分开算，可以换另一个模型继续，或切换账号。') : t.render(entry?.next || DOCTOR),
    ...(sent && events && !(modelLimit && sent === 'unknown') && { sent, sentText: evidence || sent !== 'unknown' ? t.render(SENT_TEXT[sent]) : t('没有记录消息是否发出。') }),
    ...(evidence?.causeCode && { causeCode: evidence.causeCode }),
    ...(evidence?.reason && { reason: evidence.reason }),
    ...(evidence?.geminiVersion && { geminiVersion: evidence.geminiVersion })
  };
  // Sending twice is worse than asking, so an open question about Send outranks the usual advice.
  // A limit is certain. Going on sends the instruction again if this turn had not begun.
  if (sent === 'unknown' && !modelLimit) {
    const known = out.action === USER ? out.next : '';
    const knownHasGemini = out.action === USER && String(entry?.next?.source || '').includes('Gemini 桌面端');
    out.action = USER;
    out.next = knownHasGemini
      ? known
      : t`请先打开 Gemini 桌面端，查看左侧最新对话：\n1. 若已收到并在运行或已回复：直接在那边查看，不要重复发送。\n2. 若确实未收到：${known || t('再重试或新开任务。')}`;
  } else if (sent === 'followup-not-sent') {
    out.action = USER;
    out.next = t('请打开 Gemini 桌面端查看对应对话；若仍在等待图片，请在此续聊并重新附上图片。');
  } else if (sent === 'sent' && [RETRY, REPORT].includes(out.action)) {
    out.action = USER;
    out.next = t('请先打开 Gemini 桌面端查看对应对话已执行到哪一步，再决定续聊还是新开任务。');
  }
  const unverifiedDraftLeft = evidence?.textWritten === true && evidence?.rollbackVerified !== true;
  if (unverifiedDraftLeft && sent === 'not-sent') {
    out.action = USER;
    if (run.errorCode === 'composer-cleanup-required') {
      out.what = t('图片已贴入，但消息没有发出，Gemini 输入框里可能还留着本次任务的文字和附件。');
      out.next = t('请核对后只移除本次任务留下的附件和文字，再重试。');
    } else {
      out.next = t('文字已写入 Gemini 输入框且未确认清空，请先检查并清空输入框再重试。');
    }
  }
  // A main agent may re-dispatch on this flag alone. Only Gemini proves that nothing started: the other
  // backends can stop after editing files, whatever the code says.
  out.retrySafe = sent === 'not-sent' && !unverifiedDraftLeft && BY_CODE.get(run.errorCode)?.action === RETRY;
  return out;
}
