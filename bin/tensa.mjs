#!/bin/sh
':' //; script="$0"; case "$script" in /*) ;; *) script="$PWD/$script";; esac
':' //; links=0; while [ -L "$script" ]; do links=$((links+1)); [ "$links" -le 40 ] || exit 1; link=$(/usr/bin/readlink "$script") || exit 1; case "$link" in /*) script="$link";; *) script="${script%/*}/$link";; esac; done
':' //; exec /bin/sh "${script%/*}/../scripts/run-node.sh" "$script" "$@"

import { classifyNetworkError, formatNetworkErrorCliLines, isNetworkError, toSafeNetworkPayload } from '../src/shared/network-error.mjs';
import { createCliTranslator } from '../src/i18n/cli.mjs';
import { execFileSync } from 'node:child_process';
import { runWait } from '../src/cli/wait.mjs';
import { formatCliError } from '../src/cli/errors.mjs';
import { inspectPluginOwnership } from '../src/cli/integrations.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDirectEntry } from '../src/cli/entry.mjs';
import { inspectCliPath, resolveInstallLayout, installedCommand, shouldOpenWorkbench } from '../src/cli/install-layout.mjs';
import { manage as defaultManage, probeOwnerHealth as defaultProbeOwnerHealth, staysResident } from '../src/cli/manager.mjs';
import {
  SELECTION_REQUIRED_EXIT_CODE,
  UNSUPPORTED_PLATFORM_EXIT_CODE,
  UNSUPPORTED_PLATFORM_MESSAGE
} from '../scripts/install-policy.mjs';
import { DEFAULT_LAUNCH_LABEL, NON_MAC_SUPPORTED_SCOPE, getDataPaths, getDefaultPluginDataDir, getPluginRoot, getTensaHomeDir } from '../src/shared/constants.mjs';
import { BUILD_ID, PLUGIN_VERSION } from '../src/shared/release.mjs';
import {
  checkForUpdates as defaultCheckForUpdates,
  rollbackRelease as defaultRollbackRelease,
  upgradeRelease as defaultUpgradeRelease
} from '../src/cli/updater.mjs';
import { createDoctorBundle as defaultCreateDoctorBundle } from '../src/cli/doctor-bundle.mjs';
import {
  formatBundleSummary,
  formatDoctorResult,
  formatHelp,
  formatInstallResult,
  formatRollbackResult,
  formatStatusResult,
  formatUninstallResult,
  formatUnsupportedPlatform,
  formatUpdateCheckResult,
  formatUpgradeResult
} from '../src/cli/format.mjs';

const MAC_ONLY_COMMANDS = new Set(['hook', 'install', 'upgrade', 'rollback', 'uninstall', 'open', 'settings']);
const KNOWN_COMMANDS = new Set([
  'wait', 'hook',
  'install',
  'update-check',
  'upgrade',
  'rollback',
  'doctor',
  'status',
  'open',
  'settings',
  'uninstall',
  'help'
]);

function readJsonOptional(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function upgradePlugin(home, pluginRoot, paths) {
  const link = join(home, '.gemini/config/plugins/tensa');
  const state = readJsonOptional(join(paths.stateDir, 'install-integrations-v1.json'));
  const plugin = inspectPluginOwnership(link, getTensaHomeDir(home), pluginRoot, state?.version === 1 ? state.antigravity : undefined);
  if (plugin.ownership === 'created') return link;
}

function readTextOptional(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return '';
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function parseCommandArgs(command, rawArgs, t) {
  const opts = { json: false };
  const boolFlags = new Set(['--json', '--debug']);
  const valueFlags = new Set();
  if (['upgrade', 'uninstall', 'update-check'].includes(command)) boolFlags.add('--force');
  let optionalBundle = false;

  switch (command) {
    case 'hook':
      if (rawArgs.includes('--help') || rawArgs.includes('-h')) return { ok: true, help: true, opts };
      opts.action = rawArgs.shift();
      for (const flag of ['--claude', '--codex', '--stop-hook', '--dry-run']) boolFlags.add(flag);
      break;
    case 'install':
      for (const flag of ['--open','--no-open','--verbose','--auto','--antigravity','--force','--claude-hook','--claude-stop-hook','--no-claude-hook']) boolFlags.add(flag);
      for (const f of ['--claude', '--codex', '--claude-desktop', '--gemini-host', '--no-gemini-host', '--service-only', '--dry-run']) {
        boolFlags.add(f);
      }
      break;
    case 'update-check':
    case 'status':
    case 'open':
    case 'settings':
    case 'uninstall':
      break;
    case 'upgrade':
      // --replace-version is internal (used by scripts/deploy-local.mjs).
      for (const f of ['--gemini-host', '--dry-run', '--replace-version']) boolFlags.add(f);
      for (const f of ['--version', '--from', '--sha256']) valueFlags.add(f);
      break;
    case 'rollback':
      for (const f of ['--dry-run', '--gemini-host']) boolFlags.add(f);
      for (const f of ['--to', '--restore-db-backup']) valueFlags.add(f);
      break;
    case 'doctor':
      for (const f of ['--strict', '--gemini-host']) boolFlags.add(f);
      optionalBundle = true;
      break;
    default:
      return { ok: false, error: `Unknown command: ${command}` };
  }

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];
    if (token === '--help' || token === '-h') {
      return { ok: true, help: true, opts };
    }

    if (optionalBundle && (token === '--bundle' || token.startsWith('--bundle='))) {
      opts.bundle = true;
      if (token.startsWith('--bundle=')) {
        const val = token.slice('--bundle='.length).trim();
        if (!val) return { ok: false, error: t('参数 --bundle= 必须提供非空路径，请运行 tensa help 查看用法。') };
        opts.bundlePath = val;
      } else if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith('-')) {
        opts.bundlePath = rawArgs[++i];
      }
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flagName = eqIdx > 0 ? token.slice(0, eqIdx) : token;

    if (boolFlags.has(flagName)) {
      if (eqIdx > 0) return { ok: false, error: t`参数 ${flagName} 不接受参数值，请运行 tensa help 查看用法。` };
      opts[flagName.slice(2)] = true;
      continue;
    }

    if (valueFlags.has(flagName)) {
      let val;
      if (eqIdx > 0) {
        val = token.slice(eqIdx + 1);
      } else {
        if (i + 1 >= rawArgs.length || rawArgs[i + 1].startsWith('-')) {
          return { ok: false, error: t`参数 ${flagName} 缺少参数值，请运行 tensa help 查看用法。` };
        }
        val = rawArgs[++i];
      }
      if (!val || !val.trim()) {
        return { ok: false, error: t`参数 ${flagName} 需要非空参数值，请运行 tensa help 查看用法。` };
      }
      opts[flagName.slice(2)] = val;
      continue;
    }

    return { ok: false, error: t`命令 "${command}" 不支持参数 "${token}"，请运行 tensa help 查看用法。` };
  }

  if (command === 'hook' && (!['install','status','uninstall'].includes(opts.action) || Boolean(opts.claude) === Boolean(opts.codex) || (opts.codex && opts['stop-hook']))) {
    return { ok: false, error: t('请运行 tensa hook <install|status|uninstall> --claude 或 --codex。') };
  }
  if (command === 'install') {
    const explicit = ['claude','codex','claude-desktop','antigravity','gemini-host'].some(k => opts[k]);
    const hook = opts['claude-hook'] || opts['claude-stop-hook'];
    if ((opts.open && opts['no-open']) || (opts['gemini-host'] && opts['no-gemini-host']) || (opts.auto && (opts['service-only'] || explicit)) || (hook && (opts['no-claude-hook'] || opts['service-only']))) {
      return { ok: false, error: t('安装选项互斥，请运行 tensa help。') };
    }
  }
  if (opts.sha256 && !opts.version && !opts.from) {
    return { ok: false, error: t('--sha256 需要同时指定 --version 或 --from。') };
  }
  if (command === 'upgrade' && opts.sha256 && !/^[0-9a-fA-F]{64}$/.test(opts.sha256)) {
    return { ok: false, error: t('参数 --sha256 必须是 64 位十六进制字符串。') };
  }

  return { ok: true, opts };
}

function writeLine(stream, text) {
  if (!stream || typeof stream.write !== 'function') return;
  const s = String(text ?? '');
  if (!s) return;
  stream.write(s.endsWith('\n') ? s : s + '\n');
}

function collectReadOnlyStatus({
  platform,
  home,
  pluginRoot,
  dataPaths,
  label,
  version,
  buildId,
  getuid,
  execLaunchctl,
  probeOwnerHealth,
  pidInfo,
  fetchImpl
}) {
  if (platform !== 'darwin') {
    return Promise.resolve({
      platform,
      platformSupported: false,
      status: 'unsupported-platform',
      supportedScope: [...NON_MAC_SUPPORTED_SCOPE]
    });
  }

  const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const plistText = readTextOptional(plistPath);
  const universalManifest = readJsonOptional(join(dataPaths.stateDir, 'universal-install.json'));
  const installed = Boolean(universalManifest || plistText);
  const keepAlive = /<key>KeepAlive<\/key>\s*<true\s*\/>/.test(plistText);
  const clients = Array.isArray(universalManifest?.clients) ? universalManifest.clients : [];

  if (readJsonOptional(join(dataPaths.stateDir, 'install-integrations-v1.json'))?.antigravity?.enabled) clients.push('antigravity');
  const buildManifest = readJsonOptional(join(pluginRoot, 'dist', 'build-manifest.json'));
  const expectedBuildId = buildManifest?.buildId ?? buildId ?? null;

  let serviceLoaded = false;
  let launchState = '';
  const uid = typeof getuid === 'function' ? getuid() : null;
  const service = uid !== null && uid !== undefined ? `gui/${uid}/${label}` : '';

  try {
    if (typeof execLaunchctl === 'function') {
      launchState = String(execLaunchctl('print', service) || '');
      serviceLoaded = Boolean(launchState);
    } else if (service) {
      launchState = String(execFileSync('/bin/launchctl', ['print', service], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000
      }) || '');
      serviceLoaded = true;
    }
  } catch {
    serviceLoaded = false;
    launchState = '';
  }

  return probeOwnerHealth({
    installed,
    serviceLoaded,
    launchState,
    keepAlive,
    daemonJsonPath: dataPaths.daemonJson,
    expectedBuildId,
    ...(pidInfo ? { pidInfo } : {}),
    ...(fetchImpl ? { fetchImpl } : {})
  }).then(serviceState => ({
    platform,
    platformSupported: true,
    version,
    buildId: expectedBuildId,
    installed,
    serviceLoaded,
    clients,
    status: serviceState.status,
    serviceState,
    health: serviceState.health ?? null
  }));
}

export async function runCli(argv = [], deps = {}) {
  const {
    manage = defaultManage,
    probeOwnerHealth = defaultProbeOwnerHealth,
    checkForUpdates = defaultCheckForUpdates,
    upgradeRelease = defaultUpgradeRelease,
    rollbackRelease = defaultRollbackRelease,
    createDoctorBundle = defaultCreateDoctorBundle,
    platform = process.platform,
    home = homedir(),
    pluginRoot = getPluginRoot(),
    dataPaths = getDataPaths(home === homedir() ? undefined : getDefaultPluginDataDir(home), { home }),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    isTTY = Boolean(stdout?.isTTY),
    version = PLUGIN_VERSION,
    buildId = BUILD_ID,
    label = DEFAULT_LAUNCH_LABEL,
    getuid = process.getuid,
    execLaunchctl,
    pidInfo,
    fetchImpl
  } = deps;

  let args = Array.isArray(argv) ? argv : [];
  const wantsJsonGlobal = args.includes('--json');

  const emitJson = obj => writeLine(stdout, JSON.stringify(obj));

  const invalid = error => {
    if (wantsJsonGlobal) emitJson({ ok: false, code: 'invalid-arguments', error, exitCode: 2 });
    else writeLine(stderr, error);
    return { exitCode: 2 };
  };
  const versionFlag = args[0] === '--version' || args[0] === '-v';
  if (versionFlag && args.slice(1).every(arg => arg === '--json')) {
    const payload = { version, buildId: buildId ?? null };
    if (wantsJsonGlobal) emitJson(payload);
    else writeLine(stdout, buildId ? `tensa v${version} (${buildId})` : `tensa v${version}`);
    return { exitCode: 0, data: payload };
  }

  const t = createCliTranslator({ env, home, platform });
  const fmtOpts = { t, env, isTTY, home };
  const helpArgs = args.filter(arg => arg !== '--json');
  if (!helpArgs.length || ['help', '--help', '-h'].includes(helpArgs[0])) args = helpArgs;
  // No args or top-level help
  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    if (args.length > 1 && !(args[0] === 'help' && args.length === 2 && KNOWN_COMMANDS.has(args[1]))) {
      return invalid(t`help 不支持参数：${args.slice(1).join(' ')}，请运行 tensa help 查看用法。`);
    }
    if (wantsJsonGlobal) emitJson({ help: formatHelp({ ...fmtOpts, color: false }) });
    else writeLine(stdout, formatHelp(fmtOpts));
    return { exitCode: 0 };
  }

  const [command, ...restArgs] = args;
  if (versionFlag) return invalid(t`--version 不支持参数：${restArgs.filter(a => a !== '--json').join(' ')}，请运行 tensa help 查看用法。`);
  if (!KNOWN_COMMANDS.has(command)) return invalid(`Unknown command: ${command}. Run "tensa help" for usage.`);

  if (command === 'wait') {
    if (wantsJsonGlobal && (restArgs.includes('--help') || restArgs.includes('-h'))) {
      return runWait(['--help'], { stdout: { write: help => emitJson({ help: help.trim() }) }, env, home, t });
    }
    return runWait(restArgs.filter(a => a !== '--debug'), { ...deps, stdout, stderr, dataPaths, env, home, t });
  }
  const parsed = parseCommandArgs(command, restArgs, t);
  if (!parsed.ok) return invalid(parsed.error);
  if (parsed.help) {
    if (wantsJsonGlobal) emitJson({ help: formatHelp({ ...fmtOpts, color: false }) });
    else writeLine(stdout, formatHelp(fmtOpts));
    return { exitCode: 0 };
  }

  const { opts } = parsed;
  const asJson = Boolean(opts.json);

  // Non-macOS platform gate for macOS-only commands
  if (platform !== 'darwin' && MAC_ONLY_COMMANDS.has(command)) {
    const payload = {
      ok: false,
      action: command,
      platform,
      platformSupported: false,
      exitCode: UNSUPPORTED_PLATFORM_EXIT_CODE,
      supportedScope: [...NON_MAC_SUPPORTED_SCOPE],
      message: UNSUPPORTED_PLATFORM_MESSAGE
    };
    if (asJson) {
      emitJson(payload);
    } else {
      writeLine(stderr, formatUnsupportedPlatform(payload, fmtOpts));
    }
    return { exitCode: UNSUPPORTED_PLATFORM_EXIT_CODE, data: payload };
  }

  const manageOpts = {
    env, t, dryRun: Boolean(opts['dry-run']),
    home,
    paths: dataPaths,
    label,
    pluginRoot,
    platform,
    ...(typeof execLaunchctl === 'function' ? { ctl: execLaunchctl } : {}),
    ...(typeof getuid === 'function' ? { getuid } : {}),
    ...(pidInfo ? { pidInfo } : {}),
    ...(fetchImpl ? { fetchImpl } : {})
  };

  try {
    switch (command) {
      case 'hook': {
        const result = await manage(['--hook-' + opts.action, ...(opts.codex ? ['--codex'] : []), ...(opts['stop-hook'] ? ['--claude-stop-hook'] : [])], manageOpts);
        if (asJson) emitJson(result);
        else if (opts.codex) writeLine(stdout, (result.dryRun ? '[DRY-RUN] ' : '') + (result.enabled
          ? t('工作中提醒 Codex 已安装。首次请在 Codex 的 /hooks 中确认信任。Codex 空闲时无法叫醒它。')
          : t('工作中提醒 Codex 未启用。')));
        else writeLine(stdout, (result.dryRun ? '[DRY-RUN] ' : '') + (!result.enabled ? t('Claude 任务提醒：未启用')
            : result.wakes ? t('Claude 任务提醒：已启用，子任务做完会自动叫醒主对话')
              : result.stopHook ? t('Claude 任务提醒：已启用，主对话停下前会先取回结果')
              : t('Claude 任务提醒：已启用，下次说话时提醒')));
        return { exitCode: result.exitCode ?? 0, data: result };
      }
      case 'install': {
        const manageArgs = ['--install'];
        for (const f of ['claude', 'codex', 'claude-desktop', 'gemini-host', 'no-gemini-host', 'service-only', 'auto', 'antigravity', 'force', 'claude-hook', 'claude-stop-hook', 'no-claude-hook']) {
          if (opts[f]) manageArgs.push(`--${f}`);
        }
        const result = await manage(manageArgs, { ...manageOpts, loginDetails: asJson || Boolean(opts.verbose) });
        const enriched = opts['dry-run'] ? { ...result, dryRun: true } : result;
        const exitCode = enriched?.selectionRequired
          ? (typeof enriched.exitCode === 'number' ? enriched.exitCode : SELECTION_REQUIRED_EXIT_CODE)
          : (typeof enriched?.exitCode === 'number' ? enriched.exitCode : 0);
        if (!exitCode && !opts['dry-run'] && shouldOpenWorkbench({
          first: env.TENSA_FIRST_SETUP === '1', isTTY, env, open: opts.open, noOpen: opts['no-open'],
          graphical: deps.graphical
        })) {
          try { await manage(['--open'], manageOpts); enriched.openRequested = true; }
          catch { enriched.openRequested = false; }
        }
        if (asJson) emitJson(enriched);
        else writeLine(stdout, formatInstallResult(enriched, { ...fmtOpts, verbose: opts.verbose,
          command: installedCommand({ home, registrationRoot: result.registrationRoot ?? pluginRoot }) }));
        return { exitCode, data: enriched };
      }

      case 'update-check': {
        const result = await checkForUpdates({
          env,
          force: Boolean(opts.force),
          cachePath: dataPaths.cliUpdateCacheJson,
          currentVersion: version,
          currentBuildId: buildId,
          ...(fetchImpl ? { fetchImpl } : {})
        });
        const exitCode = result?.ok === false ? 1 : 0;
        if (asJson) emitJson(result);
        else writeLine(stdout, formatUpdateCheckResult(result, fmtOpts));
        return { exitCode, data: result };
      }

      case 'upgrade': {
        const isReleaseUpgrade = Boolean(opts.version || opts.from);
        let result;
        if (isReleaseUpgrade) {
          const pluginLinkPath = upgradePlugin(home, pluginRoot, dataPaths);
          result = await upgradeRelease({
            env, t,
            version: opts.version,
            fromTarball: opts.from,
            force: Boolean(opts.force),
            replaceVersion: Boolean(opts['replace-version']),
            dbPath: dataPaths.stateDb,
            expectedSha256: opts.sha256,
            dryRun: Boolean(opts['dry-run']),
            geminiHost: Boolean(opts['gemini-host']) || staysResident({ home, settingsPath: dataPaths.settingsJson }),
            home,
            ...(pluginLinkPath ? { pluginLinkPath } : {}),
            dataDir: dataPaths.root,
            ...(fetchImpl ? { fetchImpl } : {})
          });
        } else {
          const manageArgs = ['--upgrade'];
          if (opts.force) manageArgs.push('--force');
          if (opts['gemini-host']) manageArgs.push('--gemini-host');
          result = await manage(manageArgs, manageOpts);
          if (opts['dry-run']) result = { ...result, dryRun: true };
        }
        const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : (result?.ok === false ? 1 : 0);
        if (asJson) emitJson(result);
        else writeLine(stdout, formatUpgradeResult(result, fmtOpts));
        return { exitCode, data: result };
      }

      case 'rollback': {
        const pluginLinkPath = upgradePlugin(home, pluginRoot, dataPaths);
        const result = await rollbackRelease({
          env, t,
          toVersion: opts.to,
          restoreDbBackup: opts['restore-db-backup'],
          dryRun: Boolean(opts['dry-run']),
          geminiHost: Boolean(opts['gemini-host']) || staysResident({ home, settingsPath: dataPaths.settingsJson }),
          home,
          ...(pluginLinkPath ? { pluginLinkPath } : {}),
          dbPath: dataPaths.stateDb,
          dataDir: dataPaths.root
        });
        const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : (result?.ok === false ? 1 : 0);
        if (asJson) emitJson(result);
        else writeLine(stdout, formatRollbackResult(result, fmtOpts));
        return { exitCode, data: result };
      }

      case 'doctor': {
        const manageArgs = ['--doctor'];
        if (opts.strict) manageArgs.push('--strict');
        if (opts['gemini-host']) manageArgs.push('--gemini-host');
        const report = await manage(manageArgs, manageOpts);
        let out = report;
        if (opts.bundle) {
          try {
            const bundle = await createDoctorBundle({
              env, t,
              outputPath: opts.bundlePath,
              doctorReport: report,
              pluginRoot,
              dataPaths,
              home,
              label,
              platform,
              execLaunchctl,
              stderr
            });
            out = { ...report, bundle };
          } catch (error) {
            out = { ...report, bundleError: error.message, exitCode: report.exitCode || 1 };
          }
        }
        const exitCode = typeof out?.exitCode === 'number' ? out.exitCode : 0;
        if (asJson) {
          emitJson(out);
        } else {
          writeLine(stdout, formatDoctorResult(out, fmtOpts));
          if (out.bundleError) writeLine(stderr, t`诊断打包失败：${out.bundleError}`);
        }
        return { exitCode, data: out };
      }

      case 'status': {
        const statusObj = await collectReadOnlyStatus({
          platform,
          home,
          pluginRoot,
          dataPaths,
          label,
          version,
          buildId,
          getuid,
          execLaunchctl,
          probeOwnerHealth,
          pidInfo,
          fetchImpl
        });
        Object.assign(statusObj, resolveInstallLayout({ home, pluginRoot, env, t }), inspectCliPath({ home, env }));
        if (asJson) emitJson(statusObj);
        else writeLine(stdout, formatStatusResult(statusObj, fmtOpts));
        return { exitCode: 0, data: statusObj };
      }

      case 'open':
      case 'settings':
      case 'uninstall': {
        const result = await manage([`--${command}`, ...(opts.force ? ['--force'] : [])], manageOpts);
        const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : 0;
        if (asJson) {
          emitJson(result);
        } else if (command === 'uninstall') {
          const kept = [dataPaths.root, join(home, '.local', 'share', 'tensa')].filter(path => existsSync(path));
          writeLine(stdout, formatUninstallResult({ ...result, kept }, fmtOpts));
        } else {
          writeLine(stdout, command === 'settings' ? t('已请求打开 Tensa 设置面板。') : t('已请求打开 Tensa 工作台面板。'));
        }
        return { exitCode, data: result };
      }

      default:
        return { exitCode: 2 };
    }
  } catch (err) {
    const exitCode = typeof err?.exitCode === 'number' ? err.exitCode : 1;
    let netErr = null;
    if (isNetworkError(err)) netErr = err;
    else if (isNetworkError(err?.cause)) netErr = err.cause;
    else if (err?.cause && err.message === 'fetch failed') netErr = classifyNetworkError(err);
    const formatted = formatCliError(err, { command, debug: opts.debug, env, home, isTTY, stderr, t });
    let message = netErr ? netErr.summary : formatted;
    if (!asJson && command === 'install') {
      const cli = installedCommand({ home, registrationRoot: resolveInstallLayout({ home, pluginRoot, env, t }).registrationRoot });
      message = message.replace(/\btensa (?=install|hook|status|doctor|open|help)/g, () => cli + ' ');
      if (!err.code && !opts.verbose && !opts.debug && !netErr)
        message = t`安装中断，请退出相关应用后再试。查看原因请运行 ${cli} doctor。`;
    }
    if (asJson) {
      emitJson({
        ok: false,
        command,
        error: message,
        ...(err?.code === 'config-json-invalid' ? { client: err.client, configPath: err.configPath, line: err.line, column: err.column } : {}),
        ...(err?.rollback ? { rollback: err.rollback } : {}),
        ...(netErr ? { code: netErr.code, network: toSafeNetworkPayload(netErr) }
          : err?.code ? { code: err.code } : {}),
        exitCode
      });
    } else if (netErr) {
      for (const line of formatNetworkErrorCliLines(netErr, { command, t })) writeLine(stderr, line);
      if (err.rollback && (command !== 'install' || opts.verbose || !err.rollback.restored)) writeLine(stderr, t`回滚结果：${JSON.stringify(err.rollback)}`);
    } else if (exitCode === UNSUPPORTED_PLATFORM_EXIT_CODE) {
      writeLine(stderr, formatUnsupportedPlatform({ action: command, platform, message }, fmtOpts));
    } else {
      writeLine(stderr, t`错误：${message}`);
      if (err.rollback && (command !== 'install' || opts.verbose || !err.rollback.restored)) writeLine(stderr, t`回滚结果：${JSON.stringify(err.rollback)}`);
    }
    return { exitCode, error: message };
  }
}

export { formatBundleSummary };

if (isDirectEntry(import.meta.url, 'tensa.mjs')) {
  runCli(process.argv.slice(2)).then(({ exitCode }) => {
    process.exitCode = exitCode;
  }).catch(err => {
    const args = process.argv.slice(2);
    const error = formatCliError(err, { command: args[0], debug: args.includes('--debug') });
    process.exitCode = err?.exitCode ?? 1;
    if (args.includes('--json')) writeLine(process.stdout, JSON.stringify({ ok: false, code: err?.code, error, exitCode: process.exitCode }));
    else writeLine(process.stderr, error);
  });
}
