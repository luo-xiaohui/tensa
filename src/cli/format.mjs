import { UNSUPPORTED_PLATFORM_MESSAGE } from '../../scripts/install-policy.mjs';
import { localizedNetworkCopy, NetworkError } from '../shared/network-error.mjs';
import { NON_MAC_SUPPORTED_SCOPE } from '../shared/constants.mjs';
import { PLUGIN_VERSION } from '../shared/release.mjs';
import { createCliTranslator } from '../i18n/cli.mjs';
import { chatGptInstalled } from '../shared/onboarding-hosts.mjs';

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

function getTranslator(opts = {}) {
  return opts.t || createCliTranslator(opts);
}

function formatAccessibilityWarningBlock(warning, p, t) {
  if (!warning) return [];
  return [
    '',
    p.yellow(p.bold(t('! macOS 辅助功能权限刷新指引（1 步完成）'))),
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

function pathLines(info, t) {
  if (!info.cliPath) return [];
  return [
    t`  命令路径：${info.cliPath}`,
    info.pathConfigured ? t`  PATH 已包含 ${info.binDir}` : t`  PATH 未包含 ${info.binDir}`,
    ...(info.shadowedBy ? [t`  优先命中了同名命令：${info.shadowedBy}`] : []),
    ...(info.shellHint ? [t`  建议执行 ${info.shellHint}`] : [])
  ];
}

function formatFailure(result, t) {
  const versions = result.installedVersions;
  return [result.message || result.code, ...(versions ? [t`已安装版本：${versions.join(', ') || t('无')}`] : [])].join('\n');
}

function formatScope(scope = NON_MAC_SUPPORTED_SCOPE, t) {
  const labels = {
    'js-build': t('脚本构建'),
    'portable-tests': t('跨平台测试'),
    doctor: t('诊断'),
    status: t('状态查询'),
    'update-check': t('更新检查')
  };
  return scope.map(name => labels[name] || name).join(t('、'));
}

function appNames(t) {
  return {
    claude: 'Claude Code',
    codex: 'Codex',
    'claude-desktop': t('Claude 桌面应用'),
    antigravity: 'Antigravity'
  };
}

/** The Codex app is called ChatGPT now, and that is what has to be opened again. */
const restartNames = (result, names, t) => result.restartApps.map(app =>
  app === 'codex' && chatGptInstalled() ? 'ChatGPT' : names[app]).join(t('、'));

function loginLines(checks, p, t) {
  if (!checks || !Object.keys(checks).length) return [];
  const names = appNames(t);
  const lines = ['', p.bold(t('登录检查'))];
  for (const backend of ['claude', 'codex']) {
    const check = checks[backend];
    if (!check) continue;
    const status = check.loggedIn === true ? p.green(t('已登录')) :
      check.error ? t.render({ source: check.error, values: [] }) :
      check.fixApp ? t`${p.yellow(t('未登录'))}，请在 ${check.fixApp} 应用里登录` :
      check.loggedIn === false && check.fix ? t`${p.yellow(t('未登录'))}，运行 ${p.cyan(check.fix)}` : t('说不准');
    lines.push(`  ${names[backend]}  ${status}`);
  }
  if (checks.agy) lines.push(t('  Antigravity CLI  首次派活时会检查'));
  const gemini = checks['gemini-desktop'];
  if (gemini) lines.push(`  Gemini  ${gemini.hasLoginRecord ? t('本机有登录记录') : t('没有找到登录记录')}`);
  return lines;
}

export function formatInstallResult(result = {}, opts = {}) {
  const t = getTranslator(opts);
  if (result.ok === false) return formatFailure(result, t);
  const p = createPalette(opts);
  const names = appNames(t);
  const lines = [];

  const command = opts.command ?? '~/.local/bin/tensa';
  if (!opts.verbose && !result.dryRun && !result.selectionRequired) {
    lines.push(p.green(t('Tensa 安装已完成')));
    if (result.restartApps?.length)
      lines.push(t`  配置已更新，请重开 ${restartNames(result, names, t)}`);
    else lines.push(result.clients?.length ? t('应用已接入。') : t('后台服务已就绪。可在工作台查看如何接入应用。'));
    if (result.openRequested === true) lines.push(t('正在打开工作台，点“试跑一次”即可开始。'));
    if (result.openRequested === false) lines.push(t('工作台打开失败，请再试一次。'));
    lines.push(t`打开工作台  ${command} open`);
    if (result.warnings?.length && lines.length < 5) lines.push(t`查看安装提醒  ${command} doctor`);
    return lines.join('\n');
  }
  const firstSetup = opts.env?.TENSA_FIRST_SETUP === '1';

  if (result.selectionRequired) {
    if (firstSetup && !result.detectedClients?.length)
      return [t('没有检测到可自动接入的应用。'), ...loginLines(result.loginChecks, p, t)].join('\n');
    if (result.installHint) lines.push(result.installHint);
    lines.push(p.yellow(p.bold(t('Tensa 首次安装需要选择至少一个客户端'))));
    if (result.message) lines.push(`  ${result.message}`);
    const detected = Array.isArray(result.detectedClients) ? result.detectedClients : [];
    if (detected.length) {
      lines.push(t`  已检测到客户端: ${p.cyan(detected.join(', '))}`);
    }
    const cmds = Array.isArray(result.recommendedCommands) ? result.recommendedCommands : [];
    if (cmds.length) {
      lines.push('');
      lines.push(p.bold(t('推荐命令:')));
      for (const cmd of cmds) lines.push(`  ${p.cyan(cmd)}`);
    }
    lines.push(...loginLines(result.loginChecks, p, t));
    return lines.join('\n').replace(/\btensa (?=install\b)/g, () => command + ' ');
  }

  const dryTag = result.dryRun ? `${p.yellow('[DRY-RUN]')} ` : '';
  lines.push(`${dryTag}${p.bold(p.green(result.dryRun ? t('Tensa 安装预演') : t('Tensa 安装已完成')))}`);

  const clients = Array.isArray(result.clients) ? result.clients : [];
  lines.push(t`  客户端: ${clients.length ? clients.join(', ') : '(service-only)'}`);
  if (typeof result.serviceLoaded === 'boolean') {
    lines.push(t`  守护服务: ${result.serviceLoaded ? p.green(t('已加载')) : p.yellow(t('未加载'))}`);
  }
  if (result.runtime?.buildId) {
    lines.push(t`  运行时构建: ${result.runtime.buildId} (epoch=${result.runtime.ownerEpoch ?? '-'})`);
  }

  const changes = Array.isArray(result.changes) ? result.changes : [];
  lines.push(t`  变更文件 (${changes.length}):`);
  if (changes.length) {
    for (const item of changes) lines.push(`    - ${item}`);
  } else {
    lines.push(`    ${p.dim(t('(无文件变更)'))}`);
  }

  if (result.geminiMcp?.commandLine) {
    lines.push('');
    lines.push(p.bold(t('Gemini.app MCP 配置:')));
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
    lines.push(p.yellow(p.bold(t`警告 (${warnings.length}):`)));
    for (const w of warnings) lines.push(`  - ${p.yellow(w)}`);
  }

  lines.push(...formatAccessibilityWarningBlock(result.accessibilityWarning, p, t));
  lines.push(...loginLines(result.loginChecks, p, t));
  if (!result.dryRun) {
    lines.push('');
    if (result.geminiAccessibility)
      lines.push(t('  首次派活给 Gemini 后，在“系统设置 → 隐私与安全性 → 辅助功能”中允许 node（路径见 tensa doctor）。'));
    if (clients.includes('codex') && !result.configs?.codexHook?.registered)
      lines.push(t('  工作中提醒 Codex（可选）  tensa hook install --codex'));
    if (clients.includes('claude') && !result.configs?.claudeHook?.registered)
      lines.push(t('  任务做完自动叫醒 Claude（可选）  tensa hook install --claude'));
    if (result.restartApps?.length)
      lines.push(t`  配置已更新，请重开 ${restartNames(result, names, t)}`);
    if (lines.at(-1)) lines.push('');
    lines.push(p.bold(t('下一步')));
    if (clients.length)
      lines.push(t('  在应用里贴这句话：“请用 Tensa 派一个只读任务，列出当前目录的顶层文件，用三句话介绍这个项目。”'));
    lines.push(clients.length
      ? t`  或运行 ${p.cyan('tensa open')}，点“试跑一次（只读）”。`
      : t`  运行 ${p.cyan('tensa open')}，点“试跑一次（只读）”。`);
  }
  return lines.join('\n').replace(/\btensa (?=install|hook|doctor|open)/g, () => command + ' ');
}

const BACKEND_NAMES = { 'gemini-desktop': 'Gemini', codex: 'Codex', claude: 'Claude', agy: 'agy' };

function recentOutcomeLines(recent, p, t) {
  const rows = Object.entries(recent?.backends || {}).sort((a, b) => b[1].runs - a[1].runs);
  if (recent?.acceptance?.runs > 0) rows.push([t('部署验收'), recent.acceptance]);
  if (!rows.length) return [];
  return ['', p.bold(t`近 ${recent.days} 天的任务:`), ...rows.flatMap(([backend, r]) => {
    const rest = [
      r.stopped && t`已停止 ${r.stopped}`,
      r.external && t`额度、登录或等你处理 ${r.external}`,
      r.refused > 0 && t`正确拒绝 ${r.refused}`
    ].filter(Boolean);
    const warnings = [
      r.manualIsolationReleases > 0 && t`手动解除隔离 ${r.manualIsolationReleases} 次`,
      r.unconfirmedStops > 0 && t`停止未确认 ${r.unconfirmedStops} 次`,
      r.completedWithoutBinding > 0 && t`完成但未绑定 ${r.completedWithoutBinding} 个会话`
    ].filter(Boolean);
    const codes = Object.entries(r.codes).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([code, n]) => `${code} ${n}`);
    const label = BACKEND_NAMES[backend] || backend;
    const summary = r.faults
      ? t`  ${label}: ${r.runs} 次，完成 ${r.completed}，${p.yellow(t`失败 ${r.faults}`)}`
      : t`  ${label}: ${r.runs} 次，完成 ${r.completed}，失败 0`;
    const suffix = rest.length ? t`（另有${rest.join(t('，'))}）` : '';
    return [
      `${summary}${suffix}`,
      ...(codes.length ? [p.dim(`      ${codes.join(' · ')}`)] : []),
      ...(warnings.length ? [p.yellow(t`      注意：${warnings.join(t('，'))}`)] : [])
    ];
  })];
}

function platformMessage(message, t) {
  return message === UNSUPPORTED_PLATFORM_MESSAGE
    ? t('安装与服务管理仅支持 macOS。当前平台支持脚本构建、跨平台测试、诊断、状态查询和更新检查。')
    : message;
}

export function formatDoctorResult(report = {}, opts = {}) {
  const t = getTranslator(opts);
  const p = createPalette(opts);
  const lines = [];

  const home = opts.home || opts.env?.HOME || process.env.HOME;
  const short = value => home && typeof value === 'string' ? value.replaceAll(home + '/', '~/') : value;
  lines.push(p.bold(t('Tensa 诊断报告')));
  if (report.source) lines.push(t`  安装模式  ${report.source}  ${short(report.registrationRoot || '')}`);
  lines.push(...pathLines(report, t).map(short));
  lines.push(t`  平台: ${report.platform ?? process.platform} (${report.platformSupported === false ? p.yellow(t('受限/非 macOS')) : p.green(t('支持'))})`);
  if (report.version) lines.push(`  Node: ${report.version}${report.node ? t`（${short(report.node)}）` : ''}`);

  if (report.platformSupported === false) {
    if (report.message) lines.push(t`  说明: ${p.yellow(platformMessage(report.message, t))}`);
    if (Array.isArray(report.supportedScope) && report.supportedScope.length) {
      lines.push(t`  当前平台可用范围: ${formatScope(report.supportedScope, t)}`);
    }
  } else {
    const clients = Array.isArray(report.clients) ? report.clients : [];
    lines.push(t`  已注册客户端: ${clients.length ? clients.join(', ') : t('(无)')}`);
  }

  const serviceState = report.serviceState;
  if (serviceState) {
    lines.push(t`  服务状态: ${statusBadge(serviceState.status, p)} ${platformMessage(serviceState.detail, t) || serviceState.status}`);
  }

  const rt = report.runtime;
  const ready = v => v === true ? '[OK]' : v === false ? '[OFF]' : '[UNKNOWN]';
  const runtime = rt?.unreachable ? p.red('[UNREACHABLE]') :
    rt ? `v${rt.pluginVersion ?? '-'} build=${rt.buildId ?? '-'} epoch=${rt.ownerEpoch ?? '-'}` : '[IDLE]';
  lines.push(t`  运行时  ${runtime}`,
    '    ' + ['sidecar', 'nativePanel', 'nativeWake'].map(k => k + ' ' + ready(rt?.[k])).join('  '));

  lines.push('', p.bold(t('环境与客户端')));
  const tools = ['claude', 'codex', 'agy'];
  for (const tool of tools) lines.push(`  ${tool}  ${short(report.paths?.[tool]) || t('未检测到')}`);
  for (const [name, path] of Object.entries(report.paths || {})) {
    if (path && !tools.includes(name)) lines.push(`  ${name}  ${short(path)}`);
  }
  for (const name of ['claude', 'codex', 'claude-desktop', 'antigravity', 'claudeHook', 'codexHook']) {
    const info = report.configs?.[name];
    const status = info?.corrupted ? '[INVALID]' : info?.ownership === 'conflict' ? '[CONFLICT]' :
      info?.registered ? t('[OK] 已接入') : t('[OFF] 未接入');
    const hookNote = info?.wakes ? t('，任务做完会叫醒主对话') : info?.stopHook ? t('，主对话停下前先取回结果') : '';
    lines.push(`  ${name}  ${status}${info?.ownership ? ' ' + info.ownership : ''}${hookNote}`);
  }

  const host = report.macAgentHost, helper = report.nativeHelper;
  lines.push('', p.bold(t('Gemini 宿主与驱动')),
    `  macAgentHost  mode=${host?.hostMode ?? host?.mode ?? '-'} endpoint=${host?.endpoint ?? '-'} bridge=${host?.bridge ?? ready(host?.deployed)} probe=${host?.probe?.status ?? host?.probe ?? '-'}`,
    `  nativeHelper  ${ready(helper?.ok)} ${helper?.reason || ''}`);
  if (host?.bridgePath) lines.push('  ' + short(host.bridgePath));

  const checks = Array.isArray(report.checks) ? report.checks : [];
  if (checks.length) {
    lines.push('');
    lines.push(p.bold(t('检查项:')));
    for (const c of checks) {
      const reqTag = c.required ? '' : p.dim(t(' (可选)'));
      lines.push(`  ${statusBadge(c.status, p)} ${c.id}${reqTag}: ${platformMessage(c.detail, t) || ''}`);
    }
  }

  lines.push(...managedFileLines(report, p, t));
  lines.push(...recentOutcomeLines(report.recentOutcomes, p, t));
  if (report.geminiVersion) lines.push(`  ${report.geminiVersion}`);

  const problems = Array.isArray(report.problems) ? report.problems : [];
  const failed = checks.filter(c => c.required && c.status === 'fail');
  if (problems.length || failed.length) {
    lines.push('');
    lines.push(p.red(p.bold(t`阻塞问题 (${problems.length + failed.length}):`)));
    for (const prob of problems) lines.push(`  - ${p.red(short(prob))}`);
    for (const check of failed) lines.push('  - ' + check.id);
    const fix = failed.some(c => ['L1', 'L2'].includes(c.layer)) ? 'sh install.sh' :
      !report.installed ? 'tensa install --auto' : 'tensa upgrade';
    const checkHint = t('请检查');
    if (failed.length || !problems.some(s => /tensa /i.test(s) || s.includes(checkHint))) lines.push(t`  建议执行 ${fix}`);
  }

  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  if (warnings.length) {
    lines.push('');
    lines.push(p.yellow(p.bold(t`警告 (${warnings.length}):`)));
    for (const w of warnings) lines.push(`  - ${p.yellow(platformMessage(w, t))}`);
  }

  if (report.bundle) {
    lines.push('');
    lines.push(formatBundleSummary(report.bundle, { ...opts, t }));
  }

  lines.push(...formatAccessibilityWarningBlock(report.accessibilityWarning, p, t));
  lines.push(...loginLines(report.loginChecks, p, t));
  return lines.map(short).join('\n');
}

export function formatStatusResult(status = {}, opts = {}) {
  const t = getTranslator(opts);
  const p = createPalette(opts);
  const lines = [];

  lines.push(p.bold(t('Tensa 运行状态')), ...pathLines(status, t));
  if (status.platformSupported === false || status.status === 'unsupported-platform') {
    lines.push(t`  平台: ${status.platform ?? process.platform} ${p.yellow(t('(非 macOS 降级模式)'))}`);
    lines.push(t`  状态: ${statusBadge('unsupported-platform', p)} 当前平台不支持守护服务管理`);
    if (Array.isArray(status.supportedScope) && status.supportedScope.length) {
      lines.push(t`  支持范围: ${formatScope(status.supportedScope, t)}`);
    }
    return lines.join('\n');
  }

  const state = status.serviceState?.status ?? status.status ?? 'unknown';
  lines.push(t`  平台: ${status.platform ?? process.platform}`);
  if (status.version) lines.push(t`  版本: v${status.version}${status.buildId ? ` (${status.buildId})` : ''}`);
  lines.push(t`  服务: ${statusBadge(state, p)} ${status.serviceState?.detail || state}`);
  if (status.serviceState?.pid) {
    lines.push(`  PID: ${status.serviceState.pid} (epoch=${status.serviceState.ownerEpoch ?? '-'})`);
  }
  const clients = Array.isArray(status.clients) ? status.clients : [];
  if (clients.length) {
    lines.push(t`  客户端: ${clients.join(', ')}`);
  }
  const health = status.health ?? status.serviceState?.health;
  if (health) {
    const readiness = health.readiness || {};
    const ready = value => value === true ? 'ok' : value === false ? 'off' : t('未知');
    lines.push(t`  健康检查: ${['sidecar', 'nativePanel', 'nativeWake']
      .map(key => key + '=' + ready(readiness[key])).join(', ')}`);
  }
  return lines.join('\n');
}

export function formatUpdateCheckResult(result = {}, opts = {}) {
  const t = getTranslator(opts);
  const p = createPalette(opts);
  const lines = [];

  if (!result.ok || result.offline) {
    if (result.errorCode === 'release-not-found') return t('发布清单不存在（404），请检查发布源。');
    if (result.errorCode === 'invalid-manifest') return t('发布清单无效，请检查版本和资源信息。');
    lines.push(p.yellow(p.bold(t('Tensa 更新检查未完成（离线或网络受限）'))));
    if (result.rateLimited) {
      lines.push(`  ${p.yellow(t('GitHub 发布资源访问受限，请稍后重试。'))}`);
    } else if (result.network?.summary) {
      const { causeCode } = result.network;
      const { summary, hint } = localizedNetworkCopy(new NetworkError(result.network), t);
      lines.push(`  ${summary}${causeCode && !summary.includes(causeCode) ? t`（${causeCode}）` : ''}`);
      if (hint) lines.push(`  ${p.dim(hint)}`);
    } else {
      lines.push(`  ${p.dim(t('无法连接发布源，请检查网络或 TENSA_RELEASE_BASE_URL 配置。'))}`);
    }
    return lines.join('\n');
  }

  if (result.updateAvailable) {
    lines.push(p.green(p.bold(t`发现新版本: v${result.latestVersion}`)));
    lines.push(t`  当前版本: v${result.currentVersion ?? PLUGIN_VERSION}`);
    lines.push(t`  升级命令: ${p.cyan(`tensa upgrade --version ${result.latestVersion}`)}`);
    return lines.join('\n');
  }

  if (result.buildChanged) {
    lines.push(p.yellow(p.bold(t`当前版本 v${result.currentVersion ?? PLUGIN_VERSION} 存在新构建`)));
    lines.push(t`  本地 buildId: ${result.currentBuildId ?? '-'}`);
    lines.push(t`  远端 buildId: ${result.manifest?.buildId ?? '-'}`);
    return lines.join('\n');
  }

  lines.push(p.green(p.bold(t`当前已是最新版本: v${result.currentVersion ?? result.latestVersion ?? PLUGIN_VERSION}`)));
  if (result.currentBuildId) lines.push(`  buildId: ${result.currentBuildId}`);
  return lines.join('\n');
}

function managedFileLines(report, p, t) {
  const kindLabels = { missing: t('缺失'), modified: t('内容不符'), outdated: t('版本过旧') };
  const seen = new Set();
  const rows = [];
  for (const kind of ['missing', 'modified', 'outdated']) {
    for (const path of Array.isArray(report[kind]) ? report[kind] : []) {
      if (seen.has(path)) continue;
      seen.add(path);
      rows.push(`  - ${kindLabels[kind]}: ${path}`);
    }
  }
  if (!rows.length) return [];
  return ['', p.yellow(p.bold(t`受管文件需要更新 (${rows.length}):`)), ...rows,
    t`  修复: ${p.cyan('tensa upgrade')}（可先加 --dry-run 预览。提示文件冲突时改用 tensa upgrade --force，会先备份）`];
}

export function formatUninstallResult(result = {}, opts = {}) {
  const t = getTranslator(opts);
  if (result.installed === false && !result.changes?.length) return t('Tensa 未安装，无需卸载。');
  const p = createPalette(opts);
  const kept = Array.isArray(result.kept) ? result.kept : [];
  return [
    ...(result.backupDir ? [t`备份目录：${result.backupDir}`] : []),
    p.green(p.bold(t('Tensa 已卸载完成。'))),
    ...(kept.length ? [t('  以下数据没有删除，不再需要时可自行移走：'), ...kept.map(path => '    - ' + path)] : [])
  ].join('\n');
}

export function formatUpgradeResult(result = {}, opts = {}) {
  const t = getTranslator(opts);
  if (result.ok === false) return formatFailure(result, t);
  const p = createPalette(opts);
  const lines = [];

  const dryTag = result.dryRun ? `${p.yellow('[DRY-RUN]')} ` : '';
  // Without a release argument, `upgrade` re-registers this build. Its report's `version` is Node's.
  const reregistered = Boolean(result.registrationRoot);
  const verSuffix = result.version && !reregistered ? ` -> v${result.version}` : '';
  if (reregistered) {
    lines.push(`${dryTag}${p.green(p.bold(result.dryRun ? t`Tensa v${PLUGIN_VERSION} 重新注册预演` : t`Tensa v${PLUGIN_VERSION} 已重新注册`))}`);
  } else {
    lines.push(`${dryTag}${p.green(p.bold(result.dryRun ? t`Tensa 升级预演${verSuffix}` : t`Tensa 升级完成${verSuffix}`))}`);
  }

  if (result.currentDir) lines.push(t`  当前版本目录: ${result.currentDir}`);
  if (result.targetVersionDir) lines.push(t`  目标版本目录: ${result.targetVersionDir}`);
  for (const path of [result.backupDir, result.databaseBackup, result.cliBackup, result.versionBackup]) {
    if (path) lines.push(t`  已保留备份：${path}`);
  }
  if (result.pruned?.length) lines.push(t`  已清理 ${result.pruned.length} 项旧版本与过期备份`);
  if (result.runtime?.buildId) {
    lines.push(t`  运行时构建: ${result.runtime.buildId} (epoch=${result.runtime.ownerEpoch ?? '-'})`);
  }
  if (Array.isArray(result.changes) && result.changes.length) {
    lines.push(t`  变更文件 (${result.changes.length}):`);
    for (const item of result.changes) lines.push(`    - ${item}`);
  }
  if (Array.isArray(result.warnings) && result.warnings.length) {
    lines.push('');
    lines.push(p.yellow(p.bold(t`警告 (${result.warnings.length}):`)));
    for (const w of result.warnings) lines.push(`  - ${p.yellow(w)}`);
  }

  lines.push(...formatAccessibilityWarningBlock(result.accessibilityWarning, p, t));
  return lines.join('\n');
}

export function formatRollbackResult(result = {}, opts = {}) {
  const t = getTranslator(opts);
  if (result.ok === false) return formatFailure(result, t);
  const p = createPalette(opts);
  const lines = [];

  const dryTag = result.dryRun ? `${p.yellow('[DRY-RUN]')} ` : '';
  const verSuffix = result.version ? ` -> v${result.version}` : '';
  lines.push(`${dryTag}${p.green(p.bold(result.dryRun ? t`Tensa 回滚预演${verSuffix}` : t`Tensa 回滚完成${verSuffix}`))}`);

  if (result.currentDir) lines.push(t`  当前版本目录: ${result.currentDir}`);
  if (result.targetVersionDir) lines.push(t`  目标版本目录: ${result.targetVersionDir}`);
  for (const path of [result.backupDir, result.databaseBackup, result.cliBackup, result.versionBackup]) {
    if (path) lines.push(t`  已保留备份：${path}`);
  }

  for (const warning of result.warnings || []) lines.push(p.yellow(warning));
  lines.push(...formatAccessibilityWarningBlock(result.accessibilityWarning, p, t));
  return lines.join('\n');
}

export function formatBundleSummary(bundle = {}, opts = {}) {
  const t = getTranslator(opts);
  const p = createPalette(opts);
  const lines = [];

  lines.push(p.bold(t('脱敏诊断包已生成')));
  lines.push(t`  路径: ${p.cyan(bundle.path || '-')}`);
  lines.push(t`  大小: ${bundle.sizeBytes ?? 0} bytes  权限: ${p.green(bundle.mode || '0600')}`);
  const files = Array.isArray(bundle.files) ? bundle.files : [];
  lines.push(t`  包含文件 (${files.length}): ${files.join(', ')}`);

  const counts = bundle.redactionCounts || {};
  const entries = Object.entries(counts);
  if (entries.length) {
    lines.push(t`  脱敏统计: ${entries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }
  lines.push(`  ${p.dim(t('隐私确认: 不含数据库 (state.db)、提示词、用户代码或密钥盐值。'))}`);
  return lines.join('\n');
}

export function formatUnsupportedPlatform({
  action,
  platform = process.platform,
  supportedScope = NON_MAC_SUPPORTED_SCOPE,
  message = ''
} = {}, opts = {}) {
  const t = getTranslator(opts);
  const p = createPalette(opts);
  const actionLabel = action || t('此命令');
  const lines = [
    p.yellow(p.bold(t`当前平台 (${platform}) 不支持 macOS 专属操作: ${actionLabel}`)),
    platformMessage(message, t) || t('Tensa 的安装、守护服务、升级回滚与桌面面板仅支持 macOS。'),
    t`当前平台可用命令与范围: ${p.cyan(formatScope(supportedScope, t))}`,
    t`  提示: 可运行 ${p.cyan('tensa doctor')}、${p.cyan('tensa status')}、${p.cyan('tensa update-check')} 或 ${p.cyan('npm run build:js')}。`
  ];
  return lines.join('\n');
}

export function formatHelp(opts = {}) {
  const t = getTranslator(opts);
  const p = createPalette(opts);
  return [
    `${p.bold('Tensa CLI')} ${p.dim(`v${PLUGIN_VERSION}`)}`,
    '',
    p.bold(t('用法:')),
    '  tensa <command> [options]',
    '',
    p.bold(t('子命令:')),
    `  ${p.cyan('install')}       [--auto | --claude --codex --claude-desktop --antigravity | --service-only] [--gemini-host | --no-gemini-host]`,
    '                [--claude-hook | --no-claude-hook] [--claude-stop-hook] [--open | --no-open] [--verbose] [--force] [--dry-run] [--json] [--debug]',
    `  ${p.cyan('wait')}          <runId...> [--watch] [--mode all|any] [--timeout <ms>] [--json]`,
    `  ${p.cyan('hook')}          <install|status|uninstall> (--claude [--stop-hook] | --codex) [--dry-run] [--json]`,
    `  ${p.cyan('update-check')}  [--force] [--json]`,
    `  ${p.cyan('upgrade')}       [--force] [--version <ver|latest>] [--from <tarball>] [--sha256 <hex>] [--gemini-host] [--dry-run] [--json]`,
    `                ${p.dim(t('(无参时原地重注册当前目录；加 --version latest 在线拉取最新版)'))}`,
    `  ${p.cyan('rollback')}      [--to <ver>] [--restore-db-backup <path>] [--gemini-host] [--dry-run] [--json]`,
    `  ${p.cyan('doctor')}        [--strict] [--gemini-host] [--bundle [path]] [--json]`,
    `  ${p.cyan('status')}        [--json]`,
    t`  ${p.cyan('open')}          打开 Tensa 工作台面板 (macOS)`,
    t`  ${p.cyan('settings')}      打开 Tensa 设置面板 (macOS)`,
    t`  ${p.cyan('uninstall')}     [--force] [--json] 卸载托管配置与服务 (macOS)`,
    t`  ${p.cyan('--version, -v')} 显示版本信息`,
    t`  ${p.cyan('help, -h')}      显示此帮助信息`,
    '',
    p.bold(t('退出码:')),
    t('  0   成功或健康'),
    t('  1   执行失败或 doctor --strict 存在阻塞项'),
    t('  2   未知命令或非法参数'),
    t('  64  首次安装未选择任何客户端'),
    t('  69  非 macOS 平台不支持该 macOS 专属操作')
  ].join('\n');
}
