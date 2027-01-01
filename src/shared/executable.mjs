import { msg } from '../i18n/core.mjs';
import { spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

export const CHATGPT_CODEX_REL = 'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
export const CHATGPT_CODEX_SUFFIX = '/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
export const CHATGPT_CODEX_IDENTIFIER = 'codex';
export const CHATGPT_CODEX_TEAM_ID = '2DC432GLL2';
export const CHATGPT_CODEX_REQUIREMENT = '=identifier "codex" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"';
const CODESIGN_BIN = '/usr/bin/codesign';
const CODESIGN_FULL_TIMEOUT_MS = 60_000;
const DESKTOP_SIGNATURE_CACHE_MAX = 64;
const identityCaches = new WeakMap();
const fullVerifyCaches = new WeakMap();
const fullVerifyInflight = new WeakMap();

function getWeakCache(store, keyObj) {
  let cache = store.get(keyObj);
  if (!cache) {
    cache = new Map();
    store.set(keyObj, cache);
  }
  return cache;
}

function setBoundedCache(cache, key, value) {
  cache.set(key, value);
  while (cache.size > DESKTOP_SIGNATURE_CACHE_MAX) {
    cache.delete(cache.keys().next().value);
  }
}

function validAbs(value) {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? value : '';
}

function normalizeVerifyResult(value) {
  if (value && typeof value === 'object') {
    return { ok: Boolean(value.ok), cacheable: value.cacheable !== false };
  }
  return { ok: Boolean(value), cacheable: true };
}

function abortError() {
  return Object.assign(new Error('Run aborted before dispatch.'), { code: 'aborted' });
}

function inspectChatGptCodexFile(candidate) {
  // Launch the inner signed executable directly, never a symlink or the outer shell wrapper.
  const entry = lstatSync(candidate);
  if (entry.isSymbolicLink() || !entry.isFile()) return null;
  const real = realpathSync(candidate);
  if (!real.endsWith(CHATGPT_CODEX_SUFFIX)) return null;
  const target = statSync(real);
  if (!target.isFile()) return null;
  accessSync(real, constants.X_OK);
  return { real, target };
}

export const CODEX_SIGNATURE_ERROR = msg('ChatGPT 自带的 Codex 没通过签名检查，请更新或重装 ChatGPT。').source;

// Resolve aliases too, including user-configured symlinks to the bundled binary.
export function codexExecutable(entry) {
  if (!entry || entry.source === 'chatgpt-app') return entry;
  try {
    const real = realpathSync(entry.command);
    if (real.endsWith(CHATGPT_CODEX_SUFFIX)) return { ...entry, command: real, source: 'chatgpt-app' };
  } catch {}
  return entry;
}

/**
 * Full asynchronous cryptographic signature verification (`codesign --verify --strict -R ...`).
 * Timeout or spawn/system errors return `{ ok: false, cacheable: false }` so they are not cached.
 */
export function verifyChatGptCodexFull(binaryPath, { timeoutMs = CODESIGN_FULL_TIMEOUT_MS } = {}) {
  if (process.platform !== 'darwin' || !validAbs(binaryPath)) {
    return Promise.resolve({ ok: false, cacheable: true });
  }
  return new Promise(resolveResult => {
    let settled = false;
    let timedOut = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    let child;
    try {
      child = spawn(CODESIGN_BIN, ['--verify', '--strict', '-R', CHATGPT_CODEX_REQUIREMENT, binaryPath], {
        stdio: 'ignore'
      });
    } catch {
      resolveResult({ ok: false, cacheable: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, cacheable: false });
    }, timeoutMs);
    timer.unref?.();
    child.on('error', () => finish({ ok: false, cacheable: false }));
    child.on('close', (code, sig) => {
      if (timedOut || sig) finish({ ok: false, cacheable: false });
      else finish({ ok: code === 0, cacheable: true });
    });
  });
}

/**
 * Deduplicated, cached asynchronous full verification for ChatGPT.app's bundled Codex binary.
 * - Same file identity runs only once; concurrent callers share the exact same in-flight Promise.
 * - Timeouts and system errors are never cached.
 * - Caller cancellation via `signal` takes effect immediately without aborting other waiters.
 */
export async function verifyDesktopCodex(command, {
  signal,
  verifyFull = verifyChatGptCodexFull,
  timeoutMs = CODESIGN_FULL_TIMEOUT_MS,
  platform = process.platform
} = {}) {
  if (signal?.aborted) throw abortError();
  if (platform !== 'darwin' || typeof verifyFull !== 'function' || !validAbs(command)) return false;
  let inspected;
  try {
    inspected = inspectChatGptCodexFile(command);
  } catch {
    return false;
  }
  if (!inspected) return false;
  const { real, target } = inspected;
  const key = `${real}\0${target.dev}\0${target.ino}\0${target.mtimeMs}\0${target.ctimeMs}\0${target.size}`;
  const cache = getWeakCache(fullVerifyCaches, verifyFull);
  if (cache.has(key)) return cache.get(key);

  const inflight = getWeakCache(fullVerifyInflight, verifyFull);
  let pending = inflight.get(key);
  if (!pending) {
    pending = Promise.resolve()
      .then(() => verifyFull(real, { timeoutMs }))
      .then(normalizeVerifyResult, () => ({ ok: false, cacheable: false }))
      .then(result => {
        // An app update while codesign ran invalidates even a successful answer.
        let file;
        try { file = inspectChatGptCodexFile(command); } catch { return false; }
        if (file?.real !== real || ['dev','ino','mtimeMs','ctimeMs','size'].some(k => file.target[k] !== target[k])) return false;
        if (result.cacheable) setBoundedCache(cache, key, result.ok);
        return result.ok;
      })
      .finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      });
    inflight.set(key, pending);
  }

  if (!signal) return pending;
  if (signal.aborted) throw abortError();
  return await new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      ok => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) rejectPromise(abortError());
        else resolvePromise(ok);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(err);
      }
    );
  });
}

function resolveChatGptCodex({
  home = homedir(),
  applicationsDirs,
  platform = process.platform,
  verifySignature
} = {}) {
  if (platform !== 'darwin') return null;
  const dirs = Array.isArray(applicationsDirs) ? applicationsDirs : ['/Applications', join(home, 'Applications')];
  const cache = verifySignature && getWeakCache(identityCaches, verifySignature);
  for (const rawDir of new Set(dirs)) {
    const appDir = typeof rawDir === 'string' && rawDir.startsWith('~/') ? join(home, rawDir.slice(2)) : rawDir;
    if (!validAbs(appDir)) continue;
    const candidate = resolve(appDir, CHATGPT_CODEX_REL);
    try {
      const inspected = inspectChatGptCodexFile(candidate);
      if (!inspected) continue;
      const { real, target } = inspected;
      // Discovery is filesystem-only. The async strict requirement verifies both team and identifier.
      if (!verifySignature) return { command: real, prefixArgs: [], source: 'chatgpt-app' };
      const key = `${candidate}\0${real}\0${target.dev}\0${target.ino}\0${target.mtimeMs}\0${target.size}`;
      let verified = cache.get(key);
      if (verified === undefined) {
        let result;
        try {
          result = normalizeVerifyResult(verifySignature(real));
        } catch {
          result = { ok: false, cacheable: false };
        }
        verified = result.ok;
        if (result.cacheable) setBoundedCache(cache, key, verified);
      }
      if (verified) return { command: real, prefixArgs: [], source: 'chatgpt-app' };
    } catch {}
  }
  return null;
}

const numeric = new Intl.Collator('en', { numeric: true });

function versions(root) {
  try {
    return readdirSync(root).filter(v => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => numeric.compare(b, a));
  } catch { return []; }
}

export function nvmBinPaths(name, home, env = process.env) {
  const root = join(validAbs(env.NVM_DIR) || join(home, '.nvm'), 'versions', 'node');
  return versions(root).map(v => join(root, v, 'bin', name));
}

const MAX_FNM_VERSIONS = 64;

export function fnmBinPaths(name, home, env = process.env) {
  const paths = [];
  const active = validAbs(env.FNM_MULTISHELL_PATH);
  if (active) paths.push(join(active, 'bin', name));
  const roots = new Set([
    validAbs(env.FNM_DIR), join(home, 'Library/Application Support/fnm'),
    join(home, '.local/share/fnm'), join(home, '.fnm')
  ]);
  for (const root of roots) {
    if (!root) continue;
    paths.push(join(root, 'aliases/default/bin', name));
    const installs = join(root, 'node-versions');
    for (const version of versions(installs).slice(0, MAX_FNM_VERSIONS)) {
      paths.push(join(installs, version, 'installation/bin', name));
    }
  }
  return paths;
}

/** Per-user package-manager locations missing from a LaunchAgent's fixed PATH. */
export function userToolPaths(name, home, { env = process.env, nvmBins = nvmBinPaths(name, home, env) } = {}) {
  return [...new Set([
    ...fnmBinPaths(name, home, env),
    join(validAbs(env.MISE_DATA_DIR) || join(home, '.local/share/mise'), 'shims', name),
    join(validAbs(env.ASDF_DATA_DIR) || join(home, '.asdf'), 'shims', name),
    ...nvmBins,
    join(validAbs(env.VOLTA_HOME) || join(home, '.volta'), 'bin', name),
    join(home, '.bun/bin', name),
    join(validAbs(env.PNPM_HOME) || join(home, 'Library/pnpm'), name),
    join(home, '.npm-global/bin', name)
  ])];
}

export function resolveExecutableCommand(name, {
  configured = '', standard = [], extra = [], path = process.env.PATH || '', home = homedir()
} = {}) {
  const fromPath = path.split(delimiter).filter(validAbs).map(dir => join(dir, name));
  for (const raw of new Set([configured, ...standard, ...fromPath, ...extra])) {
    const candidate = typeof raw === 'string' && raw.startsWith('~/') ? join(home, raw.slice(2)) : raw;
    if (!validAbs(candidate)) continue;
    try {
      const command = resolve(candidate);
      // Validate the target but keep the entry path for argv[0]-sensitive shims.
      const real = realpathSync(command);
      const target = statSync(real);
      if (!target.isFile()) continue;
      if (real !== command) {
        // Skip a shim that was retargeted during discovery.
        const entry = statSync(command);
        if (entry.dev !== target.dev || entry.ino !== target.ino) continue;
      }
      accessSync(command, constants.X_OK);
      return { command, prefixArgs: [] };
    } catch {}
  }
  return null;
}

export function findExecutable(name, standard = [], path = process.env.PATH || '') {
  return resolveExecutableCommand(name, { standard, path })?.command || '';
}

export function resolveToolCommand(tool, {
  configured = '', home = homedir(), path = process.env.PATH || '', execPath = process.execPath,
  env = process.env, system = ['/opt/homebrew/bin/' + tool, '/usr/local/bin/' + tool],
  desktop = false, applicationsDirs, platform = process.platform, verifySignature
} = {}) {
  if (!['agy', 'claude', 'codex'].includes(tool)) return null;
  const local = join(home, '.local/bin', tool);
  const nvmBins = nvmBinPaths(tool, home, env);
  let preferred = [local];
  if (tool === 'claude') preferred.push(join(home, '.claude/local/claude'));
  if (tool === 'codex') {
    // A long-lived daemon may still run beside an older nvm CLI after an upgrade.
    const adjacent = execPath && join(dirname(execPath), tool);
    preferred = nvmBins.includes(adjacent) ? [...nvmBins, local] : [adjacent, local, ...nvmBins];
  }
  const cli = resolveExecutableCommand(tool, {
    configured, home, path, standard: [...preferred, ...system], extra: userToolPaths(tool, home, { env, nvmBins })
  });
  if (cli) return { ...cli, source: 'cli' };
  if (desktop === true && tool === 'codex') {
    return resolveChatGptCodex({
      home,
      applicationsDirs,
      platform,
      ...(verifySignature ? { verifySignature } : {})
    });
  }
  return null;
}

export function detectToolBin(tool, opts) {
  return resolveToolCommand(tool, opts)?.command || '';
}
