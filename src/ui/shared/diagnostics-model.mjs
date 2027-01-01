import { failureHint } from '../../shared/failure-guide.mjs';
import { displayRpcError, legacyResetLabel } from '../../i18n/legacy.mjs';
import { getUiLocale, t } from '../../i18n/ui.mjs';
export function translatedFailureHint(code, message = '', nextStep) {
  return failureHint(code, message, (what, next, entry) => {
    const advice = nextStep?.(entry) || next;
    return [what, advice].join(getUiLocale().language === 'en' ? ' ' : '');
  }, t);
}

export const STORAGE_METHODS = ['storage.inventory', 'storage.cleanupWorktrees', 'storage.cleanupBackups'];
export const UPGRADE_NOTICE = '当前运行的守护进程尚未支持手动清理，请先完成安全升级';
export const supportsStorage = store => STORAGE_METHODS.every(method => store.supportsMethod?.(method) === true);

export function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return t('待盘点');
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return Number(bytes.toFixed(1)) + ' ' + units[i];
}

export function cooldownLabel(health, now) {
  const seconds = Math.ceil((health.resetAtMs - now) / 1000);
  const remaining = seconds >= 3600
    ? t` · 剩余 ${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`
    : seconds > 0 ? t` · 剩余 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : '';
  return t`预计 ${legacyResetLabel(health.resetLabel, t) || t('稍后')} 恢复` + remaining;
}

export function hasGeminiTechnicalText(text) {
  return /mac-agent-host|mac-agent-mcp|\bmcp\b|\brpc\b|\buds\b/i.test(text) ||
    /\/private\/tmp|AX[A-Z]|NSOpenPanel|Connected Folders/.test(text);
}

// A service probe alone cannot establish a Gemini connection.
export function localToolsState(host, checking = false) {
  if (checking || !host || typeof host.ok !== 'boolean') {
    return { state: 'checking', tone: 'muted', label: t('正在检查连接…') };
  }
  if (!host.ok || host.serviceOk === false || !['builtin', 'external'].includes(host.mode) || host.bridgeArtifactsMissing) {
    return { state: 'unavailable', tone: 'danger', label: t('暂时不可用'), action: t('重试') };
  }
  if (host.mode === 'builtin' && host.armed !== true) {
    return { state: 'needs-setup', tone: 'warn', label: t('需要连接 Gemini'), action: t('去连接') };
  }
  const live = host.mode === 'builtin' && host.armedSource === 'live';
  return { state: 'ready', tone: 'ok', label: live ? t('已连接') : t('已就绪') };
}


export function formatMacAgentHostDetails(hostInfo) {
  const connection = localToolsState(hostInfo);
  hostInfo ||= {};
  const isBuiltin = hostInfo.mode === 'builtin';
  const error = !hostInfo.ok && typeof hostInfo.error === 'string' ? hostInfo.error.trim() : '';
  const kpis = [];
  if (hostInfo.activeSessions != null || hostInfo.activeRuns != null) {
    kpis.push(
      { key: 'activeSessions', label: t('活跃会话'), value: Math.max(0, Number(hostInfo.activeSessions) || 0) },
      { key: 'activeRuns', label: t('活跃任务'), value: Math.max(0, Number(hostInfo.activeRuns) || 0) }
    );
  }

  const techItems = [];
  const portNum = Number(hostInfo.port);
  if (Number.isInteger(portNum) && portNum > 0) {
    const portText = hostInfo.portMode === 'fixed'
      ? t`固定端口 ${portNum}`
      : hostInfo.portMode === 'dynamic'
        ? t`动态端口 ${portNum}`
        : t`端口 ${portNum}`;
    techItems.push({ key: 'port', label: t('监听端口'), value: portText });
  } else if (isBuiltin && (hostInfo.portMode === 'fixed' || hostInfo.portMode === 'dynamic')) {
    techItems.push({ key: 'port', label: t('监听端口'), value: hostInfo.portMode === 'fixed' ? t('固定端口') : t('动态端口') });
  }
  if (hostInfo.persistenceMode === 'conditional-keepalive') {
    techItems.push({
      key: 'persistence',
      label: t('常驻策略'),
      value: hostInfo.upgradeReady === false ? t('有进行中任务 · 暂缓热升级') : t('常驻中 · 可热升级')
    });
  } else if (hostInfo.persistenceMode === 'on-demand') {
    techItems.push({ key: 'persistence', label: t('常驻策略'), value: t('按需模式') });
  } else if (hostInfo.upgradeReady === false) {
    techItems.push({ key: 'persistence', label: t('常驻策略'), value: t('有进行中任务 · 暂缓热升级') });
  }
  if (typeof hostInfo.bridgePath === 'string' && hostInfo.bridgePath.trim()) {
    techItems.push({ key: 'bridgePath', label: t('桥接路径'), value: hostInfo.bridgePath.trim() });
  } else if (typeof hostInfo.connectorId === 'string' && hostInfo.connectorId.trim()) {
    techItems.push({ key: 'connectorId', label: t('连接器标识'), value: hostInfo.connectorId.trim() });
  }
  if (typeof hostInfo.fallbackReason === 'string' && hostInfo.fallbackReason.trim()) {
    techItems.push({ key: 'fallbackReason', label: t('回退原因'), value: hostInfo.fallbackReason.trim() });
  }

  return {
    ok: connection.state === 'ready',
    tone: connection.tone,
    summary: connection.label,
    kpis,
    techItems,
    error
  };
}

export function describeGeminiDriver(probe) {
  const checks = probe?.checks;
  if (!checks?.nativeBinary && !checks?.accessibility) {
    if (probe?.available === true) return { short: t('原生驱动'), long: t('原生驱动'), tone: 'ok' };
    return { short: t('原生驱动'), long: t('原生驱动（待探测）'), tone: 'neutral' };
  }
  const axDenied = checks.accessibility?.axTrusted === false;
  const axFailed = checks.accessibility?.ok === false || axDenied;
  const binFailed = checks.nativeBinary?.ok === false;
  if (!binFailed && !axDenied && (checks.accessibility?.timedOut || checks.accessibility?.windowTimedOut)) {
    return { short: t('原生驱动（待确认）'), long: t('辅助功能探测超时，原生驱动状态待确认'), tone: 'neutral' };
  }
  if (binFailed || axFailed) {
    const hint = axDenied
      ? t('请在系统设置中授予辅助功能权限')
      : binFailed
        ? t('请修复原生桌面辅助组件后重试')
        : t('请检查原生组件与辅助功能权限');
    return { short: t('原生驱动（未就绪）'), long: t`原生驱动未就绪（${hint}）`, tone: 'warn' };
  }
  return { short: t('原生驱动'), long: t('原生驱动'), tone: 'ok' };
}

const FORM_ERRORS = new Map([
  ['dirty-source-requires-choice', () => [t('仓库有未提交的改动'), t('当前工作目录存在未提交的改动，使用独立工作区前需要先确认是否带上。'), t('请选择「带上未提交改动」或「不带」后再派发（新文件不会带过去）。')]],
  ['verify-invalid-input', () => [t('验证命令格式不正确'), t('验证命令数量超出 8 条，或包含不支持的 Shell 语法。'), t('请每行填写一条直接命令（1–8 条），去掉管道、重定向、&&、;、反引号或变量展开后重试。')]],
  ['template-not-found', () => [t('模板不存在'), t('这个模板可能已被删除或尚未保存。'), t('请刷新模板列表后重新选择，或改用「不用模板」。')]],
  ['template-invalid', () => [t('模板内容不符合要求'), t('模板名称、适用场景、附加要求或配置字段超出限制。'), t('请检查名称（必填且不超过 60 字）及其他字段后重试。')]],
  ['template-name-taken', () => [t('模板名称已被占用'), t('已经存在同名的模板。'), t('请换一个不同的模板名称后再保存。')]],
  ['template-limit', () => [t('模板数量已达上限'), t('最多可保存 50 个自定义模板。'), t('请先删除不再需要的旧模板，再保存新模板。')]],
  ['template-builtin', () => [t('内置模板不能修改或删除'), t('系统内置模板受保护，无法直接删改。'), t('如需自定义，请将当前设置另存为新模板。')]],
  ['template-on-resume', () => [t('续聊时不能套用模板'), t('模板仅用于新建任务，续聊、重试或恢复会话时不会再次套用。'), t('请直接发送续聊内容，或新建任务后再选择模板。')]],
  ['template-locked', () => [t('内置模板已锁定安全设置'), t('跨家审查模板锁定为只读权限并隔离记忆，无法放宽。'), t('请保持只读与隔离记忆，或改选「不用模板」后再调整。')]],
  ['template-no-reviewer', () => [t('没有可用的其他后端'), t('跨家审查需要启用至少一个与当前归属平台不同家的可用后端。'), t('请先在设置中启用另一家后端并确认可用，或切换归属平台后重试。')]],
  ['template-family-unknown', () => [t('无法判断当前归属平台的模型家族'), t('跨家审查需要知道主代理所属家族以挑选另一家后端。'), t('请先在「会话显示在」中选择具体平台，或改用「不用模板」手动选定后端。')]],
]);

export function describeRecoverableError({ kind = '', status = 0, code = '', message = '' } = {}) {
  const normCode = typeof code === 'string' ? code.trim() : '';
  const normMsg = typeof message === 'string' ? message.trim() : '';
  const detail = displayRpcError(normMsg, t, normCode);
  const normStatus = Number(status) || 0;

  if (normCode === 'composer-cleanup-required') {
    return {
      title: t('请检查 Gemini 附件'),
      cause: t('未能确认图片是否贴好，已停止发送。'),
      nextStep: t('请检查 Gemini 对应会话的输入框，只移除本次任务留下的附件，再重试。'),
      action: { label: t('重试'), id: 'retry' },
      detailCode: 'composer-cleanup-required'
    };
  }
  if (normStatus === 401 || normCode === 'unauthorized' || kind === 'auth-401') {
    return {
      title: t('登录凭证已失效'),
      cause: t('本机工作台的临时认证令牌已过期或已重置，实时同步已暂停。'),
      nextStep: t('请按 ⌘ 空格搜索「Tensa」重新打开工作台，即可恢复同步。'),
      action: { label: t('重新打开工作台'), id: 'reopen' },
      detailCode: normCode || 'HTTP_401'
    };
  }
  if (normStatus === 403 || normCode === 'denied' || normCode === 'host-scope-denied' || kind === 'auth-403') {
    return {
      title: t('当前宿主无访问权限'),
      cause: t('服务端拒绝了本次访问（权限不足或超出当前宿主作用域）。'),
      nextStep: t('请打开本机完整工作台查看，或在当前宿主重新发起会话绑定。'),
      action: { label: t('打开本机工作台'), id: 'open-console' },
      detailCode: normCode || 'HTTP_403'
    };
  }
  if (normCode === 'invalid-cwd') {
    return {
      title: t('工作目录无效或不存在'),
      cause: t('填写的工作目录无效或不存在，无法访问。'),
      nextStep: t('请检查目录路径，或点击「选择文件夹」重新指定项目目录。'),
      action: { label: t('修改目录'), id: 'focus-cwd' },
      detailCode: normCode
    };
  }
  if (normCode === 'cwd-required') {
    return {
      title: t('缺少工作目录'),
      cause: t('尚未指定任务要运行的项目目录，请填写有效的工作目录。'),
      nextStep: t('请选择一个最近项目或点击「选择文件夹」填入路径。'),
      action: { label: t('选择目录'), id: 'focus-cwd' },
      detailCode: normCode
    };
  }
  if (normCode === 'backend-disabled') {
    return {
      title: t('所选后端已停用'),
      cause: t('当前选中的执行后端在设置中处于停用状态。'),
      nextStep: t('请改选其他已就绪后端，或到设置页启用该后端后再试。'),
      action: { label: t('前往设置'), id: 'open-settings' },
      detailCode: normCode
    };
  }
  if (normCode === 'backend-unavailable') {
    return {
      title: t('所选后端暂不可用'),
      cause: t('未检测到该后端的可执行环境，或探测未通过。'),
      nextStep: t('请改选其他已就绪后端，或在设置页检查安装状态并重新探测。'),
      action: { label: t('前往设置'), id: 'open-settings' },
      detailCode: normCode
    };
  }
  if (normCode === 'invalid-host-kind') {
    return {
      title: t('归属平台参数无效'),
      cause: t('所选归属平台参数无效或不受支持。'),
      nextStep: t('请重新选择归属平台后再派发。'),
      action: { label: t('重试'), id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode === 'concurrent-source-writer') {
    return {
      title: t('目录已有写入任务运行中'),
      cause: t('同一个文件夹里已经有写任务在跑，为避免文件冲突已阻止直接写入。'),
      nextStep: t('请等它结束，或勾选「独立工作区」在独立副本中执行。'),
      action: { label: t('重试'), id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode === 'unsupported-permission') {
    return {
      title: t('后端不支持这项权限'),
      cause: t('当前所选后端不支持这项权限档位（或超出权限上限）。'),
      nextStep: t('请改选列表中的其他权限档位后重试。'),
      action: { label: t('重试'), id: 'retry' },
      detailCode: normCode
    };
  }
  const formError = FORM_ERRORS.get(normCode);
  if (formError) {
    const [title, cause, nextStep] = formError();
    const action = normCode === 'template-no-reviewer'
      ? { label: t('前往设置'), id: 'open-settings' } : { label: t('重试'), id: 'retry' };
    const useMessage = normCode === 'template-invalid' || normCode === 'verify-invalid-input';
    return { title, cause: (useMessage && detail) || cause, nextStep, action, detailCode: normCode };
  }
  if (normCode.startsWith('worktree-')) {
    return {
      title: t('没能建立独立工作区'),
      cause: detail || t('目标目录可能不是有效的 Git 仓库，或存在未初始化状态。'),
      nextStep: t('请确认目录已初始化 Git，或取消勾选隔离后重试。'),
      action: { label: t('重试'), id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode === 'outcome-unknown') {
    return {
      title: t('派发结果待确认'),
      cause: detail || t('服务端未返回完整确认，任务可能已经创建。'),
      nextStep: t('请先检查会话列表确认是否已创建，避免重复派发。'),
      action: { label: t('刷新列表'), id: 'refresh' },
      detailCode: normCode
    };
  }
  if (kind === 'disconnect' || normCode === 'network' || /failed to fetch|network error|disconnect|econn|timed? ?out|超时|断开|中断/i.test(normMsg)) {
    return {
      title: t('与本机服务连接中断'),
      cause: t('本机守护进程可能正在重启、休眠，或连接暂时断开。'),
      nextStep: t('系统会自动尝试重连；若持续未恢复，请重新打开工作台。'),
      action: { label: t('重试'), id: 'retry' },
      detailCode: normCode || 'NETWORK_ERROR'
    };
  }
  if (kind === 'session-detail') {
    return {
      title: t('会话详情加载失败'),
      cause: detail || t('读取该会话的记录与日志时发生异常。'),
      nextStep: t('可点击重试重新拉取；若持续失败，请确认本机服务正常运行。'),
      action: { label: t('重试加载'), id: 'retry' },
      detailCode: normCode || (normStatus ? `HTTP_${normStatus}` : 'SESSION_DETAIL_ERROR')
    };
  }
  return {
    title: t('操作暂时未完成'),
    cause: detail || t('发生未预期的异常。'),
    nextStep: t('请稍后重试；若反复出现，可结合错误码在设置页排查。'),
    action: { label: t('重试'), id: 'retry' },
    detailCode: normCode || (normStatus ? `HTTP_${normStatus}` : 'UNKNOWN_ERROR')
  };
}

export function healthLabels(backend, settings, probe, permissions) {
  const global = settings?.global || {};
  const policy = settings?.platforms?.[backend] || {};
  const rank = value => permissions.findIndex(p => p.value === value);
  const valid = (value, fallback) => (rank(value) >= 0 ? value : fallback);
  const clamp = (a, b) => {
    const value = rank(a) <= rank(b) ? a : b;
    return backend === 'codex' && value === 'workspace-write' ? 'read-only' : value;
  };
  const title = value => permissions.find(p => p.value === value)?.title || value;
  const limit = valid(global.permissionCeiling, 'full-access');
  const platform = valid(policy.permissionCeiling, 'full-access');
  const ceiling = clamp(limit, platform);
  const effective = clamp(valid(policy.defaultPermission || global.defaultPermission, 'workspace-exec'), ceiling);
  const protocol = {
    claude: 'CLI stream-json',
    codex: policy.experimentalAppServer || policy.transport === 'app-server' ? 'App Server' : 'CLI exec',
    agy: 'stream-json',
    'gemini-desktop': describeGeminiDriver(probe).short
  }[backend];
  return [t`上限 ${title(ceiling)} · 默认 ${title(effective)}`, rank(limit) < rank(platform) && t('受全局上限限制'), protocol].filter(Boolean);
}

export function appBaseName(rawPath, fallback = 'Gemini.app') {
  const cleaned = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return fallback;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : fallback;
}

function translateCheckDetail(key, c, ok, extra = {}) {
  const raw = String(c?.error || c?.reason || c?.tz || '').trim();
  if (key === 'clashTun') {
    const prefix = extra.prefix || '';
    if (ok) return prefix ? t`已匹配 ${prefix}* 网段` : (raw || t('代理网卡正常'));
    return raw || (prefix ? t`未匹配 ${prefix}* 网段` : t('未检测到代理虚拟网卡'));
  }
  if (key === 'aiTz') {
    if (ok) return c?.tz ? String(c.tz).trim() : (raw || t('已配置'));
    return raw || t('未读取到有效时区');
  }
  if (key === 'nativeBinary') {
    if (raw) {
      return raw.replace(/stamp-verified/gi, t('签名校验通过'));
    }
    return ok ? t('已就绪') : (c ? t('组件异常') : t('待检测'));
  }
  if (key === 'accessibility') {
    if (ok) return t('已授权');
    if (c?.timedOut || c?.windowTimedOut) return t('电脑太忙，这次没来得及检测');
    if (c?.axTrusted === false) return t('未授予系统辅助功能权限');
    return raw || (c ? t('看不到 Gemini 主窗口') : t('待检测'));
  }
  if (key === 'launcher') {
    if (ok) return raw || t('已安装');
    return raw || (c ? t('未检测到应用') : t('待检测'));
  }
  return raw || (ok ? t('通过') : c ? t('异常') : t('待检测'));
}

function checkActionHint(key, c, ok) {
  if (ok || !c) return '';
  if (key === 'clashTun') return t('请检查代理工具的 TUN 虚拟网卡是否已开启');
  if (key === 'aiTz') return t('请确认时区配置文件存在且包含有效时区');
  if (key === 'launcher') return t('请确认目标应用已安装并可正常启动');
  if (key === 'nativeBinary') return t('请重新安装或修复原生桌面辅助组件');
  if (key === 'accessibility') {
    if (c.timedOut || c.windowTimedOut) return t('不影响派任务，过一会儿重新探测即可');
    if (c.axTrusted === false) {
      const target = typeof c.targetName === 'string' && c.targetName.trim() ? c.targetName.trim() : 'node';
      if (c.staleToggle === true) {
        return t`点击「前往授权」打开系统设置；若 ${target} 开关已打开但仍未生效，请先选中它点 − 删除，再重新启用`;
      }
      return target === 'node'
        ? t('点击「前往授权」，在系统设置的「隐私与安全性 → 辅助功能」中打开 node（Tensa 的后台进程）的开关')
        : t`点击「前往授权」，在系统设置的「隐私与安全性 → 辅助功能」中打开 ${target} 的开关`;
    }
    return t('权限没问题。打开 Gemini，点一下它的主窗口，再重新探测');
  }
  return '';
}

export function geminiChecks(probe, connection = probe?.checks?.macAgentHost && localToolsState(probe.checks.macAgentHost)) {
  if (!probe?.checks && !probe?.warnings?.length && !connection) return null;
  const checks = probe?.checks || {};
  const specs = [];
  if (checks.clashTun?.skipped !== true) {
    const prefix = String(checks.clashTun?.prefix || '').trim();
    specs.push(['clashTun', t('虚拟网卡代理'), { prefix, meta: prefix ? `${prefix}*` : '' }]);
  }
  if (checks.aiTz?.skipped !== true) {
    const tzFile = String(checks.aiTz?.timezoneFile || '').trim();
    specs.push(['aiTz', t('时区配置'), { meta: tzFile }]);
  }
  specs.push(
    ['launcher', appBaseName(checks.launcher?.launcherAppPath, 'Gemini.app'), { meta: String(checks.launcher?.launcherAppPath || '').trim() }],
    ['nativeBinary', t('原生桌面辅助组件'), {}],
    ['accessibility', t('辅助功能权限'), {}]
  );
  const items = (probe?.checks ? specs : []).map(([key, label, extra]) => {
    const c = checks[key];
    const ok = !!c?.ok && !(key === 'accessibility' && (c.axTrusted === false || c.windowTimedOut ||
      (c.appRunning !== false && (c.windowReachable === false || c.observerCapable === false))));
    const tone = ok ? 'ok' : (c?.timedOut || (key === 'accessibility' && c?.windowTimedOut)) ? 'warn' : (c ? 'danger' : 'muted');
    return {
      key,
      label,
      ok,
      tone,
      detail: translateCheckDetail(key, c, ok, extra),
      meta: extra?.meta || '',
      hint: checkActionHint(key, c, ok),
      ...(key === 'accessibility' && c?.axTrusted === false ? { action: 'gemini-access' } : {})
    };
  });
  if (connection) {
    items.push({
      key: 'macAgentHost', label: t('本机工具'), ok: connection.state === 'ready',
      tone: connection.tone, detail: connection.label, action: connection.action
    });
  }
  const warnings = probe?.warnings || [];
  const passed = items.filter(it => it.ok).length;
  return { items, warnings, passed, open: passed < items.length || warnings.length > 0 };
}

export function storageSegments(input = {}) {
  const totals = input || {};
  const coreBytes = totals.dbBytes == null && totals.walBytes == null
    ? null
    : (totals.dbBytes || 0) + (totals.walBytes || 0);
  return [
    [t('SQLite 核心'), coreBytes, 'var(--asub-storage-1, #528bc9)'],
    [t('日常滚动备份'), totals.dailyBackupBytes, 'var(--asub-storage-2, #389785)'],
    [t('升级前的旧备份和残留文件'), totals.reclaimableBackupsBytes ?? totals.migrationBackupBytes, 'var(--asub-storage-3, #cb903c)'],
    [t.in('磁盘清理', '独立工作区'), totals.worktreesBytes, 'var(--asub-storage-4, #788394)']
  ];
}

export const needsForce = row => ['dirty', 'pending_review'].includes(row.state);
export const selectable = row => row.deletable !== false && !['active', 'isolated'].includes(row.state);
export const safeItem = row => selectable(row) && (String(row.id || '').startsWith('bk:') || ['clean', 'orphan'].includes(row.state));
export const stateLabels = {
  get active() { return t('运行中'); },
  get isolated() { return t('槽位隔离'); },
  get dirty() { return t('有未合并改动'); },
  get pending_review() { return t('待审阅'); },
  get clean() { return t('可清理'); },
  get orphan() { return t('孤儿'); },
  get migration_db() { return t('迁移备份'); },
  get install_dir() { return t('安装备份'); },
  get orphan_wal_shm() { return t('孤儿副文件'); }
};

export function storageDetail(row) {
  const d = row.dirtySummary;
  return [row.repoName, row.branch, fmtBytes(row.bytes),
    row.mtimeMs && new Date(row.mtimeMs).toLocaleString(getUiLocale().locale),
    d?.modified && t`${d.modified} 修改`, d?.untracked && t`${d.untracked} 未跟踪`,
    d?.unmergedCommits && t`${d.unmergedCommits} 未合并提交`,
    row.blockedReason && t.group('storageReason', row.blockedReason)].filter(Boolean).join(' · ');
}
