#!/usr/bin/env node
import { classifyNetworkError, formatNetworkErrorCliLines, isNetworkError, toSafeNetworkPayload } from '../src/shared/network-error.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDirectEntry } from '../src/cli/entry.mjs';
import { inspectCliPath, resolveInstallLayout } from '../src/cli/install-layout.mjs';
import { manage as defaultManage, probeOwnerHealth as defaultProbeOwnerHealth, staysResident } from '../src/cli/manager.mjs';
import {
  SELECTION_REQUIRED_EXIT_CODE,
  UNSUPPORTED_PLATFORM_EXIT_CODE,
  UNSUPPORTED_PLATFORM_MESSAGE
} from '../scripts/install-policy.mjs';
import { DEFAULT_LAUNCH_LABEL, NON_MAC_SUPPORTED_SCOPE, getDataPaths, getDefaultPluginDataDir, getPluginRoot } from '../src/shared/constants.mjs';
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

const MAC_ONLY_COMMANDS = new Set(['install', 'upgrade', 'rollback', 'uninstall', 'open', 'settings']);
const KNOWN_COMMANDS = new Set([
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

function readTextOptional(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return '';
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function parseCommandArgs(command, rawArgs) {
  const opts = { json: false };
  const boolFlags = new Set(['--json']);
  const valueFlags = new Set();
  if (['upgrade', 'uninstall', 'update-check'].includes(command)) boolFlags.add('--force');
  let optionalBundle = false;

  switch (command) {
    case 'install':
      for (const f of ['--claude', '--codex', '--claude-desktop', '--gemini-host', '--service-only', '--dry-run']) {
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
        if (!val) return { ok: false, error: 'Flag --bundle= requires a non-empty path.' };
        opts.bundlePath = val;
      } else if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith('-')) {
        opts.bundlePath = rawArgs[++i];
      }
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flagName = eqIdx > 0 ? token.slice(0, eqIdx) : token;

    if (boolFlags.has(flagName)) {
      if (eqIdx > 0) return { ok: false, error: `Flag ${flagName} does not accept a value.` };
      opts[flagName.slice(2)] = true;
      continue;
    }

    if (valueFlags.has(flagName)) {
      let val;
      if (eqIdx > 0) {
        val = token.slice(eqIdx + 1);
      } else {
        if (i + 1 >= rawArgs.length || rawArgs[i + 1].startsWith('-')) {
          return { ok: false, error: `Flag ${flagName} requires a value.` };
        }
        val = rawArgs[++i];
      }
      if (!val || !val.trim()) {
        return { ok: false, error: `Flag ${flagName} requires a non-empty value.` };
      }
      opts[flagName.slice(2)] = val;
      continue;
    }

    return { ok: false, error: `Unknown or invalid argument for "${command}": ${token}` };
  }

  if (opts.sha256 && !opts.version && !opts.from) {
    return { ok: false, error: '--sha256 需要同时指定 --version 或 --from。' };
  }
  if (command === 'upgrade' && opts.sha256 && !/^[0-9a-fA-F]{64}$/.test(opts.sha256)) {
    return { ok: false, error: 'Flag --sha256 must be a 64-character hex string.' };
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

  const fmtOpts = { env, isTTY };
  const args = Array.isArray(argv) ? argv : [];
  const wantsJsonGlobal = args.includes('--json');

  const emitJson = obj => writeLine(stdout, JSON.stringify(obj));

  // No args or top-level help
  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    if (args.length > 1 && !(args[0] === 'help' && args.length === 2 && KNOWN_COMMANDS.has(args[1]))) {
      const msg = `Unexpected argument for help: ${args.slice(1).join(' ')}`;
      if (wantsJsonGlobal) emitJson({ ok: false, error: msg, exitCode: 2 });
      else writeLine(stderr, msg);
      return { exitCode: 2 };
    }
    writeLine(stdout, formatHelp(fmtOpts));
    return { exitCode: 0 };
  }

  // Version flags
  if (args[0] === '--version' || args[0] === '-v') {
    const rest = args.slice(1);
    const invalid = rest.filter(a => a !== '--json');
    if (invalid.length > 0) {
      const msg = `Unknown argument for --version: ${invalid.join(' ')}`;
      if (wantsJsonGlobal) emitJson({ ok: false, error: msg, exitCode: 2 });
      else writeLine(stderr, msg);
      return { exitCode: 2 };
    }
    const payload = { version, buildId: buildId ?? null };
    if (rest.includes('--json')) {
      emitJson(payload);
    } else {
      writeLine(stdout, buildId ? `tensa v${version} (${buildId})` : `tensa v${version}`);
    }
    return { exitCode: 0, data: payload };
  }

  const [command, ...restArgs] = args;
  if (!KNOWN_COMMANDS.has(command)) {
    const msg = `Unknown command: ${command}. Run "tensa help" for usage.`;
    if (wantsJsonGlobal) emitJson({ ok: false, error: msg, exitCode: 2 });
    else writeLine(stderr, msg);
    return { exitCode: 2 };
  }

  const parsed = parseCommandArgs(command, restArgs);
  if (!parsed.ok) {
    if (wantsJsonGlobal) emitJson({ ok: false, error: parsed.error, exitCode: 2 });
    else writeLine(stderr, parsed.error);
    return { exitCode: 2 };
  }
  if (parsed.help) {
    writeLine(stdout, formatHelp(fmtOpts));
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
    env, dryRun: Boolean(opts['dry-run']),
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
      case 'install': {
        const manageArgs = ['--install'];
        for (const f of ['claude', 'codex', 'claude-desktop', 'gemini-host', 'service-only']) {
          if (opts[f]) manageArgs.push(`--${f}`);
        }
        const result = await manage(manageArgs, manageOpts);
        const enriched = opts['dry-run'] ? { ...result, dryRun: true } : result;
        const exitCode = enriched?.selectionRequired
          ? (typeof enriched.exitCode === 'number' ? enriched.exitCode : SELECTION_REQUIRED_EXIT_CODE)
          : (typeof enriched?.exitCode === 'number' ? enriched.exitCode : 0);
        if (asJson) emitJson(enriched);
        else writeLine(stdout, formatInstallResult(enriched, fmtOpts));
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
          const pluginDir = join(home, '.gemini', 'config', 'plugins', 'tensa');
          const pluginLinkPath = lstatSync(pluginDir, { throwIfNoEntry: false })?.isSymbolicLink() ? pluginDir : undefined;
          result = await upgradeRelease({
            env,
            version: opts.version,
            fromTarball: opts.from,
            force: Boolean(opts.force),
            replaceVersion: Boolean(opts['replace-version']),
            dbPath: dataPaths.stateDb,
            expectedSha256: opts.sha256,
            dryRun: Boolean(opts['dry-run']),
            geminiHost: Boolean(opts['gemini-host']),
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
        const pluginDir = join(home, '.gemini', 'config', 'plugins', 'tensa');
        const pluginLinkPath = lstatSync(pluginDir, { throwIfNoEntry: false })?.isSymbolicLink() ? pluginDir : undefined;
        const result = await rollbackRelease({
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
              env,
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
          if (out.bundleError) writeLine(stderr, '诊断打包失败：' + out.bundleError);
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
        Object.assign(statusObj, resolveInstallLayout({ home, pluginRoot }), inspectCliPath({ home, env }));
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
          writeLine(stdout, command === 'settings' ? '已请求打开 Tensa 设置面板。' : '已请求打开 Tensa 工作台面板。');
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
    const message = netErr ? netErr.summary : String(err?.message || err).split('\n')[0];
    if (asJson) {
      emitJson({
        ok: false,
        command,
        error: message,
        ...(err?.rollback ? { rollback: err.rollback } : {}),
        ...(netErr ? { code: netErr.code, network: toSafeNetworkPayload(netErr) }
          : err?.code ? { code: err.code } : {}),
        exitCode
      });
    } else if (netErr) {
      for (const line of formatNetworkErrorCliLines(netErr, { command })) writeLine(stderr, line);
      if (err.rollback) writeLine(stderr, '回滚结果：' + JSON.stringify(err.rollback));
    } else if (exitCode === UNSUPPORTED_PLATFORM_EXIT_CODE) {
      writeLine(stderr, formatUnsupportedPlatform({ action: command, platform, message }, fmtOpts));
    } else {
      writeLine(stderr, `错误：${message}`);
      if (err.rollback) writeLine(stderr, '回滚结果：' + JSON.stringify(err.rollback));
    }
    return { exitCode, error: message };
  }
}

export { formatBundleSummary };

if (isDirectEntry(import.meta.url, 'tensa.mjs')) {
  runCli(process.argv.slice(2)).then(({ exitCode }) => {
    process.exitCode = exitCode;
  });
}
