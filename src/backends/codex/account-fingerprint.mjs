// Codex account fingerprint (v7.24.0).
// Detects ChatGPT / API-key account switches from `${CODEX_HOME || ~/.codex}/auth.json` so quota
// cooldowns follow the account instead of the machine. Privacy rules:
// - never read the email claim, never keep tokens, raw identifiers or file content beyond one call;
// - never log or persist JSON parser messages (they can quote credentials), only fixed reason codes;
// - the only output is a salted HMAC prefix: HMAC-SHA256(installSalt, mode \0 accountId \0 userId)[:16].
// Any doubt (missing / damaged / symlinked file, keyring store, env key override) yields
// `{ state: 'unknown' }`, which callers must treat as "no evidence of a switch", never as a switch.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmSync, watch, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CODEX_ACCOUNT_SYNC } from '../../shared/constants.mjs';

const FP_RE = /^[0-9a-f]{16}$/;
const SALT_RE = /^[0-9a-f]{64}$/;
const CONFIG_MAX_BYTES = 256 * 1024;
const MAX_ID_LENGTH = 256;
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';
const CHATGPT_MODES = new Set(['chatgpt', 'chatgptAuthTokens']);
const KEY_MODES = new Set(['apikey', 'bedrockApiKey', 'bedrockAccessKeys']);

export const isAccountFingerprint = value => typeof value === 'string' && FP_RE.test(value);

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

export function codexAuthPath(env = process.env) {
  return join(codexHome(env), 'auth.json');
}

const unknown = (reason, mode = 'unknown', saltId = '') => Object.freeze({ state: 'unknown', fp: '', fp8: '', mode, saltId, reason });

function statKey(path) {
  try {
    const st = lstatSync(path);
    return { st, key: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` };
  } catch (err) {
    return { st: null, key: err?.code === 'ENOENT' ? 'missing' : 'error', code: err?.code || 'stat-failed' };
  }
}

// Reads a regular file without following a symlink swapped in after lstat.
function readRegularFile(path, maxBytes) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(path, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: 'not-file' };
    if (st.size > maxBytes) return { error: 'too-large' };
    const buf = Buffer.alloc(Math.min(st.size, maxBytes) + 1);
    let filled = 0;
    while (filled < buf.length) {
      const n = readSync(fd, buf, filled, buf.length - filled, filled);
      if (n <= 0) break;
      filled += n;
    }
    if (filled > maxBytes) return { error: 'too-large' };
    return { text: buf.subarray(0, filled).toString('utf8') };
  } catch (err) {
    return { error: err?.code === 'ELOOP' ? 'symlink' : err?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function jwtClaims(token) {
  if (typeof token !== 'string' || token.length > 16_384) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? claims : null;
  } catch {
    return null;
  }
}

const cleanId = value => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_ID_LENGTH ? trimmed : '';
};

// Only the account / user identifiers are extracted. The email claim is never touched.
function chatgptIdentity(tokens) {
  let accountId = cleanId(tokens?.account_id);
  let userId = '';
  for (const token of [tokens?.id_token, tokens?.access_token]) {
    const claims = jwtClaims(token);
    if (!claims) continue;
    const auth = claims[OPENAI_AUTH_CLAIM];
    if (!accountId) accountId = cleanId(auth?.chatgpt_account_id);
    if (!userId) userId = cleanId(auth?.chatgpt_user_id) || cleanId(auth?.user_id) || cleanId(claims.sub);
    if (accountId && userId) break;
  }
  return { accountId, userId };
}

// Top-level `cli_auth_credentials_store` only (before the first table header).
export function readCredentialStore(text) {
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) break;
    const m = /^cli_auth_credentials_store\s*=\s*["']([A-Za-z_-]+)["']/.exec(line);
    if (m) return m[1].toLowerCase();
  }
  return 'file';
}

export function createCodexAccountFingerprinter({
  authPath = codexAuthPath(),
  configPath = join(dirname(authPath), 'config.toml'),
  saltPath = '',
  env = process.env,
  logger = null
} = {}) {
  let salt = null;
  let saltId = '';
  let cacheKey = '';
  let cached = null;
  let configKey = '';
  let credentialStore = 'file';
  let lastReason = '';

  function loadSalt() {
    if (salt) return true;
    if (!saltPath) {
      const hex = randomBytes(32).toString('hex');
      salt = Buffer.from(hex, 'hex');
      saltId = createHash('sha256').update(hex).digest('hex').slice(0, 8);
      return true;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const { st } = statKey(saltPath);
      if (st) {
        const read = st.isSymbolicLink() ? { error: 'symlink' } : readRegularFile(saltPath, 256);
        const hex = read.text?.trim();
        if (hex && SALT_RE.test(hex)) {
          salt = Buffer.from(hex, 'hex');
          saltId = createHash('sha256').update(hex).digest('hex').slice(0, 8);
          return true;
        }
        if (read.error === 'symlink') {
          logger?.warn?.('codex_account_salt_rejected', { code: 'symlink' });
          return false;
        }
        // A damaged salt is replaced. The new salt id makes the guard re-key without clearing anything.
        try { rmSync(saltPath, { force: true }); } catch {}
      }
      const hex = randomBytes(32).toString('hex');
      try {
        mkdirSync(dirname(saltPath), { recursive: true, mode: 0o700 });
        writeFileSync(saltPath, hex + '\n', { flag: 'wx', mode: 0o600 });
        salt = Buffer.from(hex, 'hex');
        saltId = createHash('sha256').update(hex).digest('hex').slice(0, 8);
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          logger?.warn?.('codex_account_salt_write_failed', { code: err?.code || 'write-failed' });
          return false;
        }
      }
    }
    return false;
  }

  function hmac(mode, accountId, userId) {
    return createHmac('sha256', salt).update(`${mode}\0${accountId}\0${userId}`).digest('hex').slice(0, 16);
  }

  function refreshCredentialStore() {
    const { st, key } = statKey(configPath);
    if (key === configKey) return;
    configKey = key;
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      credentialStore = 'file';
      return;
    }
    const read = readRegularFile(configPath, CONFIG_MAX_BYTES);
    credentialStore = read.text ? readCredentialStore(read.text) : 'file';
  }

  function compute(st) {
    if (!st) return unknown('missing', 'unknown', saltId);
    if (st.isSymbolicLink()) return unknown('symlink', 'unknown', saltId);
    if (!st.isFile()) return unknown('not-file', 'unknown', saltId);
    if (st.size > CODEX_ACCOUNT_SYNC.AUTH_MAX_BYTES) return unknown('too-large', 'unknown', saltId);
    const read = readRegularFile(authPath, CODEX_ACCOUNT_SYNC.AUTH_MAX_BYTES);
    if (read.error) return unknown(read.error, 'unknown', saltId);
    let auth;
    try {
      auth = JSON.parse(read.text);
    } catch {
      return unknown('invalid-json', 'unknown', saltId);
    }
    if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return unknown('invalid-json', 'unknown', saltId);
    const declared = typeof auth.auth_mode === 'string' ? auth.auth_mode : '';
    const apiKey = typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : '';
    const tokens = auth.tokens && typeof auth.tokens === 'object' ? auth.tokens : null;
    let mode;
    if (declared) {
      if (CHATGPT_MODES.has(declared)) mode = 'chatgpt';
      else if (KEY_MODES.has(declared)) mode = 'apikey';
      else return unknown('unsupported-auth-mode', 'unknown', saltId);
    } else if (tokens) mode = 'chatgpt';
    else if (apiKey) mode = 'apikey';
    else return unknown('not-logged-in', 'unknown', saltId);
    if (!loadSalt()) return unknown('salt-unavailable', mode, '');
    if (mode === 'apikey') {
      if (!apiKey || apiKey.length > 4096) return unknown('no-key-identity', 'apikey', saltId);
      const fp = hmac('apikey', apiKey, '');
      return Object.freeze({ state: 'known', fp, fp8: fp.slice(0, 8), mode, saltId, reason: '' });
    }
    const { accountId, userId } = chatgptIdentity(tokens);
    if (!accountId) return unknown('no-account-id', 'chatgpt', saltId);
    const fp = hmac('chatgpt', accountId, userId);
    return Object.freeze({ state: 'known', fp, fp8: fp.slice(0, 8), mode, saltId, reason: '' });
  }

  return {
    authPath,
    /** Returns the cached reading while auth.json, config.toml and the env override are unchanged. */
    read() {
      const envKey = typeof env?.CODEX_API_KEY === 'string' && env.CODEX_API_KEY.trim() ? 'env-key' : '';
      refreshCredentialStore();
      const { st, key } = statKey(authPath);
      const nextKey = `${key}|${envKey}|${credentialStore}`;
      if (cached && nextKey === cacheKey) return cached;
      cacheKey = nextKey;
      if (envKey) cached = unknown('env-key-override', 'apikey', saltId);
      else if (credentialStore === 'keyring' || credentialStore === 'ephemeral') cached = unknown('keyring', 'unknown', saltId);
      else cached = compute(st);
      if (cached.reason && cached.reason !== lastReason) logger?.info?.('codex_account_unknown', { reason: cached.reason });
      lastReason = cached.reason;
      const result = cached;
      // A salt that could not be created is retried on the next read instead of being cached.
      if (result.reason === 'salt-unavailable') this.invalidate();
      return result;
    },
    invalidate() {
      cacheKey = '';
      cached = null;
    }
  };
}

/**
 * Watches the auth.json directory (atomic rename replaces the inode, so a file watch would go stale).
 * Bursts are coalesced; only events for auth.json (or platforms that omit the file name) trigger.
 */
export function watchCodexAuth({
  authPath = codexAuthPath(),
  onChange,
  debounceMs = CODEX_ACCOUNT_SYNC.WATCH_DEBOUNCE_MS,
  watchImpl = watch,
  logger = null
} = {}) {
  const name = basename(authPath);
  let timer = null;
  let watcher = null;
  let closed = false;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    timer = null;
    try { watcher?.close?.(); } catch {}
    watcher = null;
  };
  try {
    watcher = watchImpl(dirname(authPath), { persistent: false }, (_event, filename) => {
      if (closed) return;
      if (filename != null && String(filename) !== name) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (closed) return;
        try { onChange?.(); } catch (err) {
          logger?.warn?.('codex_auth_watch_handler_failed', { code: err?.code || 'handler-failed' });
        }
      }, debounceMs);
      timer.unref?.();
    });
    watcher?.on?.('error', err => {
      logger?.warn?.('codex_auth_watch_failed', { code: err?.code || 'watch-error' });
      close();
    });
  } catch (err) {
    logger?.info?.('codex_auth_watch_unavailable', { code: err?.code || 'watch-failed' });
    close();
    return { active: false, close() {} };
  }
  return { get active() { return !closed; }, close };
}
