import { NON_MAC_SUPPORTED_SCOPE } from '../src/shared/constants.mjs';
import { execFileSync } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifyNativeHelper } from '../src/backends/gemini-desktop/native-helper.mjs';

export const UNSUPPORTED_PLATFORM_EXIT_CODE = 69;
export const SELECTION_REQUIRED_EXIT_CODE = 64;
export const UNSUPPORTED_PLATFORM_MESSAGE =
  '安装与服务管理仅支持 macOS。当前平台支持脚本构建、跨平台测试、诊断、状态查询和更新检查。';

const MACOS_ONLY_ACTIONS = new Set([
  '--hook-install', '--hook-status', '--hook-uninstall',
  '--install',
  '--upgrade',
  '--rollback',
  'rollback',
  '--uninstall',
  '--dry-run',
  '--open',
  '--settings',
  '--open-session',
  '--print-gemini-mcp'
]);

export function resolvePlatformCapabilities(platform = process.platform) {
  const isMacOS = platform === 'darwin';
  return {
    platform,
    isMacOS,
    platformSupported: isMacOS,
    supportedScope: isMacOS
      ? ['install', 'upgrade', 'rollback', 'status', 'update-check', 'uninstall', 'dry-run', 'doctor', 'panel', 'gemini-mcp', 'js-build', 'native-build', 'tests']
      : NON_MAC_SUPPORTED_SCOPE,
    capabilities: {
      install: isMacOS,
      upgrade: isMacOS,
      rollback: isMacOS,
      status: true,
      updateCheck: true,
      uninstall: isMacOS,
      dryRun: isMacOS,
      openPanel: isMacOS,
      printGeminiMcp: isMacOS,
      doctor: true,
      jsBuild: true,
      nativeBuild: isMacOS,
      portableTests: true
    }
  };
}

export function assertSupportedAction(action, capabilities = resolvePlatformCapabilities()) {
  if (capabilities?.platformSupported) return true;
  if (MACOS_ONLY_ACTIONS.has(action)) {
    throw Object.assign(new Error(UNSUPPORTED_PLATFORM_MESSAGE), {
      code: 'unsupported-platform',
      exitCode: UNSUPPORTED_PLATFORM_EXIT_CODE,
      action,
      platform: capabilities?.platform ?? process.platform
    });
  }
  return true;
}

export function resolveLaunchDomain({ platform = process.platform, getuid = process.getuid } = {}) {
  if (platform !== 'darwin' || typeof getuid !== 'function') return null;
  return `gui/${getuid()}`;
}

export function isExecutableFile(path) {
  try {
    if (typeof path !== 'string' || !path.startsWith('/') || !statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isReadableFile(path) {
  try {
    if (typeof path !== 'string' || !path.startsWith('/') || !statSync(path).isFile()) return false;
    accessSync(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function probeHostsysAbi(addonPath, { exec = execFileSync, nodePath = process.execPath } = {}) {
  try {
    const out = exec(nodePath, [
      '--input-type=commonjs',
      '-e',
      'process.stdout.write(JSON.stringify(require(process.argv[1]).hostsysAbi ?? null))',
      resolve(addonPath)
    ], { encoding: 'utf8', stdio: 'pipe', timeout: 3000, maxBuffer: 1024 });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

export function resolveBuildRequirements({
  geminiHost = false,
  settings = null,
  platform = process.platform
} = {}) {
  const geminiCfg = settings?.platforms?.['gemini-desktop'] || {};
  const hostMode = geminiCfg.hostMode ?? 'auto';
  // Decoupled from desktopDriver (which now defaults to 'native') so pure Claude/Codex installs are never blocked.
  const requireGeminiDriver = Boolean(geminiHost || hostMode === 'builtin');
  return {
    l1: true,
    l2: platform === 'darwin',
    l3: requireGeminiDriver,
    hostMode
  };
}

export function verifyLayer1CoreJs({ pluginRoot, requireHost = true } = {}) {
  const missing = [];
  const problems = [];
  const baseFiles = ['bin/tensa.mjs', 'dist/mcp-server.mjs', 'sidecars/core/main.mjs'];
  for (const rel of baseFiles) {
    if (!existsSync(join(pluginRoot, rel))) missing.push(rel);
  }

  let bridge = false;
  let dbWorker = false;
  let manifest = null;
  let bridgeProtocol = null;
  let buildId = null;

  if (requireHost) {
    const dist = join(pluginRoot, 'dist');
    dbWorker = isReadableFile(join(dist, 'db-worker.mjs'));
    if (!dbWorker) {
      missing.push('dist/db-worker.mjs');
      problems.push('Missing dist/db-worker.mjs');
    }
    bridge = isReadableFile(join(dist, 'mac-agent-bridge.mjs'));
    if (!bridge) {
      missing.push('dist/mac-agent-bridge.mjs');
      problems.push('Missing dist/mac-agent-bridge.mjs');
    }
    const manifestPath = join(dist, 'build-manifest.json');
    if (!existsSync(manifestPath)) {
      missing.push('dist/build-manifest.json');
      problems.push('Missing dist/build-manifest.json');
    } else {
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {
        manifest = null;
      }
      bridgeProtocol = manifest?.bridgeProtocol ?? null;
      buildId = typeof manifest?.buildId === 'string' && manifest.buildId.trim() ? manifest.buildId.trim() : null;
      if (!Number.isSafeInteger(bridgeProtocol) || bridgeProtocol < 1) {
        problems.push('dist/build-manifest.json requires bridgeProtocol >= 1');
      }
      if (!buildId) {
        problems.push('dist/build-manifest.json requires a non-empty buildId');
      }
    }
  }

  const ok = missing.length === 0 && problems.length === 0;
  return {
    layer: 'L1',
    ok,
    required: true,
    bridge,
    dbWorker,
    bridgeProtocol,
    buildId,
    missing,
    problems
  };
}

export function verifyLayer2MacNative({
  pluginRoot,
  platform = process.platform,
  requireHost = true,
  skipAbiProbe = false,
  probeAbi = probeHostsysAbi
} = {}) {
  if (platform !== 'darwin') {
    return {
      layer: 'L2',
      ok: true,
      required: false,
      skipped: true,
      hostsysAbi: null,
      missing: [],
      problems: []
    };
  }

  const missing = [];
  const problems = [];
  const addonPath = join(pluginRoot, 'dist/peercred.node');
  const launcherPath = join(pluginRoot, existsSync(join(pluginRoot, 'dist/tensa-launcher'))
    ? 'dist/tensa-launcher' : 'dist/subagents-launcher');

  if (!existsSync(addonPath)) missing.push('dist/peercred.node');
  if (!existsSync(launcherPath)) missing.push('dist/tensa-launcher');

  let hostsysAbi = null;
  if (skipAbiProbe) {
    if (!isReadableFile(addonPath) || !statSync(addonPath).size) problems.push('Invalid dist/peercred.node');
    if (!isExecutableFile(launcherPath) || !statSync(launcherPath).size) problems.push('Invalid dist/tensa-launcher');
  } else if (requireHost && existsSync(addonPath)) {
    hostsysAbi = probeAbi(addonPath);
    if (hostsysAbi !== 1) {
      problems.push('dist/peercred.node failed to load or hostsysAbi !== 1');
    }
  }

  return {
    layer: 'L2',
    ok: missing.length === 0 && problems.length === 0,
    required: true,
    skipped: false,
    hostsysAbi,
    missing,
    problems
  };
}

export function verifyLayer3GeminiDriver({
  pluginRoot,
  platform = process.platform,
  verifyHelper = verifyNativeHelper,
  required = false,
  legacyStrict = false
} = {}) {
  if (platform !== 'darwin') {
    return {
      layer: 'L3',
      ok: true,
      required: false,
      skipped: true,
      nativeHelper: null,
      axReader: null,
      missing: [],
      problems: [],
      warnings: []
    };
  }

  const helperPath = join(pluginRoot, 'dist/gemini-native-driver');
  const helperSrcPath = join(pluginRoot, 'src/backends/gemini-desktop/gemini-native-driver.swift');
  const helperStampPath = join(pluginRoot, 'dist/gemini-native-driver.stamp.json');
  const axReaderPath = join(pluginRoot, 'dist/gemini-ax-reader');
  const axReaderStampPath = join(pluginRoot, 'dist/gemini-ax-reader.stamp.json');

  const missing = [];
  const problems = [];
  const warnings = [];

  const helperExists = existsSync(helperPath);
  const sourceExists = existsSync(helperSrcPath);
  const stampExists = existsSync(helperStampPath);
  const verdict = verifyHelper(helperPath);
  const nativeOk = Boolean(helperExists && (!sourceExists || stampExists) && verdict?.ok);

  const axReader = {
    path: axReaderPath,
    exists: isExecutableFile(axReaderPath),
    stampExists: existsSync(axReaderStampPath)
  };
  if (!axReader.exists) {
    warnings.push('Optional dist/gemini-ax-reader is missing or not executable.');
  }

  if (legacyStrict) {
    if (!helperExists) missing.push('dist/gemini-native-driver');
    if (sourceExists && !stampExists) missing.push('dist/gemini-native-driver.stamp.json');
    if (!missing.length && !verdict?.ok) {
      problems.push(`dist/gemini-native-driver invalid: ${verdict?.reason || 'unknown'}`);
    }
    return {
      layer: 'L3',
      ok: missing.length === 0 && problems.length === 0,
      required: true,
      skipped: false,
      nativeHelper: { path: helperPath, ...verdict },
      axReader,
      missing,
      problems,
      warnings
    };
  }

  if (!required) {
    if (!nativeOk) {
      warnings.push(
        `Optional dist/gemini-native-driver check failed (${verdict?.reason || (sourceExists && !stampExists ? 'stamp-missing' : 'missing')}). Install Xcode Command Line Tools and run npm run build, or use a precompiled release package, if you plan to use Gemini desktop automation.`
      );
    }
    return {
      layer: 'L3',
      ok: true,
      required: false,
      skipped: false,
      nativeHelper: { path: helperPath, ...verdict },
      axReader,
      missing: [],
      problems: [],
      warnings
    };
  }

  // Required L3 validation: strictly verify native Swift helper and stamp.
  if (!helperExists) missing.push('dist/gemini-native-driver');
  if (sourceExists && !stampExists) missing.push('dist/gemini-native-driver.stamp.json');
  if (!verdict?.ok) {
    problems.push(`dist/gemini-native-driver check failed (${verdict?.reason || 'unknown'}). Install Xcode Command Line Tools and run npm run build, or use a precompiled release package.`);
  }

  return {
    layer: 'L3',
    ok: missing.length === 0 && problems.length === 0,
    required: true,
    skipped: false,
    nativeHelper: { path: helperPath, ...verdict },
    axReader,
    missing,
    problems,
    warnings
  };
}

export function detectClientCandidates({ paths = {}, configs = {} } = {}) {
  const detectedClients = [];
  if (paths.claude || configs.claude?.exists) detectedClients.push('claude');
  if (paths.codex || paths.Codex || paths.ChatGPT || configs.codex?.exists) detectedClients.push('codex');
  if (paths.Claude || configs['claude-desktop']?.exists) detectedClients.push('claude-desktop');

  if (paths.Antigravity || configs.antigravity?.registered) detectedClients.push('antigravity');
  const candidates = [...detectedClients];
  if (paths.Gemini) candidates.push('gemini-host');

  const recommendedCommands = ['tensa install --auto'];
  if (detectedClients.length > 0) {
    recommendedCommands.push(
      `tensa install ${detectedClients.map(c => `--${c}`).join(' ')}`
    );
  }
  if (paths.Gemini) {
    recommendedCommands.push('tensa install --gemini-host');
  }
  recommendedCommands.push('tensa install --service-only');

  return { detectedClients, candidates, recommendedCommands };
}
