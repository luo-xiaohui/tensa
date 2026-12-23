import { execFile, execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs';
import { access, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

export const GEMINI_APP_PATH = '/Applications/Gemini.app';
export const GEMINI_INFO_PLIST = join(GEMINI_APP_PATH, 'Contents', 'Info.plist');
export const DEFAULT_LAUNCHER_APP = GEMINI_APP_PATH;
export const DEFAULT_AI_TZ_FILE = '';
export const DEFAULT_TUN_PREFIX = '';
export const DEFAULT_CUA_BIN = join(homedir(), '.local', 'bin', 'cua-driver');
export const PREFLIGHT_TTL_MS = 30_000;

const ZONEINFO_DIR = '/usr/share/zoneinfo';
const AI_TZ_MAX_BYTES = 256;
const TZIF_MAGIC = 'TZif';
const IFF_UP_AND_RUNNING = 0x41; // IFF_UP (0x1) | IFF_RUNNING (0x40)
const DISALLOWED_ZONEINFO_NAMES = new Set(['+VERSION', 'leapseconds']);

export function isValidAppBundlePath(p) {
  if (typeof p !== 'string' || !p || p.length > 4096) return false;
  if (/[\x00-\x1f\x7f`]/.test(p)) return false;
  const stripped = p.replace(/\/+$/, '');
  if (!isAbsolute(stripped)) return false;
  if (stripped.split(/[\\/]/).includes('..')) return false;
  if (!stripped.endsWith('.app')) return false;
  return basename(stripped).length > 4;
}

export const MODEL_LABELS = Object.freeze({
  neon: 'Neon',
  'gemini-neon': 'Neon',
  'gemini-4-neon': 'Neon',
  helium: 'Helium',
  'gemini-helium': 'Helium',
  'gemini-4-helium': 'Helium',
  active: ''
});

export function resolveModelUiLabel(slug) {
  const clean = String(slug || '').trim();
  if (!clean || clean === 'default') return MODEL_LABELS.neon;
  if (clean === 'active') return '';
  return MODEL_LABELS[clean.toLowerCase()] ?? clean;
}

export function readGeminiAppVersion() {
  if (!existsSync(GEMINI_INFO_PLIST)) return '';
  try {
    return execFileSync('/usr/bin/defaults', ['read', GEMINI_INFO_PLIST, 'CFBundleShortVersionString'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

const PREFLIGHT_EXEC_MAX_BUFFER = 1024 * 1024;

/** Non-blocking execFile with an explicit timeout and stdout cap (never blocks the daemon event loop). */
export function execFileText(file, args, { timeout = 3000, maxBuffer = PREFLIGHT_EXEC_MAX_BUFFER, signal } = {}) {
  return new Promise((resolveExec, rejectExec) => {
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer, signal }, (err, stdout) => {
      if (err) rejectExec(err);
      else resolveExec(String(stdout ?? ''));
    });
  });
}

async function pathExistsAsync(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function readGeminiAppVersionAsync({ exec = execFileText } = {}) {
  if (!(await pathExistsAsync(GEMINI_INFO_PLIST))) return '';
  // defaults may deny access to the domain even when the bundle plist is
  // readable. plutil reads that same plist directly without launching the app.
  const options = { timeout: 1500, maxBuffer: 64 * 1024 };
  for (const [binary, args] of [
    ['/usr/bin/defaults', ['read', GEMINI_INFO_PLIST, 'CFBundleShortVersionString']],
    ['/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', GEMINI_INFO_PLIST]]
  ]) {
    try {
      const version = String(await exec(binary, args, options)).trim();
      if (version) return version;
    } catch {}
  }
  return '';
}

/** Reads the version out of `lsappinfo info`. */
export function runningAppVersion(info) {
  return /\bpid = [1-9]\d*\b[^\n]*\bVersion="([^"]+)"/.exec(info)?.[1] ?? null;
}

/** Version of the process that is running. Gemini replaces itself on disk long before it restarts. */
export async function readRunningGeminiVersion({ exec = execFileText } = {}) {
  const options = { timeout: 1500, maxBuffer: 64 * 1024 };
  const [app] = String(await exec('/usr/bin/lsappinfo', ['find', 'bundleid=com.google.GeminiMacOS'], options)).trim().split('\n');
  return app ? runningAppVersion(await exec('/usr/bin/lsappinfo', ['info', app], options)) || '' : '';
}

function launcherNotFoundError(launcherAppPath, detail = '') {
  const name = typeof launcherAppPath === 'string' && launcherAppPath
    ? basename(launcherAppPath.replace(/\/+$/, ''))
    : 'Gemini.app';
  const suffix = detail ? ` (${detail})` : '';
  const err = new Error(
    `Gemini launcher (${name}) not found at ${launcherAppPath}${suffix}; verify launchGuards.launcherAppPath or install Gemini.app.`
  );
  err.code = 'launcher-not-found';
  return err;
}

function clashTunCheckFailedError(prefix, e) {
  const err = new Error(`Failed to verify TUN virtual NIC (${prefix}): ${e?.message || String(e)}`);
  err.code = 'clash-tun-check-failed';
  return err;
}

/**
 * Fail-closed interface flag check shared by sync and async TUN preflight.
 * - With `<...>`: requires BOTH `UP` and `RUNNING`.
 * - Without `<...>`: parses hex flags and requires `(flags & 0x41) === 0x41`.
 * - Unparseable flags are rejected (never fail-open).
 */
export function isTunHeaderUpAndRunning(line) {
  const header = /^\s*([^\s:]+):(?:\s|$)/.exec(String(line || ''));
  if (!header || !/^(?:utun|tun|tap)\d*$/i.test(header[1])) return false;
  const angle = /<([^>]+)>/.exec(line);
  if (angle) {
    const flags = angle[1].split(',').map(f => f.trim()).filter(Boolean);
    return flags.includes('UP') && flags.includes('RUNNING');
  }
  const hex = /\bflags=(?:0x)?([0-9a-fA-F]+)\b/.exec(line);
  if (!hex) return false;
  const bits = Number.parseInt(hex[1], 16);
  return Number.isFinite(bits) && (bits & IFF_UP_AND_RUNNING) === IFF_UP_AND_RUNNING;
}

export function assertClashTunUp(ifconfigOut, requireTunPrefix) {
  const prefix = String(requireTunPrefix || '').trim();
  if (!prefix) return;
  const boundary = prefix.endsWith('.') ? prefix : prefix + '.';
  let tunnel = false;
  for (const line of String(ifconfigOut || '').split(/\r?\n/)) {
    const header = /^\s*([^\s:]+):(?:\s|$)/.exec(line);
    if (header) {
      tunnel = isTunHeaderUpAndRunning(line);
      continue;
    }
    const ip = tunnel && /^\s*inet\s+(\S+)/.exec(line)?.[1];
    if (ip && isIPv4(ip) && (ip === prefix || ip.startsWith(boundary))) return;
  }
  const err = new Error(
    `Required TUN virtual NIC (${prefix}) is not running; cancelled Gemini dispatch to avoid exposing real IP. Enable your TUN proxy first.`
  );
  err.code = 'clash-tun-down';
  throw err;
}

export function normalizeTz(raw) {
  const firstNonEmpty = String(raw ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) || '';
  const tz = firstNonEmpty;
  if (!tz || tz.length > 128) return { tz, safeTz: false };
  if (tz.startsWith('/') || tz.endsWith('/') || tz.includes('//')) return { tz, safeTz: false };
  if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) return { tz, safeTz: false };
  const segments = tz.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return { tz, safeTz: false };
  const base = segments[segments.length - 1];
  if (DISALLOWED_ZONEINFO_NAMES.has(base) || /\.(?:tab|list)$/i.test(base)) {
    return { tz, safeTz: false };
  }
  return { tz, safeTz: true };
}

function aiTzInvalidError(aiTzFile, tz) {
  const err = new Error(`Invalid or missing timezone in ${aiTzFile} (got "${tz}"); cancelled Gemini dispatch.`);
  err.code = 'ai-tz-invalid';
  return err;
}

export function verifyZoneinfoSync(rawTz) {
  const { tz, safeTz } = normalizeTz(rawTz);
  if (!safeTz) return { ok: false, tz, zoneinfoPath: '' };
  try {
    const zoneRoot = realpathSync(ZONEINFO_DIR);
    const candidate = join(ZONEINFO_DIR, tz);
    const st = statSync(candidate);
    if (!st.isFile()) return { ok: false, tz, zoneinfoPath: '' };
    const resolved = realpathSync(candidate);
    if (!resolved.startsWith(zoneRoot + '/')) return { ok: false, tz, zoneinfoPath: '' };
    const buf = Buffer.alloc(4);
    const fd = openSync(resolved, 'r');
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, 4, 0);
    } finally {
      closeSync(fd);
    }
    if (bytesRead < 4 || buf.toString('ascii') !== TZIF_MAGIC) {
      return { ok: false, tz, zoneinfoPath: '' };
    }
    return { ok: true, tz, zoneinfoPath: resolved };
  } catch {
    return { ok: false, tz, zoneinfoPath: '' };
  }
}

export async function verifyZoneinfoAsync(rawTz) {
  const { tz, safeTz } = normalizeTz(rawTz);
  if (!safeTz) return { ok: false, tz, zoneinfoPath: '' };
  try {
    const zoneRoot = await realpath(ZONEINFO_DIR);
    const candidate = join(ZONEINFO_DIR, tz);
    const st = await stat(candidate);
    if (!st.isFile()) return { ok: false, tz, zoneinfoPath: '' };
    const resolved = await realpath(candidate);
    if (!resolved.startsWith(zoneRoot + '/')) return { ok: false, tz, zoneinfoPath: '' };
    const buf = Buffer.alloc(4);
    const fh = await open(resolved, 'r');
    let bytesRead = 0;
    try {
      ({ bytesRead } = await fh.read(buf, 0, 4, 0));
    } finally {
      await fh.close();
    }
    if (bytesRead < 4 || buf.toString('ascii') !== TZIF_MAGIC) {
      return { ok: false, tz, zoneinfoPath: '' };
    }
    return { ok: true, tz, zoneinfoPath: resolved };
  } catch {
    return { ok: false, tz, zoneinfoPath: '' };
  }
}

/**
 * Unified ai-tz file reader & zoneinfo verifier (reusable by index.mjs).
 * Rejects non-regular files (e.g. FIFOs) and files larger than 256 bytes before reading.
 */
export function readTimezoneFileSync(aiTzFile) {
  let raw = '';
  try {
    const st = statSync(aiTzFile);
    if (!st.isFile() || st.size > AI_TZ_MAX_BYTES) {
      throw aiTzInvalidError(aiTzFile, '');
    }
    raw = readFileSync(aiTzFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ai-tz-invalid') throw err;
    throw aiTzInvalidError(aiTzFile, '');
  }
  const verified = verifyZoneinfoSync(raw);
  if (!verified.ok) {
    throw aiTzInvalidError(aiTzFile, verified.tz);
  }
  return verified;
}

export async function readTimezoneFileAsync(aiTzFile) {
  let raw = '';
  try {
    const st = await stat(aiTzFile);
    if (!st.isFile() || st.size > AI_TZ_MAX_BYTES) {
      throw aiTzInvalidError(aiTzFile, '');
    }
    raw = await readFile(aiTzFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ai-tz-invalid') throw err;
    throw aiTzInvalidError(aiTzFile, '');
  }
  const verified = await verifyZoneinfoAsync(raw);
  if (!verified.ok) {
    throw aiTzInvalidError(aiTzFile, verified.tz);
  }
  return verified;
}

function validateLauncherBundleSync(launcherAppPath, { strictLaunch = false } = {}) {
  if (!isValidAppBundlePath(launcherAppPath)) {
    throw launcherNotFoundError(launcherAppPath);
  }
  let resolved;
  try {
    const st = statSync(launcherAppPath);
    if (!st.isDirectory()) throw launcherNotFoundError(launcherAppPath);
    resolved = realpathSync(launcherAppPath);
  } catch (err) {
    if (err?.code === 'launcher-not-found') throw err;
    throw launcherNotFoundError(launcherAppPath);
  }
  if (!isValidAppBundlePath(resolved)) {
    throw launcherNotFoundError(launcherAppPath);
  }
  const infoPlist = join(resolved, 'Contents', 'Info.plist');
  let hasInfoPlist = false;
  try {
    hasInfoPlist = statSync(infoPlist).isFile();
  } catch {
    hasInfoPlist = false;
  }
  const makeBundleResult = (warning) => {
    const out = { launcherAppPath };
    Object.defineProperty(out, 'resolvedPath', { value: resolved, enumerable: false, configurable: true });
    if (warning) {
      Object.defineProperty(out, 'warning', { value: warning, enumerable: false, configurable: true });
    }
    return out;
  };
  if (!strictLaunch) {
    return makeBundleResult(hasInfoPlist ? '' : 'missing-info-plist');
  }
  if (!hasInfoPlist) {
    throw launcherNotFoundError(launcherAppPath, 'missing Contents/Info.plist');
  }
  const macosDir = join(resolved, 'Contents', 'MacOS');
  let hasExecutable = false;
  try {
    if (statSync(macosDir).isDirectory()) {
      for (const entry of readdirSync(macosDir)) {
        try {
          const est = statSync(join(macosDir, entry));
          if (est.isFile() && (est.mode & 0o111) !== 0) {
            hasExecutable = true;
            break;
          }
        } catch {}
      }
    }
  } catch {
    hasExecutable = false;
  }
  if (!hasExecutable) {
    throw launcherNotFoundError(launcherAppPath, 'missing executable in Contents/MacOS');
  }
  return makeBundleResult('');
}

async function validateLauncherBundleAsync(launcherAppPath, { strictLaunch = false } = {}) {
  if (!isValidAppBundlePath(launcherAppPath)) {
    throw launcherNotFoundError(launcherAppPath);
  }
  let resolved;
  try {
    const st = await stat(launcherAppPath);
    if (!st.isDirectory()) throw launcherNotFoundError(launcherAppPath);
    resolved = await realpath(launcherAppPath);
  } catch (err) {
    if (err?.code === 'launcher-not-found') throw err;
    throw launcherNotFoundError(launcherAppPath);
  }
  if (!isValidAppBundlePath(resolved)) {
    throw launcherNotFoundError(launcherAppPath);
  }
  const infoPlist = join(resolved, 'Contents', 'Info.plist');
  let hasInfoPlist = false;
  try {
    hasInfoPlist = (await stat(infoPlist)).isFile();
  } catch {
    hasInfoPlist = false;
  }
  const makeBundleResult = (warning) => {
    const out = { launcherAppPath };
    Object.defineProperty(out, 'resolvedPath', { value: resolved, enumerable: false, configurable: true });
    if (warning) {
      Object.defineProperty(out, 'warning', { value: warning, enumerable: false, configurable: true });
    }
    return out;
  };
  if (!strictLaunch) {
    return makeBundleResult(hasInfoPlist ? '' : 'missing-info-plist');
  }
  if (!hasInfoPlist) {
    throw launcherNotFoundError(launcherAppPath, 'missing Contents/Info.plist');
  }
  const macosDir = join(resolved, 'Contents', 'MacOS');
  let hasExecutable = false;
  try {
    if ((await stat(macosDir)).isDirectory()) {
      for (const entry of await readdir(macosDir)) {
        try {
          const est = await stat(join(macosDir, entry));
          if (est.isFile() && (est.mode & 0o111) !== 0) {
            hasExecutable = true;
            break;
          }
        } catch {}
      }
    }
  } catch {
    hasExecutable = false;
  }
  if (!hasExecutable) {
    throw launcherNotFoundError(launcherAppPath, 'missing executable in Contents/MacOS');
  }
  return makeBundleResult('');
}

export function checkLauncherPreflight({
  launcherAppPath = DEFAULT_LAUNCHER_APP,
  requireTunPrefix = DEFAULT_TUN_PREFIX,
  timezoneFile,
  aiTzFile,
  strictLaunch = false
} = {}) {
  const effectivePrefix = String(requireTunPrefix ?? DEFAULT_TUN_PREFIX).trim();
  const effectiveTzFile = String(timezoneFile ?? aiTzFile ?? DEFAULT_AI_TZ_FILE).trim();

  const bundle = validateLauncherBundleSync(launcherAppPath, { strictLaunch });

  if (effectivePrefix) {
    let ifconfigOut = '';
    try {
      ifconfigOut = execFileSync('/sbin/ifconfig', [], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch (e) {
      throw clashTunCheckFailedError(effectivePrefix, e);
    }
    assertClashTunUp(ifconfigOut, effectivePrefix);
  }

  let tz = '';
  if (effectiveTzFile) {
    tz = readTimezoneFileSync(effectiveTzFile).tz;
  }
  return {
    ok: true,
    launcherAppPath: bundle.launcherAppPath,
    ...(bundle.warning ? { warning: bundle.warning } : {}),
    tz,
    requireTunPrefix: effectivePrefix,
    checkedAt: Date.now()
  };
}

// The live path remains fail-fast. Diagnostics run the very same guards independently
// so one broken guard cannot hide the status of the others.
function launcherGuards({
  launcherAppPath = DEFAULT_LAUNCHER_APP,
  requireTunPrefix = DEFAULT_TUN_PREFIX,
  timezoneFile,
  aiTzFile,
  strictLaunch = false,
  exec = execFileText
} = {}) {
  const effectivePrefix = String(requireTunPrefix ?? DEFAULT_TUN_PREFIX).trim();
  const effectiveTzFile = String(timezoneFile ?? aiTzFile ?? DEFAULT_AI_TZ_FILE).trim();
  return {
    async launcher() {
      return validateLauncherBundleAsync(launcherAppPath, { strictLaunch });
    },
    async clashTun() {
      if (!effectivePrefix) return { skipped: true };
      let ifconfigOut;
      try {
        ifconfigOut = await exec('/sbin/ifconfig', [], { timeout: 3000, maxBuffer: PREFLIGHT_EXEC_MAX_BUFFER });
      } catch (e) {
        throw clashTunCheckFailedError(effectivePrefix, e);
      }
      assertClashTunUp(ifconfigOut, effectivePrefix);
      return { prefix: effectivePrefix };
    },
    async aiTz() {
      if (!effectiveTzFile) return { skipped: true };
      const { tz } = await readTimezoneFileAsync(effectiveTzFile);
      return { tz, timezoneFile: effectiveTzFile };
    }
  };
}

export async function checkLauncherPreflightAsync(options) {
  const guards = launcherGuards(options);
  const bundle = await guards.launcher();
  const tun = await guards.clashTun();
  const tzRes = await guards.aiTz();
  return {
    ok: true,
    launcherAppPath: bundle.launcherAppPath,
    ...(bundle.warning ? { warning: bundle.warning } : {}),
    tz: tzRes?.tz || '',
    requireTunPrefix: tun?.prefix || '',
    checkedAt: Date.now()
  };
}

export async function probeLauncherGuards(options) {
  return Object.fromEntries(await Promise.all(Object.entries(launcherGuards(options)).map(async ([key, check]) => {
    try {
      const value = await check();
      const entry = { ok: true, ...value };
      if (value && typeof value === 'object') {
        if (value.resolvedPath !== undefined) {
          Object.defineProperty(entry, 'resolvedPath', { value: value.resolvedPath, enumerable: false, configurable: true });
        }
        if (value.warning !== undefined) {
          Object.defineProperty(entry, 'warning', { value: value.warning, enumerable: false, configurable: true });
        }
      }
      return [key, entry];
    }
    catch (err) { return [key, { ok: false, code: err.code, error: err.message }]; }
  })));
}
