// Non-personalized host configuration and strict whitelist child environment builder.

import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { getPluginDataDir } from '../shared/constants.mjs';
import { ToolError } from './errors.mjs';

export const DEFAULT_SHELL = '/bin/zsh';
export const DEFAULT_PATH_DIRS = Object.freeze([
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin'
]);

export const PROXY_KEYS = Object.freeze([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy'
]);

const PASSTHROUGH_EXACT = new Set([
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TZ',
  'DEVELOPER_DIR',
  'SDKROOT'
]);

const PASSTHROUGH_PREFIXES = Object.freeze(['XDG_', 'HOMEBREW_']);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INSPECTED_TOOLS = Object.freeze([
  'node', 'npm', 'npx', 'brew', 'git', 'rg', 'clang', 'docker', 'python3'
]);

function isExecutableFile(candidate) {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectBinary(name, pathDirs = DEFAULT_PATH_DIRS) {
  if (typeof name !== 'string' || !name || name.includes('/')) return null;
  for (const dir of pathDirs) {
    if (typeof dir !== 'string' || !dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

export function detectRg(pathDirs = null, home = homedir()) {
  const dirs = [];
  if (Array.isArray(pathDirs)) dirs.push(...pathDirs);
  dirs.push(join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  const envPath = typeof process.env.PATH === 'string' ? process.env.PATH.split(':') : [];
  for (const dir of envPath) {
    if (dir && dir.startsWith('/')) dirs.push(dir);
  }
  const seen = new Set();
  const unique = [];
  for (const dir of dirs) {
    if (!seen.has(dir)) {
      seen.add(dir);
      unique.push(dir);
    }
  }
  return detectBinary('rg', unique);
}

export function inspectTools(pathDirs = DEFAULT_PATH_DIRS) {
  const result = {};
  for (const name of INSPECTED_TOOLS) {
    result[name] = detectBinary(name, pathDirs);
  }
  return result;
}

function buildDefaultPathDirs(home) {
  const candidates = [
    join(home, '.local', 'bin'),
    ...DEFAULT_PATH_DIRS
  ];
  const seen = new Set();
  const dirs = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    try {
      if (statSync(dir).isDirectory()) dirs.push(dir);
    } catch {
      // Ignore nonexistent directories.
    }
  }
  return dirs.length > 0 ? dirs : [...DEFAULT_PATH_DIRS];
}

function parseProxySettings(raw) {
  const rawUrl = raw.proxyUrl ?? raw.proxy_url ?? null;
  let proxyUrl = null;
  let proxyHost = raw.proxyHost ?? raw.proxy_host ?? null;
  let proxyPort = raw.proxyPort ?? raw.proxy_port ?? null;

  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    proxyUrl = rawUrl.trim();
    try {
      const parsed = new URL(proxyUrl);
      if (!proxyHost && parsed.hostname) proxyHost = parsed.hostname;
      if (proxyPort == null && parsed.port) {
        const n = Number(parsed.port);
        if (Number.isInteger(n) && n > 0 && n <= 65535) proxyPort = n;
      }
    } catch {
      // Keep raw proxyUrl; caller may supply non-URL format or test error handling.
    }
  } else if (typeof proxyHost === 'string' && proxyHost.trim() && Number.isInteger(proxyPort)) {
    proxyHost = proxyHost.trim();
    proxyUrl = `http://${proxyHost}:${proxyPort}`;
  }

  return { proxyUrl, proxyHost, proxyPort };
}

export function resolveConfig(rawConfig = {}) {
  const home = resolve(String(rawConfig.home || homedir()));
  const stateDir = resolve(String(rawConfig.stateDir || rawConfig.state || join(home, '.mac-agent-host')));
  const pluginDataDir = resolve(String(rawConfig.pluginDataDir || getPluginDataDir()));
  const rawPathDirs = rawConfig.pathDirs ?? rawConfig.path_dirs;
  const pathDirs = Array.isArray(rawPathDirs) && rawPathDirs.length > 0
    ? rawPathDirs.filter(d => typeof d === 'string' && d.trim()).map(d => d.trim())
    : buildDefaultPathDirs(home);

  const { proxyUrl, proxyHost, proxyPort } = parseProxySettings(rawConfig);

  let rgBin;
  if (Object.hasOwn(rawConfig, 'rgBin')) {
    rgBin = rawConfig.rgBin;
  } else if (Object.hasOwn(rawConfig, 'rg_bin')) {
    rgBin = rawConfig.rg_bin;
  } else if (rawConfig.tools && Object.hasOwn(rawConfig.tools, 'rg')) {
    rgBin = rawConfig.tools.rg;
  } else {
    rgBin = detectRg(pathDirs, home);
  }

  const tools = rawConfig.tools && typeof rawConfig.tools === 'object'
    ? { ...rawConfig.tools }
    : inspectTools(pathDirs);
  if (Object.hasOwn(rawConfig, 'rgBin') || Object.hasOwn(rawConfig, 'rg_bin')) {
    tools.rg = rgBin;
  }

  const icloudPath = rawConfig.icloudPath ?? rawConfig.icloud_path ?? null;

  return {
    home,
    stateDir,
    pluginDataDir,
    pathDirs,
    proxyUrl,
    proxyHost,
    proxyPort,
    rgBin: typeof rgBin === 'string' && rgBin ? rgBin : null,
    tools,
    icloudPath: typeof icloudPath === 'string' && icloudPath.trim() ? resolve(icloudPath.trim()) : null,
    shell: typeof rawConfig.shell === 'string' && rawConfig.shell ? rawConfig.shell : DEFAULT_SHELL
  };
}

function isValidEnvString(value) {
  return typeof value === 'string' && !value.includes('\0') && value.isWellFormed();
}

function isWhitelistedPassthroughKey(key) {
  if (PASSTHROUGH_EXACT.has(key)) return true;
  return PASSTHROUGH_PREFIXES.some(prefix => key.startsWith(prefix));
}

export function buildMacHostChildEnv({
  config,
  runCtx = null,
  useProxy = false,
  callerEnv = null,
  extraEnv = null,
  nativeOnly = false,
  sourceEnv = process.env
} = {}) {
  const cfg = config || resolveConfig();
  // Always start from an empty object — never copy daemon process.env.
  const env = {};

  // 1. Baseline environment
  env.HOME = String(cfg.home);
  env.PATH = Array.isArray(cfg.pathDirs) && cfg.pathDirs.length > 0
    ? cfg.pathDirs.join(':')
    : DEFAULT_PATH_DIRS.join(':');
  env.LANG = 'en_US.UTF-8';
  env.LC_ALL = 'en_US.UTF-8';
  env.SHELL = cfg.shell || DEFAULT_SHELL;
  env.TERM = isValidEnvString(sourceEnv?.TERM) ? sourceEnv.TERM : 'dumb';

  // 2. Whitelisted passthrough variables from daemon environment
  if (sourceEnv && typeof sourceEnv === 'object') {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (isWhitelistedPassthroughKey(key) && isValidEnvString(value)) {
        env[key] = value;
      }
    }
  }

  // 3. On-demand proxy injection
  if (useProxy) {
    if (!cfg.proxyUrl) {
      throw new ToolError('use_proxy was requested, but no proxyUrl is configured.');
    }
    env.http_proxy = cfg.proxyUrl;
    env.HTTP_PROXY = cfg.proxyUrl;
    env.https_proxy = cfg.proxyUrl;
    env.HTTPS_PROXY = cfg.proxyUrl;
    env.all_proxy = cfg.proxyUrl;
    env.ALL_PROXY = cfg.proxyUrl;
    env.no_proxy = '127.0.0.1,localhost,::1';
    env.NO_PROXY = '127.0.0.1,localhost,::1';
  }

  // 4. Validated callerEnv (skipped for native-only tools)
  if (!nativeOnly && callerEnv !== null && callerEnv !== undefined) {
    if (typeof callerEnv !== 'object' || Array.isArray(callerEnv)) {
      throw new ToolError('env must map environment variable names to strings.');
    }
    for (const [key, value] of Object.entries(callerEnv)) {
      if (!ENV_KEY_RE.test(key) || typeof value !== 'string') {
        throw new ToolError('env must map environment variable names to strings.');
      }
      if (!isValidEnvString(value)) {
        throw new ToolError('env contains invalid text.');
      }
      env[key] = value;
    }
  }

  // 5. Internal extraEnv (e.g. SUBAGENT_SHOTS, RIPGREP_CONFIG_PATH)
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (isValidEnvString(value)) {
        env[key] = value;
      }
    }
  }

  // 6. Force-override subagent attribution env vars last so callerEnv cannot tamper with them
  if (runCtx) {
    const runId = runCtx.runId ?? runCtx.run_id;
    const depth = runCtx.depth ?? 0;
    if (runId !== undefined && runId !== null) {
      env.AGY_SUBAGENT_RUN_ID = String(runId);
    }
    env.AGY_SUBAGENT_DEPTH = String(depth);
  }

  return env;
}
