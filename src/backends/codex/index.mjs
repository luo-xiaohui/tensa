import { createCompactionTracker } from '../../shared/status-phase.mjs';
import { assertImageSupport, isolationArgs, modalitiesFor, readCodexCompactLimit, supportsImages } from './config.mjs';
import { parseSemver, meetsMinVersion } from '../../shared/semver.mjs';
import { manageHistory, restoreThread, groupThread } from './history.mjs';
import { groupInBackground, withHistoryServer, codexLastUsage, executeAppServer, readCodexAccountLimits } from './app-server.mjs';
import { parse } from 'smol-toml';
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, opendirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { classifyCommandDisplay } from '../../shared/command-classifier.mjs';
import { asExecutableCommand, resolveToolCommand, sessionIdBarrier } from '../base.mjs';
import { codexExecutable, CODEX_SIGNATURE_ERROR, verifyDesktopCodex } from '../../shared/executable.mjs';
import { getDataPaths } from '../../shared/constants.mjs';
import { inspectAllowedHostMedia, stageHostMediaImage } from '../../shared/host-media.mjs';
import { MODEL_CATALOG } from '../../shared/model-catalog.mjs';
import { SAFE_IDENT_RE, SAFE_TOKEN_RE, assertWebSearchPolicy, resolveBackendEnvPolicy, resolveBackendTimeouts, startBackendWatchdog } from '../../shared/profiles.mjs';
import { readCliOutput } from '../../shared/ndjson.mjs';
import { buildSanitizedChildEnv, buildSubagentRecursionEnv } from '../../shared/env.mjs';
import { assertRunNotAborted, monitorProcessCancellation, observeProcessExit } from '../../shared/process-group.mjs';
import { CODEX_AUTH_MESSAGE, redactCodexDiagnostic, redactText, sanitizeToolArgs, truncateHeadTail } from '../../shared/redact.mjs';
import { parseQuotaError, rateLimitsSignature } from '../../core/quota-guard.mjs';
import { t } from '../../i18n/ui.mjs';

export { readCodexAccountLimits } from './app-server.mjs';
export { codexAuthPath, createCodexAccountFingerprinter, watchCodexAuth } from './account-fingerprint.mjs';

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

const SAFE_TOML_TOKEN_RE = /^[A-Za-z0-9_-]{1,32}$/;

function codexModelsCachePath() {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json');
}

export function parseCodexModelsCache(raw) {
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  const items = Array.isArray(parsed?.models) ? parsed.models : [];
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    if (item.visibility === 'hide') continue;
    const id = typeof item.slug === 'string' ? item.slug.trim() : '';
    if (!id || id.startsWith('-') || !SAFE_IDENT_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = (typeof item.display_name === 'string' && item.display_name.trim()) ? item.display_name.trim() : id;
    const rawLevels = Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : [];
    const efforts = [];
    const seenEfforts = new Set();
    for (const lvl of rawLevels) {
      const ef = typeof lvl === 'string' ? lvl.trim() : (typeof lvl?.effort === 'string' ? lvl.effort.trim() : '');
      if (!ef || ef.startsWith('-') || !SAFE_TOKEN_RE.test(ef) || seenEfforts.has(ef)) continue;
      seenEfforts.add(ef);
      efforts.push(ef);
    }
    const priority = Number.isFinite(Number(item.priority)) ? Number(item.priority) : Number.MAX_SAFE_INTEGER;
    const inputModalities = modalitiesFor(item);
    entries.push({ id, label, efforts, _priority: priority, _index: i,
      ...(inputModalities && { inputModalities, supportsImages: supportsImages(inputModalities) }) });
  }
  entries.sort((a, b) => (a._priority - b._priority) || (a._index - b._index));
  return entries.map(({ _priority, _index, ...entry }) => entry);
}

export function resolveCodexCommand(opts = {}) {
  return resolveToolCommand('codex', { desktop: true, ...opts });
}

export function detectCodexBin(opts) {
  // Legacy callers supply a standalone home without inheriting the daemon's tool roots.
  return resolveCodexCommand(opts?.home ? { env: {}, ...opts } : opts)?.command || '';
}

export function discoverCodexMcpNames(effectiveCwd = '') {
  const configs = new Set([join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml')]);
  for (let dir = effectiveCwd && resolve(effectiveCwd); dir; dir = dirname(dir)) {
    configs.add(join(dir, '.codex', 'config.toml'));
    if (existsSync(join(dir,'.git')) || dir === dirname(dir)) break;
  }
  const names = new Map();
  for (const file of configs) {
    if (!existsSync(file)) continue;
    let servers;
    try {
      servers = parse(readFileSync(file, 'utf8')).mcp_servers ?? {};
    } catch {
      // Parser diagnostics may quote credentials. Keep valid layers and self-denials.
      console.warn('[tensa] Cannot read Codex config.toml, skipping MCP discovery for this file.');
      continue;
    }
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    for (const [name,server] of Object.entries(servers)) {
      if (!server || typeof server !== 'object' || Array.isArray(server)) continue;
      const self = /\b(?:tensa(?:_core)?|agy-subagents(?:_core)?)\b|agy-subagents/i.test(name)
        || /\b(?:tensa(?:_core)?|agy-subagents(?:_core)?)\b|agy-subagents|mcp-server[.]mjs/i.test(JSON.stringify([server.command, server.args]));
      names.set(name,self || !!names.get(name));
    }
  }
  return names;
}

// Rollout telemetry discovery: resolved paths are cached per backendSessionId (bounded LRU) and
// re-validated on every hit; a miss scans date directories newest-first up to a generous cap so
// resuming sessions older than ~10 days still find their rollout JSONL.
export const ROLLOUT_TAIL_STEPS = Object.freeze([65_536, 262_144, 1_048_576]);
export const ROLLOUT_PATH_CACHE_MAX = 256;
export const ROLLOUT_MAX_DATE_DIRS = 90;
const rolloutPathCache = new Map();

function codexSessionsRoot() {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
}

function rememberRolloutPath(key, filePath) {
  rolloutPathCache.delete(key);
  rolloutPathCache.set(key, filePath);
  while (rolloutPathCache.size > ROLLOUT_PATH_CACHE_MAX) {
    rolloutPathCache.delete(rolloutPathCache.keys().next().value);
  }
}

function isDirectoryEntry(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function listDescending(dir) {
  try { return readdirSync(dir).sort().reverse(); } catch { return []; }
}

export function resetCodexRolloutPathCache() {
  rolloutPathCache.clear();
}

export function codexRolloutPathCacheSize() {
  return rolloutPathCache.size;
}

// A legacy exec binary may not support app-server at all. Only start a maintenance
// process for a matching managed rollout, and recheck ownership over RPC before writing.
export function managedRollout(path, threadId) {
  if (!path) return false;
  let fd;
  try {
    fd = openSync(path, 'r');
    const chunks = [];
    const limit = 4 * 1024 * 1024;
    for (let offset = 0; ; ) {
      if (offset >= limit) return false;
      const buf = Buffer.allocUnsafe(Math.min(65536, limit - offset));
      const size = readSync(fd, buf, 0, buf.length, offset);
      if (!size) break;
      const line = buf.subarray(0, size);
      const end = line.indexOf(10);
      chunks.push(end < 0 ? line : line.subarray(0, end));
      if (end >= 0) break;
      offset += size;
    }
    const meta = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return meta.type === 'session_meta' && meta.payload?.id === threadId && meta.payload.originator === 'agy_subagents';
  } catch { return false; }
  finally { if (fd != null) closeSync(fd); }
}

export function findCodexRolloutFile(threadId, { maxDateDirs = ROLLOUT_MAX_DATE_DIRS } = {}) {
  if (!threadId) return null;
  const sessionsRoot = codexSessionsRoot();
  const cacheKey = `${sessionsRoot}\0${threadId}`;
  const cached = rolloutPathCache.get(cacheKey);
  if (cached) {
    try {
      if (lstatSync(cached).isFile()) {
        rememberRolloutPath(cacheKey, cached); // refresh LRU recency
        return cached;
      }
    } catch {}
    rolloutPathCache.delete(cacheKey); // ENOENT / replaced: evict and rescan
  }
  const archive = join(sessionsRoot, '..', 'archived_sessions');
  let dir;
  try {
    dir = opendirSync(archive);
    for (let entry; (entry = dir.readSync()); ) {
      if (!entry.name.endsWith(threadId + '.jsonl') || !entry.isFile()) continue;
      const found = join(archive, entry.name);
      rememberRolloutPath(cacheKey, found);
      return found;
    }
  } catch {} finally { dir?.closeSync(); }
  if (!existsSync(sessionsRoot)) return null;
  let scanned = 0;
  for (const y of listDescending(sessionsRoot)) {
    const yDir = join(sessionsRoot, y);
    if (!isDirectoryEntry(yDir)) continue;
    for (const m of listDescending(yDir)) {
      const mDir = join(yDir, m);
      if (!isDirectoryEntry(mDir)) continue;
      for (const d of listDescending(mDir)) {
        const dDir = join(mDir, d);
        if (!isDirectoryEntry(dDir)) continue;
        if (++scanned > maxDateDirs) return null;
        let files;
        try { files = readdirSync(dDir); } catch { continue; }
        const hit = files.find(f => f.includes(threadId) && f.endsWith('.jsonl'));
        if (hit) {
          const found = join(dDir, hit);
          rememberRolloutPath(cacheKey, found);
          return found;
        }
      }
    }
  }
  return null;
}

function findTokenCountInfo(text, dropFirstLine, appendedBytes) {
  const lines = text.split('\n');
  let limits, appended = false;
  const withLimits = info => limits ? { ...info, rate_limits: limits, ...(appended && { appendedLimits: true }) } : info;
  const first = dropFirstLine ? 1 : 0; // a mid-file tail starts with a partial line
  for (let i = lines.length - 1; i >= first; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('token_count')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.payload?.type !== 'token_count') continue;
      const info = obj.payload.info;
      // A limits-only token_count can follow the most recent usage record.
      if (!limits && obj.payload.rate_limits) {
        limits = obj.payload.rate_limits;
        // Count bytes from the end so UTF-8 and a partial first line cannot shift the boundary.
        appended = appendedBytes > 0 && Buffer.byteLength(lines.slice(i).join('\n')) <= appendedBytes;
      }
      if (info?.last_token_usage || info?.total_token_usage) {
        return withLimits(info);
      }
    } catch {}
  }
  return withLimits(null);
}

// Stepped tail read (64 KB -> 256 KB -> 1 MB): stop at the smallest suffix containing a usable
// token_count record, never past the real file size and never re-reading an identical size.
export function readRolloutTokenTelemetry(rolloutPath, { steps = ROLLOUT_TAIL_STEPS, onRead = null, limitsSince = Infinity } = {}) {
  if (!rolloutPath) return null;
  let fd;
  try {
    fd = openSync(rolloutPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    let previous = 0;
    let limitsOnly = null;
    for (const step of steps) {
      const tailBytes = Math.min(st.size, step);
      if (tailBytes <= previous) break;
      previous = tailBytes;
      const buf = Buffer.allocUnsafe(tailBytes);
      const offset = st.size - tailBytes;
      let filled = 0;
      while (filled < tailBytes) {
        const n = readSync(fd, buf, filled, tailBytes - filled, offset + filled);
        if (n <= 0) break;
        filled += n;
      }
      onRead?.(tailBytes);
      const info = findTokenCountInfo(buf.subarray(0, filled).toString('utf8'), offset > 0, offset + filled - limitsSince);
      if (info?.last_token_usage || info?.total_token_usage) return info;
      if (info?.rate_limits) limitsOnly = info;
      if (tailBytes >= st.size) break;
    }
    return limitsOnly;
  } catch {} finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  return null;
}

// Bounded, redacted tool args for event payloads; `argsTruncated` only appears when something was trimmed
export function codexToolArgsFields(args) {
  const sanitized = sanitizeToolArgs(args ?? {});
  return sanitized.truncated ? { args: sanitized.value, argsTruncated: true } : { args: sanitized.value };
}

const CODEX_READ_TOOL_RE = /^(?:read|fs_read|view_file|read_file|get_file|cat|grep|fs_search|grep_search|search|glob|find|find_by_name|fs_list|list_dir|ls|web_?fetch|web_?search)$|(?:_read|_list|_search|_grep|_glob)$/i;
const CODEX_READ_TOOL_OUTPUT_MAX_CHARS = 2048;
const CODEX_DEFAULT_TOOL_OUTPUT_MAX_CHARS = 16_384;

export function codexToolOutputLimit(item) {
  if (!item || typeof item !== 'object') return CODEX_DEFAULT_TOOL_OUTPUT_MAX_CHARS;
  if (item.type === 'command_execution' || item.type === 'file_change') return CODEX_DEFAULT_TOOL_OUTPUT_MAX_CHARS;
  if (item.type === 'web_search') return CODEX_READ_TOOL_OUTPUT_MAX_CHARS;
  if (item.type === 'mcp_tool_call' && typeof item.tool === 'string' && CODEX_READ_TOOL_RE.test(item.tool.trim())) {
    return CODEX_READ_TOOL_OUTPUT_MAX_CHARS;
  }
  return CODEX_DEFAULT_TOOL_OUTPUT_MAX_CHARS;
}

// Raw (unredacted) target of a non-command tool item; file_change falls back to the first changed path
export function codexItemTarget(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.type === 'file_change') {
    const firstChange = Array.isArray(item.changes)
      ? item.changes.find(c => c && typeof c.path === 'string' && c.path)
      : null;
    return String(item.path || firstChange?.path || '');
  }
  return String(item.query || item.path || '');
}

// High-precision auth/login failure detection. Quota / usage / rate limits, 429, overload and billing
// messages are explicitly excluded so they stay `failed` and are never surfaced as a login problem.
const AUTH_FAILURE_RES = [
  /\bnot logged in\b/i,
  /\bplease run\b[^\n]{0,40}\blog ?in\b/i,
  /\bplease (?:log|sign) ?in\b/i,
  /\b(?:log|sign) (?:out and (?:log|sign) )?in again\b/i,
  /\binvalid[ _-]?(?:x-)?api[ _-]?key\b/i,
  /\bauthentication[ _-](?:error|failed)\b/i,
  /\binvalid_grant\b/i,
  /\brefresh_token_(?:expired|reused|invalidated)\b/i,
  /\b(?:oauth|access|refresh) token\b[^\n]{0,80}\b(?:expired|revoked|invalid(?:ated)?)\b/i,
  /\bre-?authenticate\b/i,
  /\b401\b[^\n]{0,40}\b(?:unauthori[sz]ed|authentication)\b/i,
  /\bunauthori[sz]ed\b[^\n]{0,40}\b401\b/i
];
const NON_AUTH_FAILURE_RE = /\b(?:quota|usage[ _-]?limits?|rate[ _-]?limit(?:ed|s)?(?:_error|_exceeded)?|429|too many requests|overloaded(?:_error)?|529|billing(?:_error)?|credit balance|(?:insufficient|out of)[ _-]?(?:quota|credits?|funds)|spend(?:ing)? limit|limit reached|upgrade (?:your )?plan|payment required|402)\b/i;

export function isCodexAuthFailure(texts) {
  const text = (Array.isArray(texts) ? texts : [texts]).filter(item => typeof item === 'string' && item).join('\n');
  if (!text || NON_AUTH_FAILURE_RE.test(text)) return false;
  return AUTH_FAILURE_RES.some(re => re.test(text));
}

function codexDiagnostic(text) {
  return isCodexAuthFailure(text) ? CODEX_AUTH_MESSAGE : redactCodexDiagnostic(text);
}

const MAX_CODEX_IMAGES = 8;

/** MCP servers to switch off: our own server always, others unless explicitly allowed. */
function resolveDisabledMcpNames(discovered, allowed) {
  const disabled = [];
  for (const [name, self] of discovered) {
    if (self || !allowed.has(name)) disabled.push(name);
  }
  return disabled;
}

/**
 * Prompt-cache-sensitive Codex settings frozen into the session's startFingerprint on turn 1, so a
 * resumed conversation keeps the exact same plugin/tool surface even if settings or config.toml change.
 */
export function buildCodexFingerprintExtras({ settings, effectiveCwd } = {}) {
  const codexCfg = settings?.platforms?.codex || {};
  const allowed = new Set(Array.isArray(codexCfg.allowedMcpServers) ? codexCfg.allowedMcpServers.filter(n => typeof n === 'string') : []);
  const discovered = discoverCodexMcpNames(effectiveCwd);
  const disabledMcps = resolveDisabledMcpNames(discovered, allowed);
  const enabledMcps = [];
  for (const [name, self] of discovered) {
    if (!self && allowed.has(name)) enabledMcps.push(name);
  }
  return {
    disablePlugins: codexCfg.disablePlugins !== false,
    disableMultiAgentV2: codexCfg.disableMultiAgentV2 !== false,
    serviceTier: String(codexCfg.serviceTier || ''),
    allowedMcpServers: [...allowed],
    disabledMcps,
    enabledMcps
  };
}

/** Resolve frozen (startFingerprint) values per field, falling back to live settings for legacy sessions. */
export function resolveCodexRunConfig({ startFingerprint, settings } = {}) {
  const fp = startFingerprint && typeof startFingerprint === 'object' ? startFingerprint : {};
  const codexCfg = settings?.platforms?.codex || {};
  const has = key => Object.hasOwn(fp, key);
  const frozenMcps = has('disabledMcps') && Array.isArray(fp.disabledMcps);
  const frozenEnabledMcps = has('enabledMcps') && Array.isArray(fp.enabledMcps);
  return {
    frozen: has('disablePlugins') || has('disableMultiAgentV2') || has('serviceTier') || frozenMcps || frozenEnabledMcps,
    disablePlugins: has('disablePlugins') ? fp.disablePlugins !== false : codexCfg.disablePlugins !== false,
    disableMultiAgentV2: has('disableMultiAgentV2') ? fp.disableMultiAgentV2 !== false : codexCfg.disableMultiAgentV2 !== false,
    serviceTier: has('serviceTier') ? String(fp.serviceTier || '') : String(codexCfg.serviceTier || ''),
    allowedMcpServers: new Set((has('allowedMcpServers') && Array.isArray(fp.allowedMcpServers)
      ? fp.allowedMcpServers
      : Array.isArray(codexCfg.allowedMcpServers) ? codexCfg.allowedMcpServers : []).filter(n => typeof n === 'string')),
    disabledMcps: frozenMcps ? new Set(fp.disabledMcps.filter(n => typeof n === 'string')) : null,
    enabledMcps: frozenEnabledMcps ? new Set(fp.enabledMcps.filter(n => typeof n === 'string')) : null
  };
}

function imageFailureLabel(index, raw) {
  const normalized = typeof raw === 'string' ? raw.trim().replaceAll('\\', '/') : '';
  const name = normalized ? basename(normalized) : '';
  const safe = name && name.length <= 128 && !/[\u0000-\u001f\\/]/.test(name) ? name : '';
  return safe ? `#${index + 1} ${safe}` : `#${index + 1}`;
}

/**
 * Validate every explicitly requested image before dispatch. Any invalid entry fails the run
 * (`invalid-images`) instead of being silently skipped, so visual reviews never see fewer images than
 * requested. Error text only carries ordinal + base name + reason, never host absolute paths.
 */
export function validateCodexImages(images, effectiveCwd, { stagingDir = '', hostMediaOpts, inputModalities } = {}) {
  if (!Array.isArray(images) || images.length === 0) return [];
  assertImageSupport(inputModalities);
  const failures = [];
  if (images.length > MAX_CODEX_IMAGES) {
    failures.push({ index: -1, name: '', reason: `too-many-images (max ${MAX_CODEX_IMAGES}, got ${images.length})` });
  }
  let realRoot = resolve(effectiveCwd);
  try { realRoot = realpathSync(realRoot); } catch {}
  const accepted = [];
  let createdStaging = false;
  images.slice(0, MAX_CODEX_IMAGES).forEach((raw, index) => {
    const fail = reason => failures.push({ index, name: imageFailureLabel(index, raw), reason });
    if (typeof raw !== 'string' || !raw.trim()) return fail('empty-path');
    const trimmed = raw.trim();
    const candidate = resolve(effectiveCwd, trimmed);
    if (!ALLOWED_IMAGE_EXTS.has(extname(candidate).toLowerCase())) return fail('unsupported-extension');
    let lst;
    try { lst = lstatSync(candidate); } catch { return fail('not-found'); }
    if (lst.isSymbolicLink()) return fail('symlink-not-allowed');
    if (!lst.isFile()) return fail('not-a-regular-file');
    let realImg;
    try { realImg = realpathSync(candidate); } catch { return fail('not-found'); }
    const rel = relative(realRoot, realImg);
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      const hostCheck = inspectAllowedHostMedia(trimmed, hostMediaOpts);
      if (!hostCheck.allowed) return fail(hostCheck.reason || 'outside-working-directory');
      if (stagingDir) {
        try {
          createdStaging = true;
          const staged = stageHostMediaImage(hostCheck, stagingDir, { index });
          accepted.push(staged.stagedPath);
        } catch (err) {
          const safeCode = ['image-too-large', 'image-empty', 'source-changed'].includes(err?.message)
            ? err.message : 'staging-failed';
          return fail(safeCode);
        }
      } else {
        accepted.push(hostCheck.realPath);
      }
      return;
    }
    if (!ALLOWED_IMAGE_EXTS.has(extname(realImg).toLowerCase())) return fail('unsupported-extension');
    accepted.push(realImg);
  });
  if (failures.length) {
    if (createdStaging && stagingDir) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
    const detail = failures.map(f => (f.index < 0 ? f.reason : `${f.name}: ${f.reason}`)).join('; ');
    throw Object.assign(new Error(`Invalid Codex image attachment(s): ${detail}. Fix or remove them and retry; no image was sent.`), {
      code: 'invalid-images',
      details: failures.map(({ index, name, reason }) => ({ index, name, reason }))
    });
  }
  return accepted;
}

const TOOL_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'file_change']);
const ROLLOUT_REFRESH_MS = 2500;

export function sumToolTimeMs(intervals) {
  let total = 0;
  let end = -Infinity;
  for (const [start, stop] of [...intervals].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, stop - Math.max(end, start));
    end = Math.max(end, stop);
  }
  return total;
}

const CODEX_MODELS_CACHE_STALE_MS = 24 * 60 * 60_000;

function readCodexModelsCacheState(cacheFile = codexModelsCachePath(), nowMs = Date.now()) {
  let st;
  try {
    st = statSync(cacheFile);
  } catch {
    return {
      key: '',
      entries: MODEL_CATALOG.codex,
      meta: {
        modelSource: 'static-fallback',
        catalogUpdatedAt: null,
        mtimeMs: null,
        catalogStale: true,
        schemaValid: false,
        schemaStatus: 'missing'
      }
    };
  }
  const key = `${cacheFile}:${st.mtimeMs}:${st.size}`;
  const mtimeMs = Math.round(st.mtimeMs);
  const expired = nowMs - st.mtimeMs > CODEX_MODELS_CACHE_STALE_MS;
  let raw;
  try {
    raw = JSON.parse(readFileSync(cacheFile, 'utf8'));
  } catch {
    return {
      key,
      entries: MODEL_CATALOG.codex,
      meta: {
        modelSource: 'static-fallback',
        catalogUpdatedAt: mtimeMs,
        mtimeMs,
        catalogStale: true,
        schemaValid: false,
        schemaStatus: 'invalid-json'
      }
    };
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.models)) {
    return {
      key,
      entries: MODEL_CATALOG.codex,
      meta: {
        modelSource: 'static-fallback',
        catalogUpdatedAt: mtimeMs,
        mtimeMs,
        catalogStale: true,
        schemaValid: false,
        schemaStatus: 'invalid-schema'
      }
    };
  }
  const parsed = parseCodexModelsCache(raw);
  if (!parsed.length) {
    return {
      key,
      entries: MODEL_CATALOG.codex,
      meta: {
        modelSource: 'static-fallback',
        catalogUpdatedAt: mtimeMs,
        mtimeMs,
        catalogStale: true,
        schemaValid: false,
        schemaStatus: 'empty'
      }
    };
  }
  return {
    key,
    entries: parsed,
    meta: {
      modelSource: 'dynamic',
      catalogUpdatedAt: mtimeMs,
      mtimeMs,
      catalogStale: expired,
      schemaValid: true,
      schemaStatus: 'ok'
    }
  };
}

export function resolveCodexTransport({ startFingerprint, settings }) {
  if (startFingerprint?.transport === 'app-server' || settings?.platforms?.codex?.experimentalAppServer === true) {
    return 'app-server';
  }
  return startFingerprint?.transport || 'exec';
}

export function createCodexBackend({ codexBin: configuredBin, paths = getDataPaths(), hostMediaOpts, resolveOpts, verifyDesktop } = {}) {
  let discovery;
  function withModalities(entries) {
    if (!discovery || discovery.path !== codexModelsCachePath()) return entries;
    const now = Date.now();
    const models = new Map(entries.map(entry => [entry.id, entry]));
    for (const [id, { inputModalities, expires }] of discovery.values) {
      if (now >= expires) {
        discovery.values.delete(id);
        continue;
      }
      if (!SAFE_IDENT_RE.test(id) || id.startsWith('-')) continue;
      const entry = models.get(id) ?? { id, label: id, efforts: [] };
      models.set(id, { ...entry, inputModalities: [...inputModalities], supportsImages: supportsImages(inputModalities) });
    }
    return [...models.values()];
  }
  const findBin = () => codexExecutable(configuredBin === undefined ? resolveCodexCommand(resolveOpts) : asExecutableCommand(configuredBin));
  const verifyDesktopBin = (bin, signal) => {
    const opts = {
      ...(signal ? { signal } : {}),
      ...(resolveOpts?.platform ? { platform: resolveOpts.platform } : {}),
      ...(resolveOpts?.verifyFull ? { verifyFull: resolveOpts.verifyFull } : {})
    };
    return typeof verifyDesktop === 'function' ? verifyDesktop(bin, opts) : verifyDesktopCodex(bin, opts);
  };

  return {
    name: 'codex',

    async probe(settings, { hasPriorUse } = {}) {
      const executable = findBin();
      const codexBin = executable?.command;
      if (!codexBin || !existsSync(codexBin)) {
        return { available: false, error: 'codex CLI binary not found in standard paths' };
      }
      const source = executable.source ? { source: executable.source } : {};
      try {
        if (executable.source === 'chatgpt-app') {
          if (hasPriorUse && !await hasPriorUse()) return { ...source, skipped: true };
          if (!await verifyDesktopBin(codexBin)) return { available: false, ...source, error: CODEX_SIGNATURE_ERROR, errorCode: 'codex-signature-invalid' };
        }
        const ver = await new Promise((resolveVer, rejectVer) => {
          execFile(codexBin, [...executable.prefixArgs, '--version'], {
            env: buildSanitizedChildEnv({}, process.env, resolveBackendEnvPolicy(settings, 'codex')),
            encoding: 'utf8', timeout: 4000
          }, (err, stdout) => {
            if (err) rejectVer(err);
            else resolveVer(String(stdout || '').trim());
          });
        });
        const semver = parseSemver(ver);
        return { available: true, bin: codexBin, ...source, version: ver, semver,
          capabilities: { meetsExecBaseline: meetsMinVersion(semver, '0.40.0') } };
      } catch (err) {
        return { available: false, bin: codexBin, ...source, ...(err?.killed && { timedOut: true }), error: codexDiagnostic(err?.message || String(err)) };
      }
    },

    getCatalogMeta(settings) {
      if (settings?.platforms?.codex?.enabled === false) {
        return {
          modelSource: 'static-fallback',
          catalogUpdatedAt: null,
          mtimeMs: null,
          catalogStale: false,
          schemaValid: false,
          schemaStatus: 'disabled'
        };
      }
      const cacheFile = codexModelsCachePath();
      try {
        const st = statSync(cacheFile);
        const key = `${cacheFile}:${st.mtimeMs}:${st.size}`;
        if (this._modelsCache?.key === key && this._modelsCache.meta) {
          return {
            ...this._modelsCache.meta,
            catalogStale: !this._modelsCache.meta.schemaValid || (Date.now() - st.mtimeMs > CODEX_MODELS_CACHE_STALE_MS)
          };
        }
      } catch {}
      const state = readCodexModelsCacheState(cacheFile);
      this._modelsCache = state;
      return { ...state.meta };
    },

    getModels(settings) {
      if (settings?.platforms?.codex?.enabled === false) return MODEL_CATALOG.codex;
      const cacheFile = codexModelsCachePath();
      try {
        const st = statSync(cacheFile);
        const key = `${cacheFile}:${st.mtimeMs}:${st.size}`;
        if (this._modelsCache?.key === key) return withModalities(this._modelsCache.entries);
      } catch {}
      const state = readCodexModelsCacheState(cacheFile);
      this._modelsCache = state;
      return withModalities(state.entries);
    },

    buildFingerprintExtras({ settings, effectiveCwd } = {}) {
      return buildCodexFingerprintExtras({ settings, effectiveCwd });
    },

    // Read-only account quota probe used by the live quota sync (never starts a thread or turn).
    async readAccountLimits(settings, { signal = null, timeoutMs, hasPriorUse } = {}) {
      if (settings?.platforms?.codex?.enabled === false) return { ok: false, code: 'not-supported' };
      const executable = findBin();
      const codexBin = executable?.command;
      if (!codexBin || !existsSync(codexBin)) return { ok: false, code: 'codex-not-found' };
      if (executable.source === 'chatgpt-app') {
        if (hasPriorUse && !await hasPriorUse()) return { ok: true, skipped: true, code: 'unused-desktop' };
        if (!await verifyDesktopBin(codexBin, signal)) return { ok: false, code: 'codex-signature-invalid', error: CODEX_SIGNATURE_ERROR };
      }
      const env = buildSanitizedChildEnv(buildSubagentRecursionEnv('', 1), process.env, resolveBackendEnvPolicy(settings, 'codex'));
      // Same plugin policy as the run transports, so the throwaway server starts nothing extra.
      const args = settings?.platforms?.codex?.disablePlugins !== false ? ['--disable', 'plugins'] : [];
      return readCodexAccountLimits({ codexBin: executable, env, args, signal, ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}) });
    },

    async history(settings, action, busy, reserve) {
      const cfg = settings.platforms.codex;
      try {
        const codexBin = findBin();
        if (!cfg.enabled || !codexBin?.command) throw new Error();
        if (codexBin.source === 'chatgpt-app' && !await verifyDesktopBin(codexBin)) {
          throw Object.assign(new Error(CODEX_SIGNATURE_ERROR), { code: 'codex-signature-invalid' });
        }
        const env = buildSanitizedChildEnv(buildSubagentRecursionEnv('', 1), process.env, resolveBackendEnvPolicy(settings, 'codex'));
        return await withHistoryServer({ codexBin, env }, rpc => manageHistory(rpc, cfg, action, busy, reserve));
      } catch (error) {
        const reason = error.code === 'codex-signature-invalid' ? CODEX_SIGNATURE_ERROR : '请检查 Codex CLI 是否已启用并更新到支持历史分组的版本。';
        if (action) throw Object.assign(new Error(reason), { code: 'codex-history-unavailable' });
        return { ok: true, available: false, total: 0, ungroupedCount: 0, archivableCount: 0,
          sectionName: cfg.historySectionName, sectionId: null, reason };
      }
    },

    async execute(ctx) {
      const history = ctx.settings?.platforms?.codex;
      if (!ctx.isResume && history?.historyMode === 'ephemeral') ctx = { ...ctx, ephemeral: true };
      if (ctx.isResume && ctx.ephemeral === true) ctx = { ...ctx, ephemeral: false };
      const executable = findBin();
      const codexBin = executable?.command;
      const {
        runId, isResume, isFork, forkFromBackendSessionId,
        prompt, systemPrompt, effectiveCwd,
        model, effort, permission, backendSessionId, startFingerprint,
        ephemeral, images, settings, allowWebSearch, signal, modelWindows,
        registerAbortHandler, onProcessLaunched, onBackendSessionId,
        onEvent, onStatusLine, onUsage
      } = ctx;

      assertRunNotAborted(signal);
      if (!codexBin || !existsSync(codexBin)) {
        throw Object.assign(new Error('Codex CLI binary not found; install Codex CLI first.'), { code: 'codex-not-found' });
      }
      if (executable.source === 'chatgpt-app') {
        const verified = await verifyDesktopBin(codexBin, signal);
        assertRunNotAborted(signal);
        if (!verified) {
          throw Object.assign(new Error(CODEX_SIGNATURE_ERROR), {
            code: 'codex-signature-invalid'
          });
        }
      }

      // Frozen startFingerprint values win on resume (prompt-cache stability); legacy sessions without
      // them fall back to live settings exactly as before.
      const runCfg = resolveCodexRunConfig({ startFingerprint, settings });

      // Validate & auto-stage allowlisted host-uploaded images before any other work.
      const imageStagingDir = (Array.isArray(images) && images.length && paths?.runsRuntimeDir)
        ? join(paths.runsRuntimeDir, String(runId || `codex_${Date.now()}`).replace(/[^A-Za-z0-9._-]/g, '_'), 'staged-images')
        : '';
      let restoreParent;
      const cleanupStagedImages = () => {
        if (!imageStagingDir) return;
        try { rmSync(imageStagingDir, { recursive: true, force: true }); } catch {}
      };
      try {
      const transport = resolveCodexTransport(ctx);
      const resolveInputModalities = id => this.getModels(settings).find(entry => entry.id === id)?.inputModalities;
      const inputModalities = images?.length && transport === 'exec' ? resolveInputModalities(model) : undefined;
      const imagePaths = validateCodexImages(images, effectiveCwd, {
        stagingDir: imageStagingDir, hostMediaOpts, inputModalities
      });

      // Strictly place ALL flags BEFORE `resume` / `fork` subcommands
      const args = ['exec', '--json', '--skip-git-repo-check', '-C', effectiveCwd];
      if (ephemeral === true) {
        args.push('--ephemeral');
      }
      const configStart = args.length;
      if (runCfg.disablePlugins) {
        args.push('--disable', 'plugins');
      }
      if (runCfg.disableMultiAgentV2) {
        args.push('--disable', 'multi_agent_v2');
      }
      args.push('-c', 'approval_policy="never"');

      // MCP servers are only switched off when config.toml still declares them (never synthesize stubs
      // for built-in app servers like codex_app). With a frozen fingerprint the enabled set is pinned to
      // turn 1: a server stays on only if it was allowed and not disabled then; newly added servers or
      // later allow-list edits cannot change the tool surface mid-conversation.
      const discoveredMcps = discoverCodexMcpNames(effectiveCwd);
      for (const [mcpName,self] of discoveredMcps) {
        const disable = self
          || (runCfg.enabledMcps ? !runCfg.enabledMcps.has(mcpName) : !runCfg.allowedMcpServers.has(mcpName))
          || Boolean(runCfg.disabledMcps?.has(mcpName));
        if (disable) {
          const tomlKey = /^[A-Za-z0-9_-]+$/.test(mcpName) ? mcpName : JSON.stringify(mcpName);
          args.push('-c', `mcp_servers.${tomlKey}.enabled=false`);
        }
      }

      assertWebSearchPolicy('codex', permission, allowWebSearch);
      const webSearch = permission === 'read-only' && allowWebSearch === true ? 'live' : 'disabled';
      args.push('-c', `web_search="${webSearch}"`);
      // Capture only the shared config flags, never exec-specific flags or subcommands.
      const appServerArgs = args.slice(configStart);
      args.push(...isolationArgs(ephemeral, startFingerprint?.memoryIsolated));
      if (model) args.push('-m', model);
      if (effort) {
        if (!SAFE_TOML_TOKEN_RE.test(effort)) {
          throw Object.assign(new Error(`Invalid Codex reasoning effort: ${effort}`), { code: 'invalid-effort' });
        }
        args.push('-c', `model_reasoning_effort="${effort}"`);
      }
      if (runCfg.serviceTier) {
        if (!SAFE_TOML_TOKEN_RE.test(runCfg.serviceTier)) {
          throw Object.assign(new Error(`Invalid Codex serviceTier: ${runCfg.serviceTier}`), { code: 'invalid-service-tier' });
        }
        args.push('-c', `service_tier="${runCfg.serviceTier}"`);
      }

      for (const realImg of imagePaths) args.push('--image', realImg);

      if (permission === 'read-only') {
        args.push('-s', 'read-only');
      } else if (permission === 'workspace-exec') {
        args.push('-s', 'workspace-write');
      } else if (permission === 'full-access') {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      } else {
        throw Object.assign(new Error(`Unsupported Codex permission: ${permission}`), { code: 'unsupported-permission' });
      }

      if (isFork && forkFromBackendSessionId) {
        args.push('fork', forkFromBackendSessionId, '-');
      } else if (isResume && backendSessionId) {
        args.push('resume', backendSessionId, '-');
      } else {
        args.push('-');
      }

      // Snapshot baseline rollout totals BEFORE running on resume so this run records ONLY per-turn deltas!
      let baselineRolloutTotals = null;
      let rolloutPath = isResume && backendSessionId ? findCodexRolloutFile(backendSessionId) : null;
      const hadPreRollout = Boolean(rolloutPath);
      let limitsSince = Infinity, preLimitsSig = '';
      const readTelemetry = path => readRolloutTokenTelemetry(path, { limitsSince });
      const totalsOf = usage => ({
        input: Number(usage?.input_tokens || 0),
        cached: Number(usage?.cached_input_tokens || 0),
        thinking: Number(usage?.reasoning_output_tokens || 0),
        output: Number(usage?.output_tokens || 0),
        total: usage?.total_tokens
      });
      // P1-3: a fork's rollout begins with a copy of the parent's history, including its last
      // token_count. The parent's totals and limits are the baseline; only progress beyond them is ours.
      let forkParentKnown = false;
      let forkParentLimits = null;
      if (isResume && backendSessionId) {
        if (rolloutPath) {
          try { limitsSince = statSync(rolloutPath).size; } catch {}
        }
        const preInfo = readRolloutTokenTelemetry(rolloutPath);
        preLimitsSig = rateLimitsSignature(preInfo?.rate_limits);
        if (preInfo?.total_token_usage) {
          baselineRolloutTotals = totalsOf(preInfo.total_token_usage);
        }
      } else if (isFork && forkFromBackendSessionId) {
        const parentRollout = findCodexRolloutFile(forkFromBackendSessionId);
        forkParentKnown = Boolean(parentRollout);
        const parentInfo = readRolloutTokenTelemetry(parentRollout);
        forkParentLimits = parentInfo?.rate_limits || null;
        if (forkParentKnown) baselineRolloutTotals = totalsOf(parentInfo?.total_token_usage);
      }
      const forkParentSig = forkParentLimits ? rateLimitsSignature(forkParentLimits) : '';
      const advancedPastBaseline = usage => Boolean(usage && baselineRolloutTotals && (
        Number(usage.input_tokens || 0) > baselineRolloutTotals.input
        || Number(usage.cached_input_tokens || 0) > baselineRolloutTotals.cached
        || Number(usage.output_tokens || 0) > baselineRolloutTotals.output
        || Number(usage.reasoning_output_tokens || 0) > baselineRolloutTotals.thinking
        || (Number.isFinite(baselineRolloutTotals.total) && usage.total_tokens > baselineRolloutTotals.total)
      ));
      const isFreshRolloutLimits = info => {
        if (!info?.rate_limits) return false;
        if (isFork) {
          if (!forkParentKnown) return false;
          if (advancedPastBaseline(info.total_token_usage)) return true;
          return rateLimitsSignature(info.rate_limits) !== forkParentSig;
        }
        if (!isResume || !hadPreRollout) return true;
        return info.appendedLimits === true || advancedPastBaseline(info.total_token_usage)
          || Boolean(preLimitsSig && rateLimitsSignature(info.rate_limits) !== preLimitsSig);
      };

      // Sanitized child env: strips ALL ANTIGRAVITY_* secrets!
      const env = buildSanitizedChildEnv({
        ...buildSubagentRecursionEnv(runId, 1),
        ...(permission === 'read-only' ? { GIT_OPTIONAL_LOCKS: '0' } : {})
      }, process.env, resolveBackendEnvPolicy(settings, 'codex'));

      // Only prepend systemPrompt on Turn 1 (avoid repeating system prompt every turn on resume/fork!)
      const fullPrompt = (!isResume && !isFork && systemPrompt?.trim())
        ? `${systemPrompt.trim()}\n\n---\n\n${prompt}`
        : prompt;

      if (transport === 'app-server') {
        return await executeAppServer(ctx, {
          resolveInputModalities,
          onModalities(values) {
            const path = codexModelsCachePath();
            if (discovery?.path !== path) discovery = { path, values: new Map() };
            // Only explicit observations refresh that model's expiry, even on the last page.
            const expires = Date.now() + CODEX_MODELS_CACHE_STALE_MS;
            for (const [id, inputModalities] of values) discovery.values.set(id, { inputModalities, expires });
          },
          isArchived: id => findCodexRolloutFile(id)?.includes('archived_sessions/'),
          codexBin: executable, args: appServerArgs, env, webSearch, imagePaths, fullPrompt, runCfg,
          baseline: baselineRolloutTotals, isAuthFailure: isCodexAuthFailure,
          ...(isFork ? { forkBaseline: { known: forkParentKnown, rateLimits: forkParentLimits } } : {}),
          isFreshRolloutLimits,
          readTelemetry(id) {
            const path = findCodexRolloutFile(id);
            return path && readTelemetry(path);
          }
        });
      }

      const configuredCompactWindow = readCodexCompactLimit();
      const compaction = createCompactionTracker({ onEvent, onStatusLine });
      onStatusLine('正在启动 Codex CLI…', 'running');
      assertRunNotAborted(signal);
      const runStartedAt = Date.now();
      // The exec transport otherwise labels these threads as ordinary user CLI conversations.
      if (history?.historyMode === 'section' || history?.historyMode === 'archive') {
        env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = 'agy_subagents';
      }
      const source = isFork ? forkFromBackendSessionId : backendSessionId;
      const maintenance = work => withHistoryServer({ codexBin: executable, env }, work);
      if (source && findCodexRolloutFile(source)?.includes('archived_sessions/')) {
        const restored = await maintenance(rpc => restoreThread(rpc, source));
        if (restored && isFork) restoreParent = () => maintenance(rpc => rpc.request('thread/archive', { threadId: source }, 4000));
        assertRunNotAborted(signal);
      }
      const proc = spawn(codexBin, [...executable.prefixArgs, ...args], {
        cwd: effectiveCwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      proc.stdin.on('error', () => {});

      const cancellation = monitorProcessCancellation(proc, signal);
      const exit = observeProcessExit(proc, { cancellation });
      const abortProc = cancellation.abort;
      let userCancelled = false;
      registerAbortHandler(() => {
        userCancelled = true;
        return abortProc();
      });

      let threadId = isFork ? '' : (backendSessionId || '');
      const identity = sessionIdBarrier(onBackendSessionId, onEvent, abortProc);
      let lastAgentMessageText = '';
      let sawTurnCompleted = false;
      let sawToolExecution = false;
      let turnFailure = null;
      let lastErrorEventMessage = '';
      let unresolvedErrorMessage = '';
      let stderrTail = '';
      let lastRolloutReadAt = -Infinity;
      let rolloutUsage = null;
      let exactTurnUsage = null;
      let lastUsageJson = '';
      let pendingUsage = Promise.resolve();
      const itemStartTimes = new Map();
      const toolIntervals = [];
      const completedItems = new Set();

      const updateUsage = ({ turnUsage = null, force = false } = {}) => {
        const now = Date.now();
        const canReadRollout = force || now - lastRolloutReadAt >= ROLLOUT_REFRESH_MS;
        if (!canReadRollout && !turnUsage) return;
        if (canReadRollout) {
          lastRolloutReadAt = now;
          if (threadId && (!rolloutPath || !existsSync(rolloutPath))) rolloutPath = findCodexRolloutFile(threadId);
          const info = readTelemetry(rolloutPath);
          if (info?.rate_limits && isFreshRolloutLimits(info)) ctx.onRateLimits?.(info.rate_limits, 'codex-rollout');
          if (info?.last_token_usage || info?.total_token_usage) rolloutUsage = info;
        }
        const total = rolloutUsage?.total_token_usage;
        const baseline = baselineRolloutTotals;
        const input = Number(total?.input_tokens || 0);
        const cached = Number(total?.cached_input_tokens || 0);
        const output = Number(total?.output_tokens || 0);
        const thinking = Number(total?.reasoning_output_tokens || 0);
        const freshRollout = rolloutUsage && ((!isFork && (!isResume || !hadPreRollout))
          || advancedPastBaseline(total));
        const elapsedToolMs = sumToolTimeMs([...toolIntervals, ...[...itemStartTimes.values()].map(start => [start, now])]);
        const genMs = Math.max(100, now - runStartedAt - elapsedToolMs);
        if (turnUsage) {
          const outputTokens = Number(turnUsage.output_tokens || 0);
          const rawReasoning = turnUsage.reasoning_output_tokens ?? turnUsage.reasoning_tokens;
          const reasoningTokens = rawReasoning != null && Number.isFinite(Number(rawReasoning)) && Number(rawReasoning) >= 0
            ? Number(rawReasoning) : null;
          exactTurnUsage = {
            input: Number(turnUsage.input_tokens || 0),
            cached: Number(turnUsage.cached_input_tokens || 0),
            output: outputTokens,
            thinking: reasoningTokens,
            speedTps: outputTokens > 0 ? Math.round((outputTokens * 10_000) / genMs) / 10 : null
          };
        }
        if (!exactTurnUsage && !freshRollout) return;

        const last = freshRollout ? rolloutUsage.last_token_usage : null;
        const winInfo = modelWindows.resolve('codex', model, { configuredCompactWindow, runtimeWindow: rolloutUsage?.model_context_window || null });
        const lastUsage = codexLastUsage(last);
        // A turn can span many context windows. Only the last sample measures occupancy.
        const lastTotal = last?.total_tokens ?? (lastUsage
          ? lastUsage.inputTokens + lastUsage.cacheReadTokens + lastUsage.outputTokens : null);
        const contextTokens = Number.isSafeInteger(lastTotal) && lastTotal >= 0 ? lastTotal : null;
        const turnInput = exactTurnUsage?.input ?? Math.max(0, input - (baseline?.input || 0));
        const turnCached = exactTurnUsage?.cached ?? Math.max(0, cached - (baseline?.cached || 0));
        const turnOutput = exactTurnUsage?.output ?? Math.max(0, output - (baseline?.output || 0));
        const rolloutThinking = freshRollout && total && total.reasoning_output_tokens != null && Number.isFinite(Number(total.reasoning_output_tokens))
          ? Math.max(0, thinking - (baseline?.thinking || 0))
          : null;
        const turnThinking = exactTurnUsage?.thinking ?? rolloutThinking;
        const usage = {
          usageSource: exactTurnUsage || !baseline ? 'reported' : 'derived',
          lastUsage,
          model,
          contextTokens,
          windowSource: winInfo.windowSource,
          contextWindow: winInfo.contextWindow,
          compactWindow: winInfo.compactWindow ?? null,
          compactSource: winInfo.compactSource ?? 'none',
          compactEnabled: winInfo.compactEnabled ?? null,
          inputTokens: Math.max(0, turnInput - turnCached),
          cacheReadTokens: turnCached,
          cacheCreateTokens: 0,
          outputTokens: turnOutput,
          thinkingTokens: turnThinking,
          cacheTtl: 'codex-auto',
          costUsd: null,
          speedTps: exactTurnUsage ? exactTurnUsage.speedTps : turnOutput > 0 ? Math.round((turnOutput * 10_000) / genMs) / 10 : null
        };
        const json = JSON.stringify(usage);
        if (json === lastUsageJson) return;
        lastUsageJson = json;
        pendingUsage = pendingUsage.then(() => onUsage(usage)).catch(() => {});
      };

      let failure = null;
      const stopWithError = err => {
        if (failure || signal?.aborted) return;
        failure = err;
        onStatusLine(codexDiagnostic(err.message), 'error');
        void abortProc();
      };
      const watchdog = startBackendWatchdog(resolveBackendTimeouts(settings, 'codex'), kind => {
        const code = kind === 'idle' ? 'codex-idle-timeout' : 'codex-timeout';
        stopWithError(Object.assign(new Error(`Codex ${kind} timeout.`), { code }));
      });

      const processLine = line => {
        if (!line.trim()) return;
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (!ev || typeof ev.type !== 'string') return;
        watchdog.activity();

        if (ev.type === 'thread.started' && ev.thread_id) {
          if (isResume && !isFork && backendSessionId && ev.thread_id !== backendSessionId) {
            const mismatchErr = Object.assign(
              new Error(`Codex resumed unexpected thread ID: expected "${backendSessionId}", got "${ev.thread_id}".`),
              { code: 'thread-id-mismatch' }
            );
            identity.fail(mismatchErr);
            stopWithError(mismatchErr);
            return;
          }
          if (threadId !== ev.thread_id) {
            threadId = ev.thread_id;
            rolloutPath = null;
            rolloutUsage = null;
          }
          if (ephemeral !== true) {
            identity.record(threadId, model);
          }
          onStatusLine(`Codex 会话已建立 (${model})`, 'running');
          return;
        }

        if (ev.type === 'turn.started') {
          onStatusLine('Codex 正在思考与执行…', 'running');
          return;
        }

        if (ev.item && ev.type.startsWith('item.')) {
          if (['context_compaction', 'contextCompaction'].includes(ev.item.type)) {
            if (ev.type === 'item.started') compaction.start(ev.item.id);
            if (ev.type === 'item.completed') compaction.complete(ev.item.id, ev.item, ev.item.started_at ?? '');
            return;
          }
          compaction.resume();
        }
        if (ev.type === 'item.started' && ev.item) {
          const item = ev.item;
          const id = item.id || `item_${Date.now()}`;
          if (completedItems.has(id)) return;
          if (TOOL_ITEM_TYPES.has(item.type) && !itemStartTimes.has(id)) itemStartTimes.set(id, Date.now());
          if (item.type === 'command_execution') {
            const command = redactText(String(item.command || '')).replace(/\s+/g, ' ').trim().slice(0, 120);
            onStatusLine(command ? `正在运行命令: ${command}` : '正在运行命令…', 'running');
            onEvent({
              itemId: `tool:${id}`,
              type: 'tool_call',
              status: 'running',
              payload: {
                toolId: id,
                name: 'Bash',
                target: redactText(String(item.command || '')).slice(0, 120),
                ...codexToolArgsFields({ command: item.command || '' })
              }
            });
          } else if (item.type === 'reasoning') {
            onEvent({
              itemId: `think:${id}`,
              type: 'thinking_delta',
              status: 'running',
              payload: { text: item.text || '' }
            });
          } else if (item.type === 'agent_message') {
            onEvent({
              itemId: `text:${id}`,
              type: 'text_delta',
              status: 'running',
              payload: { text: item.text || '' }
            });
          } else if (item.type === 'mcp_tool_call' || item.type === 'web_search' || item.type === 'file_change') {
            const [label, target] = item.type === 'file_change'
              ? ['正在编辑文件', codexItemTarget(item)]
              : item.type === 'web_search'
                ? ['正在搜索', item.query]
                : ['正在调用 MCP 工具', [item.server, item.tool].filter(Boolean).join('/')];
            const hint = redactText(String(target || '')).replace(/\s+/g, ' ').trim().slice(0, 120);
            onStatusLine(hint ? `${label}: ${hint}` : `${label}…`, 'running');
            onEvent({
              itemId: `tool:${id}`,
              type: 'tool_call',
              status: 'running',
              payload: {
                toolId: id,
                name: item.tool || item.type,
                target: redactText(codexItemTarget(item)).slice(0, 120),
                ...codexToolArgsFields(item.arguments)
              }
            });
          }
          return;
        }

        if (ev.type === 'item.completed' && ev.item) {
          const item = ev.item;
          const id = item.id || `item_${Date.now()}`;
          if (completedItems.has(id)) return;
          completedItems.add(id);
          const endedAt = Date.now();
          const startedAt = itemStartTimes.get(id);
          const durationMs = startedAt == null ? null : Math.max(0, endedAt - startedAt);
          if (durationMs !== null) {
            toolIntervals.push([startedAt, endedAt]);
            itemStartTimes.delete(id);
          }

          if (item.type === 'command_execution') {
            sawToolExecution = true;
            const rawOut = String(item.aggregated_output || '');
            const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
            const safeOut = truncateHeadTail(exitCode ? redactCodexDiagnostic(rawOut) : redactText(rawOut), 16_384);
            const classification = classifyCommandDisplay({
              command: item.command || '',
              exitCode,
              stderr: exitCode !== 0 ? rawOut : '',
              output: rawOut,
              cwd: effectiveCwd,
              timedOut: item.status === 'timed_out',
              cancelled: item.status === 'cancelled'
            });
            onEvent({
              itemId: `tool:${id}`,
              type: 'tool_call_update',
              status: classification.displayState,
              payload: {
                toolId: id,
                name: 'Bash',
                target: redactText(String(item.command || '')).slice(0, 120),
                ...codexToolArgsFields({ command: item.command || '' }),
                output: safeOut.text,
                truncated: safeOut.truncated,
                exitCode,
                classification,
                durationMs
              }
            });
          } else if (item.type === 'reasoning') {
            onEvent({
              itemId: `think:${id}`,
              type: 'thinking_done',
              status: 'done',
              payload: { text: item.text || '' }
            });
          } else if (item.type === 'agent_message') {
            const txt = typeof item.text === 'string' ? item.text : '';
            if (txt.trim()) lastAgentMessageText = txt;
            onEvent({
              itemId: `text:${id}`,
              type: 'text_done',
              status: 'done',
              payload: { text: txt }
            });
          } else if (item.type === 'mcp_tool_call' || item.type === 'web_search' || item.type === 'file_change') {
            sawToolExecution = true;
            const rawOut = typeof item.result === 'string'
              ? item.result
              : JSON.stringify(item.result || item.changes || '');
            const isErr = item.status === 'failed' || Boolean(item.error);
            const safeOut = truncateHeadTail(isErr ? redactCodexDiagnostic(rawOut) : redactText(rawOut), codexToolOutputLimit(item));
            onEvent({
              itemId: `tool:${id}`,
              type: 'tool_call_update',
              status: isErr ? 'error' : 'ok',
              payload: {
                toolId: id,
                name: item.tool || item.type,
                target: redactText(codexItemTarget(item)).slice(0, 120),
                ...codexToolArgsFields(item.arguments),
                output: safeOut.text,
                truncated: safeOut.truncated,
                isError: isErr,
                durationMs
              }
            });
          }
          updateUsage();
          return;
        }

        if (ev.type === 'turn.completed') {
          sawTurnCompleted = true;
          unresolvedErrorMessage = '';
          if (!exactTurnUsage) updateUsage({ turnUsage: ev.usage || null });
          return;
        }

        if (ev.type === 'error' || ev.type === 'turn.failed') {
          const message = ev.message || ev.error?.message || 'Codex reported a failed turn.';
          if (ev.type === 'turn.failed') turnFailure = message;
          else {
            lastErrorEventMessage = String(message);
            unresolvedErrorMessage = String(message);
          }
          onStatusLine(`Codex 错误: ${codexDiagnostic(message)}`, 'error');
        }
      };

      const onStderr = chunk => {
        if (chunk && chunk.trim()) watchdog.activity();
        stderrTail = (stderrTail + chunk).slice(-4000);
      };
      const output = readCliOutput(proc, {
        exit, cancellation, watchdog, onLine: processLine, onStderr, onFrameError: stopWithError
      });

      try {
        await onProcessLaunched({ pid: proc.pid, pgid: proc.pid });
        assertRunNotAborted(signal);
        proc.stdin.write(fullPrompt, 'utf8');
        proc.stdin.end();

        const { outcome } = await output.finished;
        await identity.flush();
        updateUsage({ force: true });
        await pendingUsage;

        const residualDead = await exit.waitResidualCleanup();
        const cancelled = cancellation.requested ? await abortProc() : null;
        if (!residualDead || cancelled?.status === 'cancel_unconfirmed') {
          return { status: 'cancel_unconfirmed', finalText: lastAgentMessageText };
        }
        if (outcome?.spawnError) throw outcome.spawnError;
        const managed = () => threadId && !ephemeral && managedRollout(rolloutPath, threadId);
        const organize = async rpc => {
          const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false }, 3000);
          if (thread?.originator !== 'agy_subagents' || thread.id !== threadId) return;
          if (history.historyMode === 'archive') await rpc.request('thread/archive', { threadId }, 4000);
          else await groupThread(rpc, thread, history, ctx.title);
        };
        if ((!isResume || isFork) && history?.historyMode === 'section' && managed())
          groupInBackground({ codexBin: executable, env }, organize);
        if (signal?.aborted || userCancelled) {
          return { status: 'interrupted', finalText: lastAgentMessageText };
        }
        if (failure || turnFailure || unresolvedErrorMessage || outcome?.code !== 0) {
          const rawMessage = failure?.message || turnFailure || unresolvedErrorMessage || stderrTail.trim() || `Codex exited with ${outcome?.code ?? outcome?.signal ?? "unknown status"}`;
          const authTexts = typeof turnFailure === 'string' && turnFailure.trim()
            ? [turnFailure]
            : [unresolvedErrorMessage || lastErrorEventMessage, stderrTail];
          if (!failure && isCodexAuthFailure(authTexts)) {
            return {
              status: 'auth_required',
              finalText: lastAgentMessageText,
              errorCode: 'codex-auth-required',
              errorMessage: CODEX_AUTH_MESSAGE
            };
          }
          const errorMessage = codexDiagnostic(rawMessage);
          const quotaInfo = !failure ? parseQuotaError('codex', authTexts) : { isQuota: false };
          if (quotaInfo.isQuota) {
            return {
              status: 'failed',
              finalText: lastAgentMessageText,
              errorCode: 'quota-exceeded',
              errorMessage,
              quotaInfo
            };
          }
          return {
            status: 'failed',
            finalText: lastAgentMessageText,
            errorCode: failure?.code || (turnFailure ? 'codex-turn-failed' : unresolvedErrorMessage ? 'codex-error-event' : 'codex-exit-error'),
            errorMessage
          };
        }
        if (!sawTurnCompleted && !lastAgentMessageText && !sawToolExecution) {
          return {
            status: 'failed', finalText: '', errorCode: 'codex-missing-result',
            errorMessage: 'Codex 正常退出，但未收到 turn.completed、有效回复或工具执行结果。'
          };
        }
        if (history?.historyMode === 'archive' && managed()) await maintenance(organize).catch(() => {});
        onStatusLine(t('已完成'), 'done');
        return {
          status: 'completed',
          finalText: lastAgentMessageText
        };
      } catch (err) {
        const cancelled = await abortProc();
        if (cancelled.status === 'cancel_unconfirmed') err.cancelUnconfirmed = true;
        throw err;
      } finally {
        output.dispose();
        cancellation.dispose();
        if (cancellation.requested) {
          for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe.destroy();
        }
      }
      } finally {
        cleanupStagedImages();
        if (restoreParent) await ctx.restoreForkParent?.(restoreParent).catch(() => {});
      }
    }
  };
}
