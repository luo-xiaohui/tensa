import { NON_MAC_SUPPORTED_SCOPE } from '../shared/constants.mjs';
import { PLUGIN_VERSION } from '../shared/release.mjs';

export function shouldUseColor({
  env = process.env,
  isTTY = Boolean(process.stdout?.isTTY),
  color
} = {}) {
  if (!isTTY || color === false) return false;
  if (env && Object.prototype.hasOwnProperty.call(env, 'NO_COLOR')) {
    return false;
  }
  return Boolean(isTTY);
}

function createPalette(opts = {}) {
  const enabled = shouldUseColor(opts);
  const wrap = (code, text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    enabled,
    bold: text => wrap('1', text),
    dim: text => wrap('2', text),
    green: text => wrap('32', text),
    yellow: text => wrap('33', text),
    red: text => wrap('31', text),
    cyan: text => wrap('36', text)
  };
}

function formatAccessibilityWarningBlock(warning, p) {
  if (!warning) return [];
  return [
    '',
    p.yellow(p.bold('! macOS 辅助功能权限刷新指引（1 步完成）')),
    `  ${p.yellow(warning)}`
  ];
}

function statusBadge(status, p) {
  switch (status) {
    case 'ok':
    case 'healthy':
      return p.green('[OK]');
    case 'unsupported':
    case 'unsupported-platform': return p.yellow('[UNSUPPORTED]');
    case 'sleeping':
    case 'warn':
      return p.yellow(`[${String(status).toUpperCase()}]`);
    case 'fail':
    case 'unreachable':
    case 'identity-mismatch':
    case 'build-mismatch':
    case 'invalid-response':
    case 'inspection-failed':
      return p.red(`[${String(status).toUpperCase()}]`);
    default:
      return p.dim(`[${String(status || 'UNKNOWN').toUpperCase()}]`);
  }
}

function pathLines(info) {
  if (!info.cliPath) return [];
  return [
    `  命令路径：${info.cliPath}`,
    `  PATH ${info.pathConfigured ? '已包含' : '未包含'} ${info.binDir}`,
    ...(info.shadowedBy ? ['  优先命中了同名命令：' + info.shadowedBy] : []),
    ...(info.shellHint ? ['  建议执行 ' + info.shellHint] : [])
  ];
}

function formatFailure(result) {
  const versions = result.installedVersions;
  return [result.message || result.code, ...(versions ? ['已安装版本：' + (versions.join(', ') || '无')] : [])].join('\n');
}

function formatScope(scope = NON_MAC_SUPPORTED_SCOPE) {
  const labels = { 'js-build': '脚本构建', 'portable-tests': '跨平台测试', doctor: '诊断', status: '状态查询', 'update-check': '更新检查' };
  return scope.map(name => labels[name] || name).join('、');
}

const APP_NAMES = { claude: 'Claude Code', codex: 'Codex', 'claude-desktop': 'Claude 桌面应用', antigravity: 'Antigravity' };

function loginLines(checks, p) {
  if (!checks || !Object.keys(checks).length) return [];
  const lines = ['', p.bold('登录检查')];
  for (const backend of ['claude', 'codex']) {
    const check = checks[backend];
    if (!check) continue;
    const status = check.loggedIn === true ? p.green('已登录') :
      check.loggedIn === false ? p.yellow('未登录') + '，运行 ' + p.cyan(check.fix) : '说不准';
    lines.push(`  ${APP_NAMES[backend]}  ${status}`);
  }
  if (checks.agy) lines.push('  Antigravity CLI  首次派活时会检查');
  const gemini = checks['gemini-desktop'];
  if (gemini) lines.push('  Gemini  ' + (gemini.hasLoginRecord ? '本机有登录记录' : '没有找到登录记录'));
  return lines;
}

export function formatInstallResult(result = {}, opts = {}) {
  if (result.ok === false) return formatFailure(result);
  const p = createPalette(opts);
  const lines = [];

  const firstSetup = opts.env?.TENSA_FIRST_SETUP === '1';
  if (!firstSetup) lines.push(...pathLines(result));
  if (result.selectionRequired) {
    if (firstSetup && !result.detectedClients?.length)
      return ['没有检测到可自动接入的应用。', ...loginLines(result.loginChecks, p)].join('\n');
    if (result.installHint) lines.push(result.installHint);
    lines.push(p.yellow(p.bold('Tensa 首次安装需要选择至少一个客户端')));
    if (result.message) lines.push(`  ${result.message}`);
    const detected = Array.isArray(result.detectedClients) ? result.detectedClients : [];
    if (detected.length) {
      lines.push(`  已检测到客户端: ${p.cyan(detected.join(', '))}`);
    }
    const cmds = Array.isArray(result.recommendedCommands) ? result.recommendedCommands : [];
    if (cmds.length) {
      lines.push('');
      lines.push(p.bold('推荐命令:'));
      for (const cmd of cmds) lines.push(`  ${p.cyan(cmd)}`);
    }
    lines.push(...loginLines(result.loginChecks, p));
    return lines.join('\n');
  }

  const dryTag = result.dryRun ? `${p.yellow('[DRY-RUN]')} ` : '';
  lines.push(`${dryTag}${p.bold(p.green(result.dryRun ? 'Tensa 安装预演' : 'Tensa 安装已完成'))}`);

  const clients = Array.isArray(result.clients) ? result.clients : [];
  lines.push(`  客户端: ${clients.length ? clients.join(', ') : '(service-only)'}`);
  if (typeof result.serviceLoaded === 'boolean') {
    lines.push(`  守护服务: ${result.serviceLoaded ? p.green('已加载') : p.yellow('未加载')}`);
  }
  if (result.runtime?.buildId) {
    lines.push(`  运行时构建: ${result.runtime.buildId} (epoch=${result.runtime.ownerEpoch ?? '-'})`);
  }

  const changes = Array.isArray(result.changes) ? result.changes : [];
  lines.push(`  变更文件 (${changes.length}):`);
  if (changes.length) {
    for (const item of changes) lines.push(`    - ${item}`);
  } else {
    lines.push(`    ${p.dim('(无文件变更)')}`);
  }

  if (result.geminiMcp?.commandLine) {
    lines.push('');
    lines.push(p.bold('Gemini.app MCP 配置:'));
    lines.push(`  Server ID:     ${p.cyan(result.geminiMcp.serverId || result.geminiMcp.name || 'mac-agent-host')}`);
    lines.push(`  Command:       ${result.geminiMcp.command || result.geminiMcp.commandLine}`);
    if (Array.isArray(result.geminiMcp.args) && result.geminiMcp.args.length) {
      lines.push(`  Arguments:     ${result.geminiMcp.args.join(' ')}`);
    }
    if (Array.isArray(result.geminiMcp.readOnlyPaths) && result.geminiMcp.readOnlyPaths.length) {
      lines.push(`  Read-only Dir: ${result.geminiMcp.readOnlyPaths.join(', ')}`);
    }
  }

  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (warnings.length) {
    lines.push('');
    lines.push(p.yellow(p.bold(`警告 (${warnings.length}):`)));
    for (const w of warnings) lines.push(`  - ${p.yellow(w)}`);
  }

  lines.push(...formatAccessibilityWarningBlock(result.accessibilityWarning, p));
  lines.push(...loginLines(result.loginChecks, p));
  if (!result.dryRun) {
    lines.push('');
    if (result.geminiAccessibility)
      lines.push('  首次派活给 Gemini 后，在“系统设置 → 隐私与安全性 → 辅助功能”中允许 node（路径见 tensa doctor）。');
    if (clients.includes('codex') && !result.configs?.codexHook?.registered)
      lines.push('  工作中提醒 Codex（可选）  tensa hook install --codex');
    if (clients.includes('claude') && !result.configs?.claudeHook?.registered)
      lines.push('  任务做完自动叫醒 Claude（可选）  tensa hook install --claude');
    if (result.restartApps?.length)
      lines.push('  配置已更新，请重开 ' + result.restartApps.map(app => APP_NAMES[app]).join('、'));
    if (lines.at(-1)) lines.push('');
    lines.push(p.bold('下一步'));
    if (clients.length)
      lines.push('  在应用里贴这句话：“请用 Tensa 派一个只读任务，列出当前目录的顶层文件，用三句话介绍这个项目。”');
    lines.push('  ' + (clients.length ? '或' : '') + '运行 ' + p.cyan('tensa open') + '，点“试跑一次（只读）”。');
  }
  return lines.join('\n');
}

const BACKEND_NAMES = { 'gemini-desktop': 'Gemini', codex: 'Codex', claude: 'Claude', agy: 'agy' };

function recentOutcomeLines(recent, p) {
  const rows = Object.entries(recent?.backends || {}).sort((a, b) => b[1].runs - a[1].runs);
  if (recent?.acceptance?.runs > 0) rows.push(['部署验收', recent.acceptance]);
  if (!rows.length) return [];
  return ['', p.bold(`近 ${recent.days} 天的任务:`), ...rows.flatMap(([backend, r]) => {
    const rest = [
      r.stopped && `已停止 ${r.stopped}`,
      r.external && `额度、登录或等你处理 ${r.external}`,
      r.refused > 0 && `正确拒绝 ${r.refused}`
    ].filter(Boolean);
    const warnings = [
      r.manualIsolationReleases > 0 && `手动解除隔离 ${r.manualIsolationReleases} 次`,
      r.unconfirmedStops > 0 && `停止未确认 ${r.unconfirmedStops} 次`,
      r.completedWithoutBinding > 0 && `完成但未绑定 ${r.completedWithoutBinding} 个会话`
    ].filter(Boolean);
    const codes = Object.entries(r.codes).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([code, n]) => `${code} ${n}`);
    return [
      `  ${BACKEND_NAMES[backend] || backend}: ${r.runs} 次，完成 ${r.completed}，${r.faults ? p.yellow(`失败 ${r.faults}`) : '失败 0'}${rest.length ? `（另有${rest.join('，')}）` : ''}`,
      ...(codes.length ? [p.dim(`      ${codes.join(' · ')}`)] : []),
      ...(warnings.length ? [p.yellow(`      注意：${warnings.join('，')}`)] : [])
    ];
  })];
}

export function formatDoctorResult(report = {}, opts = {}) {
  const p = createPalette(opts);
  const lines = [];

  const home = opts.home || opts.env?.HOME || process.env.HOME;
  const short = value => home && typeof value === 'string' ? value.replaceAll(home + '/', '~/') : value;
  lines.push(p.bold('Tensa 诊断报告'));
  if (report.source) lines.push(`  安装模式  ${report.source}  ${short(report.registrationRoot || '')}`);
  lines.push(...pathLines(report).map(short));
  lines.push(`  平台: ${report.platform ?? process.platform} (${report.platformSupported === false ? p.yellow('受限/非 macOS') : p.green('支持')})`);
  if (report.version) lines.push(`  Node: ${report.version}${report.node ? `（${short(report.node)}）` : ''}`);

  if (report.platformSupported === false) {
    if (report.message) lines.push(`  说明: ${p.yellow(report.message)}`);
    if (Array.isArray(report.supportedScope) && report.supportedScope.length) {
      lines.push(`  当前平台可用范围: ${formatScope(report.supportedScope)}`);
    }
  } else {
    const clients = Array.isArray(report.clients) ? report.clients : [];
    lines.push(`  已注册客户端: ${clients.length ? clients.join(', ') : '(无)'}`);
  }

  const serviceState = report.serviceState;
  if (serviceState) {
    lines.push(`  服务状态: ${statusBadge(serviceState.status, p)} ${serviceState.detail || serviceState.status}`);
  }

  const rt = report.runtime;
  const ready = v => v === true ? '[OK]' : v === false ? '[OFF]' : '[UNKNOWN]';
  const runtime = rt?.unreachable ? p.red('[UNREACHABLE]') :
    rt ? `v${rt.pluginVersion ?? '-'} build=${rt.buildId ?? '-'} epoch=${rt.ownerEpoch ?? '-'}` : '[IDLE]';
  lines.push('  运行时  ' + runtime,
    '    ' + ['sidecar','nativePanel','nativeWake'].map(k => k + ' ' + ready(rt?.[k])).join('  '));

  lines.push('', p.bold('环境与客户端'));
  const tools = ['claude','codex','agy'];
  for (const tool of tools) lines.push(`  ${tool}  ${short(report.paths?.[tool]) || '未检测到'}`);
  for (const [name, path] of Object.entries(report.paths || {})) {
    if (path && !tools.includes(name)) lines.push(`  ${name}  ${short(path)}`);
  }
  for (const name of ['claude','codex','claude-desktop','antigravity','claudeHook','codexHook']) {
    const info = report.configs?.[name];
    const status = info?.corrupted ? '[INVALID]' : info?.ownership === 'conflict' ? '[CONFLICT]' :
      info?.registered ? '[OK] 已接入' : '[OFF] 未接入';
    lines.push(`  ${name}  ${status}${info?.ownership ? ' ' + info.ownership : ''}${info?.wakes ? '，任务做完会叫醒主对话' : info?.stopHook ? '，主对话停下前先取回结果' : ''}`);
  }

  const host = report.macAgentHost, helper = report.nativeHelper;
  lines.push('', p.bold('Gemini 宿主与驱动'),
    `  macAgentHost  mode=${host?.hostMode ?? host?.mode ?? '-'} endpoint=${host?.endpoint ?? '-'} bridge=${host?.bridge ?? ready(host?.deployed)} probe=${host?.probe?.status ?? host?.probe ?? '-'}`,
    `  nativeHelper  ${ready(helper?.ok)} ${helper?.reason || ''}`);
  if (host?.bridgePath) lines.push('  ' + short(host.bridgePath));

  const checks = Array.isArray(report.checks) ? report.checks : [];
  if (checks.length) {
    lines.push('');
    lines.push(p.bold('检查项:'));
    for (const c of checks) {
      const reqTag = c.required ? '' : p.dim(' (可选)');
      lines.push(`  ${statusBadge(c.status, p)} ${c.id}${reqTag}: ${c.detail || ''}`);
    }
  }

  lines.push(...managedFileLines(report, p));
  lines.push(...recentOutcomeLines(report.recentOutcomes, p));
  if (report.geminiVersion) lines.push(`  ${report.geminiVersion}`);

  const problems = Array.isArray(report.problems) ? report.problems : [];
  const failed = checks.filter(c => c.required && c.status === 'fail');
  if (problems.length || failed.length) {
    lines.push('');
    lines.push(p.red(p.bold(`阻塞问题 (${problems.length + failed.length}):`)));
    for (const prob of problems) lines.push(`  - ${p.red(short(prob))}`);
    for (const check of failed) lines.push('  - ' + check.id);
    const fix = failed.some(c => ['L1','L2'].includes(c.layer)) ? 'sh install.sh' :
      !report.installed ? 'tensa install --auto' : 'tensa upgrade';
    if (failed.length || !problems.some(s => /tensa |请检查/.test(s))) lines.push('  建议执行 ' + fix);
  }

  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  if (warnings.length) {
    lines.push('');
    lines.push(p.yellow(p.bold(`警告 (${warnings.length}):`)));
    for (const w of warnings) lines.push(`  - ${p.yellow(w)}`);
  }

  if (report.bundle) {
    lines.push('');
    lines.push(formatBundleSummary(report.bundle, opts));
  }

  lines.push(...formatAccessibilityWarningBlock(report.accessibilityWarning, p));
  lines.push(...loginLines(report.loginChecks, p));
  return lines.map(short).join('\n');
}

export function formatStatusResult(status = {}, opts = {}) {
  const p = createPalette(opts);
  const lines = [];

  lines.push(p.bold('Tensa 运行状态'), ...pathLines(status));
  if (status.platformSupported === false || status.status === 'unsupported-platform') {
    lines.push(`  平台: ${status.platform ?? process.platform} ${p.yellow('(非 macOS 降级模式)')}`);
    lines.push(`  状态: ${statusBadge('unsupported-platform', p)} 当前平台不支持守护服务管理`);
    if (Array.isArray(status.supportedScope) && status.supportedScope.length) {
      lines.push(`  支持范围: ${formatScope(status.supportedScope)}`);
    }
    return lines.join('\n');
  }

  const state = status.serviceState?.status ?? status.status ?? 'unknown';
  lines.push(`  平台: ${status.platform ?? process.platform}`);
  if (status.version) lines.push(`  版本: v${status.version}${status.buildId ? ` (${status.buildId})` : ''}`);
  lines.push(`  服务: ${statusBadge(state, p)} ${status.serviceState?.detail || state}`);
  if (status.serviceState?.pid) {
    lines.push(`  PID: ${status.serviceState.pid} (epoch=${status.serviceState.ownerEpoch ?? '-'})`);
  }
  const clients = Array.isArray(status.clients) ? status.clients : [];
  if (clients.length) {
    lines.push(`  客户端: ${clients.join(', ')}`);
  }
  const health = status.health ?? status.serviceState?.health;
  if (health) {
    const readiness = health.readiness || {};
    const ready = value => value === true ? 'ok' : value === false ? 'off' : '未知';
    lines.push('  健康检查: ' + ['sidecar', 'nativePanel', 'nativeWake']
      .map(key => key + '=' + ready(readiness[key])).join(', '));
  }
  return lines.join('\n');
}

export function formatUpdateCheckResult(result = {}, opts = {}) {
  const p = createPalette(opts);
  const lines = [];

  if (!result.ok || result.offline) {
    if (result.errorCode === 'release-not-found') return '发布清单不存在（404），请检查发布源。';
    if (result.errorCode === 'invalid-manifest') return '发布清单无效，请检查版本和资源信息。';
    lines.push(p.yellow(p.bold('Tensa 更新检查未完成（离线或网络受限）')));
    if (result.rateLimited) {
      lines.push(`  ${p.yellow('GitHub 发布资源访问受限，请稍后重试。')}`);
    } else if (result.network?.summary) {
      const { summary, causeCode, hint } = result.network;
      lines.push(`  ${summary}${causeCode && !summary.includes(causeCode) ? `（${causeCode}）` : ''}`);
      if (hint) lines.push(`  ${p.dim(hint)}`);
    } else {
      lines.push(`  ${p.dim('无法连接发布源，请检查网络或 TENSA_RELEASE_BASE_URL 配置。')}`);
    }
    return lines.join('\n');
  }

  if (result.updateAvailable) {
    lines.push(p.green(p.bold(`发现新版本: v${result.latestVersion}`)));
    lines.push(`  当前版本: v${result.currentVersion ?? PLUGIN_VERSION}`);
    lines.push(`  升级命令: ${p.cyan(`tensa upgrade --version ${result.latestVersion}`)}`);
    return lines.join('\n');
  }

  if (result.buildChanged) {
    lines.push(p.yellow(p.bold(`当前版本 v${result.currentVersion ?? PLUGIN_VERSION} 存在新构建`)));
    lines.push(`  本地 buildId: ${result.currentBuildId ?? '-'}`);
    lines.push(`  远端 buildId: ${result.manifest?.buildId ?? '-'}`);
    return lines.join('\n');
  }

  lines.push(p.green(p.bold(`当前已是最新版本: v${result.currentVersion ?? result.latestVersion ?? PLUGIN_VERSION}`)));
  if (result.currentBuildId) lines.push(`  buildId: ${result.currentBuildId}`);
  return lines.join('\n');
}

const KIND_LABELS = { missing: '缺失', modified: '内容不符', outdated: '版本过旧' };

function managedFileLines(report, p) {
  const seen = new Set();
  const rows = [];
  for (const kind of ['missing', 'modified', 'outdated']) {
    for (const path of Array.isArray(report[kind]) ? report[kind] : []) {
      if (seen.has(path)) continue;
      seen.add(path);
      rows.push(`  - ${KIND_LABELS[kind]}: ${path}`);
    }
  }
  if (!rows.length) return [];
  return ['', p.yellow(p.bold(`受管文件需要更新 (${rows.length}):`)), ...rows,
    `  修复: ${p.cyan('tensa upgrade')}（可先加 --dry-run 预览。提示文件冲突时改用 tensa upgrade --force，会先备份）`];
}

export function formatUninstallResult(result = {}, opts = {}) {
  if (result.installed === false && !result.changes?.length) return 'Tensa 未安装，无需卸载。';
  const p = createPalette(opts);
  const kept = Array.isArray(result.kept) ? result.kept : [];
  return [
    ...(result.backupDir ? ['备份目录：' + result.backupDir] : []),
    p.green(p.bold('Tensa 已卸载完成。')),
    ...(kept.length ? ['  以下数据没有删除，不再需要时可自行移走：', ...kept.map(path => '    - ' + path)] : [])
  ].join('\n');
}

export function formatUpgradeResult(result = {}, opts = {}) {
  if (result.ok === false) return formatFailure(result);
  const p = createPalette(opts);
  const lines = [];

  const dryTag = result.dryRun ? `${p.yellow('[DRY-RUN]')} ` : '';
  // Without a release argument, `upgrade` re-registers this build. Its report's `version` is Node's.
  const reregistered = Boolean(result.registrationRoot);
  const verSuffix = result.version && !reregistered ? ` -> v${result.version}` : '';
  if (reregistered) lines.push(`${dryTag}${p.green(p.bold(`Tensa v${PLUGIN_VERSION} ${result.dryRun ? '重新注册预演' : '已重新注册'}`))}`);
  else lines.push(`${dryTag}${p.green(p.bold(`Tensa 升级${result.dryRun ? '预演' : '完成'}${verSuffix}`))}`);

  if (result.currentDir) lines.push(`  当前版本目录: ${result.currentDir}`);
  if (result.targetVersionDir) lines.push(`  目标版本目录: ${result.targetVersionDir}`);
  for (const path of [result.backupDir, result.databaseBackup, result.cliBackup, result.versionBackup]) {
    if (path) lines.push('  已保留备份：' + path);
  }
  if (result.pruned?.length) lines.push(`  已清理 ${result.pruned.length} 项旧版本与过期备份`);
  if (result.runtime?.buildId) {
    lines.push(`  运行时构建: ${result.runtime.buildId} (epoch=${result.runtime.ownerEpoch ?? '-'})`);
  }
  if (Array.isArray(result.changes) && result.changes.length) {
    lines.push(`  变更文件 (${result.changes.length}):`);
    for (const item of result.changes) lines.push(`    - ${item}`);
  }
  if (Array.isArray(result.warnings) && result.warnings.length) {
    lines.push('');
    lines.push(p.yellow(p.bold(`警告 (${result.warnings.length}):`)));
    for (const w of result.warnings) lines.push(`  - ${p.yellow(w)}`);
  }

  lines.push(...formatAccessibilityWarningBlock(result.accessibilityWarning, p));
  return lines.join('\n');
}

export function formatRollbackResult(result = {}, opts = {}) {
  if (result.ok === false) return formatFailure(result);
  const p = createPalette(opts);
  const lines = [];

  const dryTag = result.dryRun ? `${p.yellow('[DRY-RUN]')} ` : '';
  const verSuffix = result.version ? ` -> v${result.version}` : '';
  lines.push(`${dryTag}${p.green(p.bold(`Tensa 回滚${result.dryRun ? '预演' : '完成'}${verSuffix}`))}`);

  if (result.currentDir) lines.push(`  当前版本目录: ${result.currentDir}`);
  if (result.targetVersionDir) lines.push(`  目标版本目录: ${result.targetVersionDir}`);
  for (const path of [result.backupDir, result.databaseBackup, result.cliBackup, result.versionBackup]) {
    if (path) lines.push('  已保留备份：' + path);
  }

  lines.push(...formatAccessibilityWarningBlock(result.accessibilityWarning, p));
  return lines.join('\n');
}

export function formatBundleSummary(bundle = {}, opts = {}) {
  const p = createPalette(opts);
  const lines = [];

  lines.push(p.bold('脱敏诊断包已生成'));
  lines.push(`  路径: ${p.cyan(bundle.path || '-')}`);
  lines.push(`  大小: ${bundle.sizeBytes ?? 0} bytes  权限: ${p.green(bundle.mode || '0600')}`);
  const files = Array.isArray(bundle.files) ? bundle.files : [];
  lines.push(`  包含文件 (${files.length}): ${files.join(', ')}`);

  const counts = bundle.redactionCounts || {};
  const entries = Object.entries(counts);
  if (entries.length) {
    lines.push(`  脱敏统计: ${entries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }
  lines.push(`  ${p.dim('隐私确认: 不含数据库 (state.db)、提示词、用户代码或密钥盐值。')}`);
  return lines.join('\n');
}

export function formatUnsupportedPlatform({
  action = '此命令',
  platform = process.platform,
  supportedScope = NON_MAC_SUPPORTED_SCOPE,
  message = ''
} = {}, opts = {}) {
  const p = createPalette(opts);
  const lines = [
    p.yellow(p.bold(`当前平台 (${platform}) 不支持 macOS 专属操作: ${action}`)),
    message || 'Tensa 的安装、守护服务、升级回滚与桌面面板仅支持 macOS。',
    `当前平台可用命令与范围: ${p.cyan(formatScope(supportedScope))}`,
    `  提示: 可运行 ${p.cyan('tensa doctor')}、${p.cyan('tensa status')}、${p.cyan('tensa update-check')} 或 ${p.cyan('npm run build:js')}。`
  ];
  return lines.join('\n');
}

export function formatHelp(opts = {}) {
  const p = createPalette(opts);
  return [
    `${p.bold('Tensa CLI')} ${p.dim(`v${PLUGIN_VERSION}`)}`,
    '',
    p.bold('用法:'),
    '  tensa <command> [options]',
    '',
    p.bold('子命令:'),
    `  ${p.cyan('install')}       [--auto | --claude --codex --claude-desktop --antigravity | --service-only] [--gemini-host | --no-gemini-host]`,
    '                [--claude-hook | --no-claude-hook] [--claude-stop-hook] [--force] [--dry-run] [--json] [--debug]',
    `  ${p.cyan('wait')}          <runId...> [--watch] [--mode all|any] [--timeout ms] [--json]`,
    `  ${p.cyan('hook')}          <install|status|uninstall> (--claude [--stop-hook] | --codex) [--dry-run] [--json]`,
    `  ${p.cyan('update-check')}  [--force] [--json]`,
    `  ${p.cyan('upgrade')}       [--force] [--version <ver|latest>] [--from <tarball>] [--sha256 <hex>] [--gemini-host] [--dry-run] [--json]`,
    `                ${p.dim('(无参时原地重注册当前目录；加 --version latest 在线拉取最新版)')}`,
    `  ${p.cyan('rollback')}      [--to <ver>] [--restore-db-backup <path>] [--gemini-host] [--dry-run] [--json]`,
    `  ${p.cyan('doctor')}        [--strict] [--gemini-host] [--bundle [path]] [--json]`,
    `  ${p.cyan('status')}        [--json]`,
    `  ${p.cyan('open')}          打开 Tensa 工作台面板 (macOS)`,
    `  ${p.cyan('settings')}      打开 Tensa 设置面板 (macOS)`,
    `  ${p.cyan('uninstall')}     [--force] [--json] 卸载托管配置与服务 (macOS)`,
    `  ${p.cyan('--version, -v')} 显示版本信息`,
    `  ${p.cyan('help, -h')}      显示此帮助信息`,
    '',
    p.bold('退出码:'),
    '  0   成功或健康',
    '  1   执行失败或 doctor --strict 存在阻塞项',
    '  2   未知命令或非法参数',
    '  64  首次安装未选择任何客户端',
    '  69  非 macOS 平台不支持该 macOS 专属操作'
  ].join('\n');
}
