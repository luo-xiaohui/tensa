export const STORAGE_METHODS = ['storage.inventory', 'storage.cleanupWorktrees', 'storage.cleanupBackups'];
export const UPGRADE_NOTICE = '当前运行的守护进程尚未支持手动清理，请先完成安全升级';
export const supportsStorage = store => STORAGE_METHODS.every(method => store.supportsMethod?.(method) === true);

export function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '待盘点';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return Number(bytes.toFixed(1)) + ' ' + units[i];
}

export function cooldownLabel(health, now) {
  const seconds = Math.ceil((health.resetAtMs - now) / 1000);
  const remaining = seconds > 0 ? ' · 剩余 ' + Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : '';
  return '预计 ' + (health.resetLabel || '稍后') + ' 恢复' + remaining;
}

function macAgentHostChipLabel(hostInfo) {
  if (!hostInfo || typeof hostInfo !== 'object') return '';
  if (!hostInfo.ok || hostInfo.mode === 'unavailable') return '主机离线';
  if (hostInfo.mode === 'builtin') {
    return hostInfo.armed === false ? '主机未连接' : '内置主机';
  }
  if (hostInfo.mode === 'external') {
    return hostInfo.fallbackReason ? '外部回退' : '外部主机';
  }
  return '主机离线';
}

export function formatMacAgentHostSummary(hostInfo) {
  if (!hostInfo || typeof hostInfo !== 'object') return '未检测';
  const parts = [];
  if (!hostInfo.ok || hostInfo.mode === 'unavailable') {
    parts.push('主机离线');
  } else if (hostInfo.mode === 'builtin') {
    parts.push('内置主机');
  } else if (hostInfo.mode === 'external') {
    parts.push(hostInfo.fallbackReason ? '外部回退' : '外部主机');
  } else {
    parts.push('主机离线');
  }

  const portNum = Number(hostInfo.port);
  if (Number.isInteger(portNum) && portNum > 0) {
    if (hostInfo.portMode === 'fixed') parts.push(`固定端口 ${portNum}`);
    else if (hostInfo.portMode === 'dynamic') parts.push(`动态端口 ${portNum}`);
    else parts.push(`端口 ${portNum}`);
  } else if (hostInfo.mode === 'builtin' && (hostInfo.portMode === 'fixed' || hostInfo.portMode === 'dynamic')) {
    parts.push(hostInfo.portMode === 'fixed' ? '固定端口' : '动态端口');
  }

  if (hostInfo.mode === 'builtin') {
    parts.push(hostInfo.armed === true ? '已连接桥接' : '未连接桥接');
  } else if (typeof hostInfo.armed === 'boolean') {
    parts.push(hostInfo.armed ? '已连接' : '未连接');
  }

  if (hostInfo.persistenceMode === 'conditional-keepalive') {
    parts.push(hostInfo.upgradeReady === false ? '有进行中任务 · 暂缓热升级' : '常驻中 · 可热升级');
  } else if (hostInfo.persistenceMode === 'on-demand') {
    parts.push('按需模式');
  } else if (hostInfo.upgradeReady === false) {
    parts.push('有进行中任务 · 暂缓热升级');
  }

  if (hostInfo.activeSessions != null || hostInfo.activeRuns != null) {
    const sessions = Math.max(0, Number(hostInfo.activeSessions) || 0);
    const runs = Math.max(0, Number(hostInfo.activeRuns) || 0);
    parts.push(`活跃会话 ${sessions}`);
    parts.push(`活跃任务 ${runs}`);
  }

  if (!hostInfo.ok && typeof hostInfo.error === 'string' && hostInfo.error.trim()) {
    parts.push(hostInfo.error.trim());
  }

  return parts.join(' · ');
}

export function formatMacAgentHostDetails(hostInfo) {
  if (!hostInfo || typeof hostInfo !== 'object') {
    return {
      ok: false,
      tone: 'muted',
      statusLabel: '未检测',
      bridgeLabel: '',
      summary: '未检测',
      kpis: [],
      techItems: [],
      error: ''
    };
  }
  const isOffline = !hostInfo.ok || hostInfo.mode === 'unavailable';
  const isBuiltin = !isOffline && hostInfo.mode === 'builtin';
  const isExternal = !isOffline && hostInfo.mode === 'external';
  const statusLabel = isOffline
    ? '主机离线'
    : isBuiltin
      ? '内置主机在线'
      : isExternal
        ? (hostInfo.fallbackReason ? '外部回退在线' : '外部主机在线')
        : '主机离线';
  const bridgeLabel = isBuiltin
    ? (hostInfo.armed === true ? '已连接桥接' : '未连接桥接')
    : (typeof hostInfo.armed === 'boolean' ? (hostInfo.armed ? '已连接' : '未连接') : '');
  const tone = isOffline
    ? 'danger'
    : (isBuiltin && hostInfo.armed === false) || (isExternal && Boolean(hostInfo.fallbackReason))
      ? 'warn'
      : 'ok';
  const error = !hostInfo.ok && typeof hostInfo.error === 'string' ? hostInfo.error.trim() : '';
  const summaryParts = [statusLabel, bridgeLabel].filter(Boolean);
  if (error) summaryParts.push(error);
  const summary = summaryParts.join(' · ') || '未检测';

  const kpis = [];
  if (hostInfo.activeSessions != null || hostInfo.activeRuns != null) {
    kpis.push(
      { key: 'activeSessions', label: '活跃会话', value: Math.max(0, Number(hostInfo.activeSessions) || 0) },
      { key: 'activeRuns', label: '活跃任务', value: Math.max(0, Number(hostInfo.activeRuns) || 0) }
    );
  }

  const techItems = [];
  const portNum = Number(hostInfo.port);
  if (Number.isInteger(portNum) && portNum > 0) {
    const portText = hostInfo.portMode === 'fixed'
      ? `固定端口 ${portNum}`
      : hostInfo.portMode === 'dynamic'
        ? `动态端口 ${portNum}`
        : `端口 ${portNum}`;
    techItems.push({ key: 'port', label: '监听端口', value: portText });
  } else if (isBuiltin && (hostInfo.portMode === 'fixed' || hostInfo.portMode === 'dynamic')) {
    techItems.push({ key: 'port', label: '监听端口', value: hostInfo.portMode === 'fixed' ? '固定端口' : '动态端口' });
  }
  if (hostInfo.persistenceMode === 'conditional-keepalive') {
    techItems.push({
      key: 'persistence',
      label: '常驻策略',
      value: hostInfo.upgradeReady === false ? '有进行中任务 · 暂缓热升级' : '常驻中 · 可热升级'
    });
  } else if (hostInfo.persistenceMode === 'on-demand') {
    techItems.push({ key: 'persistence', label: '常驻策略', value: '按需模式' });
  } else if (hostInfo.upgradeReady === false) {
    techItems.push({ key: 'persistence', label: '常驻策略', value: '有进行中任务 · 暂缓热升级' });
  }
  if (typeof hostInfo.bridgePath === 'string' && hostInfo.bridgePath.trim()) {
    techItems.push({ key: 'bridgePath', label: '桥接路径', value: hostInfo.bridgePath.trim() });
  } else if (typeof hostInfo.connectorId === 'string' && hostInfo.connectorId.trim()) {
    techItems.push({ key: 'connectorId', label: '连接器标识', value: hostInfo.connectorId.trim() });
  }
  if (typeof hostInfo.fallbackReason === 'string' && hostInfo.fallbackReason.trim()) {
    techItems.push({ key: 'fallbackReason', label: '回退原因', value: hostInfo.fallbackReason.trim() });
  }

  return {
    ok: !isOffline && (isBuiltin ? hostInfo.armed !== false : true),
    tone,
    statusLabel,
    bridgeLabel,
    summary,
    kpis,
    techItems,
    error
  };
}

export function describeGeminiDriver(policyDriver, probe) {
  const policy = String(policyDriver || 'auto').trim().toLowerCase() || 'auto';
  const rawActive = String(probe?.activeDriver || probe?.driver || probe?.effectiveDriver || '').trim().toLowerCase();
  const cuaActive = probe?.checks?.cuaOptional?.active === true;
  const cuaFailed = probe?.checks?.cuaCompat?.ok === false || probe?.checks?.cuaDaemon?.ok === false;
  if (policy === 'native') {
    return { short: '原生驱动', long: '驱动 Native', tone: 'ok' };
  }
  if (policy === 'cua') {
    return {
      short: 'CUA',
      long: cuaFailed ? '驱动 CUA（当前探测异常）' : '驱动 CUA',
      tone: cuaFailed ? 'warn' : 'ok'
    };
  }
  if (rawActive === 'hybrid' || cuaActive) {
    return {
      short: '混合（Native+CUA）',
      long: '驱动 auto → 混合（Native 优先 + CUA 可选辅助）',
      tone: 'ok'
    };
  }
  if (rawActive === 'cua') {
    return {
      short: 'CUA',
      long: '驱动 auto → CUA（已回退）',
      tone: 'warn'
    };
  }
  if (rawActive === 'native' || (probe && typeof probe === 'object' && probe.checks)) {
    return {
      short: '原生驱动',
      long: '驱动 auto → 原生驱动',
      tone: 'ok'
    };
  }
  if (probe && typeof probe === 'object' && probe.available === true) {
    return {
      short: '自动（原生优先）',
      long: '驱动 auto（原生优先）',
      tone: 'ok'
    };
  }
  return {
    short: '自动（未探测）',
    long: '驱动 auto（原生优先）',
    tone: 'neutral'
  };
}

export function describeRecoverableError({ kind = '', status = 0, code = '', message = '' } = {}) {
  const normCode = typeof code === 'string' ? code.trim() : '';
  const normMsg = typeof message === 'string' ? message.trim() : '';
  const normStatus = Number(status) || 0;

  if (normCode === 'composer-cleanup-required' || /composer-cleanup-required/i.test(normMsg)) {
    return {
      title: '输入框有残留草稿',
      cause: '目标应用的输入框仍有上次未发出的残留内容，为避免串话已暂停发送。',
      nextStep: '请先在目标应用中清空或提交残留草稿，再回到此处重试。',
      action: { label: '重试', id: 'retry' },
      detailCode: 'composer-cleanup-required'
    };
  }
  if (normStatus === 401 || normCode === 'unauthorized' || kind === 'auth-401') {
    return {
      title: '登录凭证已失效',
      cause: '本机工作台的临时认证令牌已过期或已重置，实时同步已暂停。',
      nextStep: '请按 ⌘ 空格搜索「Tensa」重新打开工作台，即可恢复同步。',
      action: { label: '重新打开工作台', id: 'reopen' },
      detailCode: normCode || 'HTTP_401'
    };
  }
  if (normStatus === 403 || normCode === 'denied' || normCode === 'host-scope-denied' || kind === 'auth-403') {
    return {
      title: '当前宿主无访问权限',
      cause: '服务端拒绝了本次访问（权限不足或超出当前宿主作用域）。',
      nextStep: '请打开本机完整工作台查看，或在当前宿主重新发起会话绑定。',
      action: { label: '打开本机工作台', id: 'open-console' },
      detailCode: normCode || 'HTTP_403'
    };
  }
  if (normCode === 'invalid-cwd') {
    return {
      title: '工作目录无效或不存在',
      cause: '填写的工作目录无效或不存在，无法访问。',
      nextStep: '请检查目录路径，或点击「选择文件夹」重新指定项目目录。',
      action: { label: '修改目录', id: 'focus-cwd' },
      detailCode: normCode
    };
  }
  if (normCode === 'cwd-required') {
    return {
      title: '缺少工作目录',
      cause: '尚未指定任务要运行的项目目录，请填写有效的工作目录。',
      nextStep: '请选择一个最近项目或点击「选择文件夹」填入路径。',
      action: { label: '选择目录', id: 'focus-cwd' },
      detailCode: normCode
    };
  }
  if (normCode === 'backend-disabled') {
    return {
      title: '所选后端已停用',
      cause: '当前选中的执行后端在设置中处于停用状态。',
      nextStep: '请改选其他已就绪后端，或到设置页启用该后端后再试。',
      action: { label: '前往设置', id: 'open-settings' },
      detailCode: normCode
    };
  }
  if (normCode === 'backend-unavailable') {
    return {
      title: '所选后端暂不可用',
      cause: '未检测到该后端的可执行环境，或探测未通过。',
      nextStep: '请改选其他已就绪后端，或在设置页检查安装状态并重新探测。',
      action: { label: '前往设置', id: 'open-settings' },
      detailCode: normCode
    };
  }
  if (normCode === 'invalid-host-kind') {
    return {
      title: '归属平台参数无效',
      cause: '所选归属平台参数无效或不受支持。',
      nextStep: '请重新选择归属平台后再派发。',
      action: { label: '重试', id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode === 'concurrent-source-writer') {
    return {
      title: '目录已有写入任务运行中',
      cause: '同一工作目录当前已有并发写入任务，为避免文件冲突已阻止直接写入。',
      nextStep: '请稍后重试，或勾选「Git Worktree 隔离」在独立副本中执行。',
      action: { label: '重试', id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode === 'unsupported-permission') {
    return {
      title: '后端不支持这项权限',
      cause: '当前所选后端不支持这项权限档位（或超出权限上限）。',
      nextStep: '请改选列表中的其他权限档位后重试。',
      action: { label: '重试', id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode.startsWith('worktree-')) {
    return {
      title: 'Git Worktree 隔离准备失败',
      cause: normMsg || '目标目录可能不是有效的 Git 仓库，或存在未初始化状态。',
      nextStep: '请确认目录已初始化 Git，或取消勾选隔离后重试。',
      action: { label: '重试', id: 'retry' },
      detailCode: normCode
    };
  }
  if (normCode === 'outcome-unknown') {
    return {
      title: '派发结果待确认',
      cause: normMsg || '服务端未返回完整确认，任务可能已经创建。',
      nextStep: '请先检查会话列表确认是否已创建，避免重复派发。',
      action: { label: '刷新列表', id: 'refresh' },
      detailCode: normCode
    };
  }
  if (kind === 'disconnect' || normCode === 'network' || /failed to fetch|network error|disconnect|econn|timed? ?out|超时|断开|中断/i.test(normMsg)) {
    return {
      title: '与本机服务连接中断',
      cause: '本机守护进程可能正在重启、休眠，或连接暂时断开。',
      nextStep: '系统会自动尝试重连；若持续未恢复，请重新打开工作台。',
      action: { label: '重试', id: 'retry' },
      detailCode: normCode || 'NETWORK_ERROR'
    };
  }
  if (kind === 'session-detail') {
    return {
      title: '会话详情加载失败',
      cause: normMsg || '读取该会话的记录与日志时发生异常。',
      nextStep: '可点击重试重新拉取；若持续失败，请确认本机服务正常运行。',
      action: { label: '重试加载', id: 'retry' },
      detailCode: normCode || (normStatus ? `HTTP_${normStatus}` : 'SESSION_DETAIL_ERROR')
    };
  }
  return {
    title: '操作暂时未完成',
    cause: normMsg || '发生未预期的异常。',
    nextStep: '请稍后重试；若反复出现，可结合错误码在设置页排查。',
    action: { label: '重试', id: 'retry' },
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
    agy: (policy.transport === 'acp' ? 'ACP' : 'stream-json') +
      (probe?.acp?.available == null ? '' : probe.acp.available ? ' · ACP 可用' : ' · ACP 不可用'),
    'gemini-desktop': describeGeminiDriver(policy.desktopDriver, probe).short
  }[backend];
  const hostChip = backend === 'gemini-desktop' && probe?.checks?.macAgentHost
    ? macAgentHostChipLabel(probe.checks.macAgentHost)
    : '';
  return ['上限 ' + title(ceiling) + ' · 默认 ' + title(effective), rank(limit) < rank(platform) && '受全局上限限制', protocol, hostChip].filter(Boolean);
}

function formatCuaVersion(ver) {
  if (!ver) return '';
  const s = String(ver).trim();
  return s ? (/^v/i.test(s) ? s : `v${s}`) : '';
}

function formatCuaFailureDetail(cuaCompat) {
  const firstErr = Array.isArray(cuaCompat?.errors) && cuaCompat.errors.find(e => typeof e === 'string' && e.trim());
  if (firstErr) return firstErr.trim();
  if (cuaCompat?.daemon === 'offline') return '守护进程未运行';
  if (cuaCompat?.daemon === 'unhealthy') return '守护进程异常';
  if (cuaCompat?.accessibility === 'fail' || cuaCompat?.axCapability === 'fail') return '缺少辅助功能权限';
  if (cuaCompat?.windowServer === 'fail') return '窗口服务不可用';
  if (cuaCompat?.state === 'incompatible') return '接口契约不兼容';
  if (cuaCompat?.state === 'unavailable') return '不可用';
  return '异常';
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
    if (ok) return prefix ? `已匹配 ${prefix}* 网段` : (raw || '代理网卡正常');
    return raw || (prefix ? `未匹配 ${prefix}* 网段` : '未检测到代理虚拟网卡');
  }
  if (key === 'aiTz') {
    if (ok) return c?.tz ? String(c.tz).trim() : (raw || '已配置');
    return raw || '未读取到有效时区';
  }
  if (key === 'nativeBinary') {
    if (raw) {
      return raw.replace(/stamp-verified/gi, '签名校验通过');
    }
    return ok ? '已就绪' : (c ? '组件异常' : '待检测');
  }
  if (key === 'accessibility') {
    if (ok) return '已授权';
    if (c?.timedOut) return '电脑太忙，这次没来得及检测';
    if (c?.axTrusted === false) return '未授予系统辅助功能权限';
    return raw || (c ? '窗口监听异常' : '待检测');
  }
  if (key === 'launcher') {
    if (ok) return raw || '已安装';
    return raw || (c ? '未检测到应用' : '待检测');
  }
  return raw || (ok ? '通过' : c ? '异常' : '待检测');
}

function checkActionHint(key, c, ok) {
  if (ok || !c) return '';
  if (key === 'clashTun') return '请检查代理工具的 TUN 虚拟网卡是否已开启';
  if (key === 'aiTz') return '请确认时区配置文件存在且包含有效时区';
  if (key === 'launcher') return '请确认目标应用已安装并可正常启动';
  if (key === 'nativeBinary') return '请重新安装或修复原生桌面辅助组件';
  if (key === 'accessibility') {
    if (c.timedOut) return '不影响派任务，过一会儿重新探测即可';
    return c.axTrusted === false
      ? '请在「系统设置 → 隐私与安全性 → 辅助功能」中打开 node（Tensa 的后台进程）的开关'
      : '请确认目标应用窗口已打开并重新探测';
  }
  return '';
}

export function geminiChecks(probe) {
  if (!probe?.checks && !probe?.warnings?.length) return null;
  const checks = probe.checks || {};
  const specs = [];
  if (checks.clashTun?.skipped !== true) {
    const prefix = String(checks.clashTun?.prefix || '').trim();
    specs.push(['clashTun', '虚拟网卡代理', { prefix, meta: prefix ? `${prefix}*` : '' }]);
  }
  if (checks.aiTz?.skipped !== true) {
    const tzFile = String(checks.aiTz?.timezoneFile || '').trim();
    specs.push(['aiTz', '时区配置', { meta: tzFile }]);
  }
  specs.push(
    ['launcher', appBaseName(checks.launcher?.launcherAppPath, 'Gemini.app'), { meta: String(checks.launcher?.launcherAppPath || '').trim() }],
    ['nativeBinary', '原生桌面辅助组件', {}],
    ['accessibility', '辅助功能权限', {}]
  );
  const items = specs.map(([key, label, extra]) => {
    const c = checks[key];
    const ok = !!c?.ok && !(key === 'accessibility' && (c.axTrusted === false || c.windowTimedOut ||
      (c.appRunning !== false && (c.windowReachable === false || c.observerCapable === false))));
    const tone = ok ? 'ok' : c?.timedOut ? 'warn' : (c ? 'danger' : 'muted');
    return {
      key,
      label,
      ok,
      tone,
      detail: translateCheckDetail(key, c, ok, extra),
      meta: extra?.meta || '',
      hint: checkActionHint(key, c, ok)
    };
  });
  const cuaCompat = probe.checks?.cuaCompat;
  const cuaDaemon = probe.checks?.cuaDaemon;
  const cuaOptional = probe.checks?.cuaOptional;
  if (cuaOptional && cuaOptional.active !== true) {
    const detail = cuaOptional.installed === false
      ? '未安装 · 原生驱动已完整就绪（极长历史会话定位可由 CUA 辅助）'
      : `已安装未启用${cuaOptional.reason ? `（${cuaOptional.reason}）` : ''} · 原生驱动已完整就绪（极长历史会话定位可由 CUA 辅助）`;
    items.push({
      key: 'cuaOptional',
      label: 'CUA 驱动（可选）',
      ok: true,
      tone: 'muted',
      detail,
      meta: '',
      hint: ''
    });
  } else if (cuaCompat) {
    const ok = cuaCompat.ok === true;
    let detail;
    if (ok) {
      const parts = [formatCuaVersion(cuaCompat.version) || '通过'];
      if (cuaCompat.versionMismatch) {
        const daemonVer = formatCuaVersion(cuaCompat.daemonVersion);
        parts.push(daemonVer ? `守护进程 ${daemonVer} 不一致` : '守护进程版本不一致');
      }
      if (Array.isArray(cuaCompat.deprecatedTools) && cuaCompat.deprecatedTools.length > 0) {
        parts.push(`已弃用：${cuaCompat.deprecatedTools.join(', ')}`);
      }
      detail = parts.join(' · ');
    } else {
      detail = formatCuaFailureDetail(cuaCompat);
    }
    items.push({
      key: 'cuaDriver',
      label: 'CUA 驱动',
      ok,
      tone: ok ? (cuaCompat.versionMismatch ? 'warn' : 'ok') : 'danger',
      detail,
      meta: '',
      hint: ok ? '' : '如需使用 CUA 驱动，请启动或升级 CUA 服务'
    });
  } else if (cuaDaemon) {
    const ok = !!cuaDaemon.ok;
    items.push({
      key: 'cuaDriver',
      label: 'CUA 驱动',
      ok,
      tone: ok ? 'ok' : 'danger',
      detail: ok ? '通过' : (cuaDaemon.error || '异常'),
      meta: '',
      hint: ok ? '' : '请确认 CUA 守护进程已启动'
    });
  }
  const macHost = probe.checks?.macAgentHost;
  if (macHost && typeof macHost === 'object') {
    const hostDetails = formatMacAgentHostDetails(macHost);
    const ok = Boolean(macHost.ok) && (macHost.mode !== 'builtin' || macHost.armed !== false);
    items.push({
      key: 'macAgentHost',
      label: 'MCP 主机',
      ok,
      tone: hostDetails.tone,
      detail: hostDetails.summary,
      meta: '',
      hint: ok ? '' : (macHost.mode === 'builtin' && macHost.armed === false
        ? '请在下方 Gemini 的「高级 → Gemini.app MCP 扩展接入配置」里完成桥接验证'
        : '请检查本机 MCP 主机状态并重新探测')
    });
  }
  const warnings = probe.warnings || [];
  const passed = items.filter(it => it.ok).length;
  return { items, warnings, passed, open: passed < items.length || warnings.length > 0 };
}

export function storageSegments(t = {}) {
  const totals = t || {};
  const coreBytes = totals.dbBytes == null && totals.walBytes == null
    ? null
    : (totals.dbBytes || 0) + (totals.walBytes || 0);
  return [
    ['SQLite 核心', coreBytes, 'var(--asub-storage-1, #528bc9)'],
    ['日常滚动备份', totals.dailyBackupBytes, 'var(--asub-storage-2, #389785)'],
    ['历史迁移备份与孤儿副文件', totals.reclaimableBackupsBytes ?? totals.migrationBackupBytes, 'var(--asub-storage-3, #cb903c)'],
    ['Worktrees', totals.worktreesBytes, 'var(--asub-storage-4, #8975cb)']
  ];
}

export const needsForce = row => ['dirty', 'pending_review'].includes(row.state);
export const selectable = row => row.deletable !== false && !['active', 'isolated'].includes(row.state);
export const safeItem = row => selectable(row) && (String(row.id || '').startsWith('bk:') || ['clean', 'orphan'].includes(row.state));
export const stateLabels = {
  active: '运行中', isolated: '槽位隔离', dirty: '有未合并改动', pending_review: '待审阅', clean: '可清理', orphan: '孤儿',
  migration_db: '迁移备份', install_dir: '安装备份', orphan_wal_shm: '孤儿副文件'
};

export function storageDetail(row) {
  const d = row.dirtySummary;
  return [row.repoName, row.branch, fmtBytes(row.bytes),
    row.mtimeMs && new Date(row.mtimeMs).toLocaleString('zh-CN'),
    d?.modified && d.modified + ' 修改', d?.untracked && d.untracked + ' 未跟踪',
    d?.unmergedCommits && d.unmergedCommits + ' 未合并提交', row.blockedReason].filter(Boolean).join(' · ');
}

export function resultSummary(result = {}) {
  const { freedBytesTotal, skipped = [], failed = [] } = result || {};
  return ['已释放 ' + fmtBytes(freedBytesTotal), '跳过 ' + skipped.length + ' 项', '失败 ' + failed.length + ' 项',
    ...[...skipped, ...failed].map(e => [e.id, e.message || e.code].filter(Boolean).join(' '))].join(' · ');
}
