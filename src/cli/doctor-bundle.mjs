import { createCliTranslator } from '../i18n/cli.mjs';
import { extractEnvProxySecrets } from '../shared/network-transport.mjs';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { homedir, release as osRelease, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_LAUNCH_LABEL, getDataPaths, getPluginRoot } from '../shared/constants.mjs';
import { isSensitiveEntry, redactText, redactUrlSecrets } from '../shared/redact.mjs';
import { createUstarTarGz } from '../shared/ustar.mjs';

const SENSITIVE_KEY_RE = /^(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|x-sidecar-token|aws_secret_access_key|AccountKey|authorization|proxy-authorization|cookie|set-cookie|password|secret|token|codex[-_]?account[-_]?salt|codexAccountSalt)$/i;

const EXTRA_SECRET_PATTERNS = [
  // Full-value HTTP auth & cookie header redaction FIRST so Basic/Digest/escaped-JSON/arrays/multi-segment cookies never leak
  { key: 'authHeaderJson', re: /((?:\\?")\b(?:authorization|proxy-authorization|set-cookie|cookie)\b(?:\\?")\s*[:=]\s*(?:\\?"))((?:\\.|[^\\\r\n"])+)((?:\\?"))/gi, rep: '$1[REDACTED]$3' },
  { key: 'authHeaderJsonSingle', re: /((?:\\?')\b(?:authorization|proxy-authorization|set-cookie|cookie)\b(?:\\?')\s*[:=]\s*(?:\\?'))((?:\\.|[^\\\r\n'])+)((?:\\?'))/gi, rep: '$1[REDACTED]$3' },
  { key: 'authHeaderJsonArray', re: /((?:\\?["'])\b(?:authorization|proxy-authorization|set-cookie|cookie)\b(?:\\?["'])\s*:\s*)\[(?:\s*(?:\\?")(?:\\.|[^"\\\r\n])*(?:\\?")\s*,?)*\s*\]/gi, rep: '$1["[REDACTED]"]' },
  { key: 'authHeaderJsonArrayFallback', re: /((?:\\?["'])\b(?:authorization|proxy-authorization|set-cookie|cookie)\b(?:\\?["'])\s*:\s*)\[[^\r\n]*/gi, rep: '$1["[REDACTED]"]' },
  { key: 'authHeaderLine', re: /((?<!["'])\b(?:authorization|proxy-authorization|set-cookie|cookie)\b\s*[:=]\s*)([^\r\n]+)/gi, rep: '$1[REDACTED]' },
  { key: 'bearerToken', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, rep: 'Bearer [REDACTED]' },
  { key: 'basicAuth', re: /\bBasic\s+[A-Za-z0-9+/=_-]+/gi, rep: 'Basic [REDACTED]' },
  { key: 'apiKey', re: /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|ya29\.[0-9A-Za-z._-]{20,}|xox[baprs]-[0-9]{6,}-[0-9A-Za-z-]{4,}|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|npm_[0-9A-Za-z]{20,})\b/g, rep: '[REDACTED]' },
  { key: 'runToken', re: /(["']?\b(?:_run_token|run_token|runToken|run_secret|runSecret)\b["']?\s*[:=]\s*["']?)([^"'\s,}]{4,})(["']?)/gi, rep: '$1[REDACTED]$3' },
  { key: 'codexSalt', re: /(["']?\b(?:codex[-_]?account[-_]?salt|codexAccountSalt)\b["']?\s*[:=]\s*["']?)([^"'\s,}]{4,})(["']?)/gi, rep: '$1[REDACTED]$3' },
  { key: 'codexSalt', re: /\bcodex-account-salt\b/gi, rep: '[REDACTED]' },
  { key: 'genericSecret', re: /(?<![?&]X-Amz-Security-)(["']?\b(?:authorization|x-sidecar-token|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|admin[-_]?token|auth[-_]?token|password|passwd|secret|token|cookie)\b["']?\s*[:=]\s*["']?)([^\s"',;}{]{4,})(["']?)/gi, rep: '$1[REDACTED]$3' },
  { key: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, rep: '[REDACTED_EMAIL]' }
];

const SHARED_REDACT_MARKERS_RE = /<redacted(?:-[a-z-]+)?>/g;
const USERS_PATH_RE = /\/Users\/(?!<USER>(?:\/|$|\s|["'`,;)\]}]))[A-Za-z0-9._-]+/g;
const LINUX_HOME_PATH_RE = /\/home\/(?!<USER>(?:\/|$|\s|["'`,;)\]}]))[A-Za-z0-9._-]+/g;
const WORKTREE_PATH_RE = /\bworktrees\/[A-Za-z0-9._-]+/g;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function bump(counts, key, delta = 1) {
  if (!counts || delta <= 0) return;
  counts[key] = (counts[key] || 0) + delta;
}

function replaceWithCount(text, re, replacement, counts, countKey) {
  let hits = 0;
  const next = text.replace(re, (...args) => {
    hits++;
    if (typeof replacement === 'function') return replacement(...args);
    return replacement.replace(/\$(\d)/g, (_, idx) => args[Number(idx)] ?? '');
  });
  if (hits > 0) bump(counts, countKey, hits);
  return next;
}

function sanitizeString(raw, ctx, depth = 0) {
  if (typeof raw !== 'string' || !raw) return raw;
  const trimmed = raw.trim();
  if (depth < 12 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return JSON.stringify(sanitizeNode(parsed, ctx, depth + 1));
      }
    } catch {}
  }
  const { home, realHome, extraSecrets = [], counts } = ctx;
  let out = raw;
  if (depth < 10 && out.includes('\n')) {
    out = out.split('\n').map(line => {
      const t = line.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try {
          const parsed = JSON.parse(t);
          if (parsed && typeof parsed === 'object') {
            return JSON.stringify(sanitizeNode(parsed, ctx, depth + 1));
          }
        } catch {}
      }
      return line;
    }).join('\n');
  }

  // 0. Replace explicit custom paths/values (excluding proxyCredential, which runs last so short
  // credentials like "pass" or "token" never corrupt field names before generic secret patterns).
  for (const item of extraSecrets) {
    if (!item?.value || item.countKey === 'proxyCredential' || item.value.length < 2) continue;
    const re = new RegExp(escapeRegExp(item.value), 'g');
    out = replaceWithCount(out, re, item.replacement || '[REDACTED]', counts, item.countKey || 'settingsField');
  }

  // 1. Replace home / realHome (longest first to avoid partial prefix replacement)
  const homeCandidates = [...new Set([home, realHome].filter(p => typeof p === 'string' && p.length > 1))]
    .map(p => p.replace(/\/+$/, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const h of homeCandidates) {
    const re = new RegExp(escapeRegExp(h), 'g');
    out = replaceWithCount(out, re, '<HOME>', counts, 'homePath');
  }

  // 2. Replace any remaining /Users/<name> and /home/<name>
  out = replaceWithCount(out, USERS_PATH_RE, '/Users/<USER>', counts, 'userPath');
  out = replaceWithCount(out, LINUX_HOME_PATH_RE, '/home/<USER>', counts, 'userPath');

  // 3. Replace worktrees/<id>
  out = replaceWithCount(out, WORKTREE_PATH_RE, '<WORKTREE>', counts, 'worktree');

  // Mask userinfo before email matching can consume the end of a proxy password.
  const safeUrls = redactUrlSecrets(out);
  if (safeUrls !== out) {
    out = replaceWithCount(safeUrls, SHARED_REDACT_MARKERS_RE, '[REDACTED]', counts, 'sharedSecret');
  }

  // 4. Bundle-specific secret patterns -> [REDACTED]
  for (const { key, re, rep } of EXTRA_SECRET_PATTERNS) {
    out = replaceWithCount(out, re, rep, counts, key);
  }

  // 5. Reuse shared redactText for JWTs, URL credentials, private keys, and remaining secret key=value pairs
  const afterShared = redactText(out);
  if (afterShared !== out) {
    let sharedHits = 0;
    out = afterShared.replace(SHARED_REDACT_MARKERS_RE, () => {
      sharedHits++;
      return '[REDACTED]';
    });
    bump(counts, 'sharedSecret', Math.max(1, sharedHits));
  }

  // 6. Replace proxy credentials last so they never corrupt password=/token=/api_key= key names above.
  for (const item of extraSecrets) {
    if (!item?.value || item.countKey !== 'proxyCredential') continue;
    const literal = escapeRegExp(item.value);
    const shortProxy = item.value.length < 3;
    const re = new RegExp(shortProxy ? `(?<![A-Za-z0-9_])${literal}(?![A-Za-z0-9_])` : literal, 'g');
    out = replaceWithCount(out, re, item.replacement || '[REDACTED]', counts, 'proxyCredential');
  }

  return out;
}

function sanitizeNode(val, ctx, depth = 0) {
  if (val === null || val === undefined) return val;
  if (depth > 16) {
    bump(ctx.counts, 'maxDepth', 1);
    return '[REDACTED:MAX_DEPTH]';
  }
  if (typeof val === 'string') return sanitizeString(val, ctx, depth);
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(item => sanitizeNode(item, ctx, depth + 1));

  const out = {};
  for (const [k, v] of Object.entries(val)) {
    const cleanKey = sanitizeString(k, ctx, depth + 1);
    if (SENSITIVE_KEY_RE.test(k) || isSensitiveEntry(k, v)) {
      bump(ctx.counts, 'sensitiveKey', 1);
      out[cleanKey] = '[REDACTED]';
    } else {
      out[cleanKey] = sanitizeNode(v, ctx, depth + 1);
    }
  }
  return out;
}

export function sanitizeForBundle(val, { home = homedir(), realHome, extraSecrets = [], counts } = {}) {
  let resolvedRealHome = realHome;
  if (resolvedRealHome === undefined && home) {
    try {
      resolvedRealHome = realpathSync(home);
    } catch {
      resolvedRealHome = home;
    }
  }
  return sanitizeNode(val, { home, realHome: resolvedRealHome, extraSecrets, counts });
}

function readRegularFileSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  if (st.size > maxBytes) {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      let readTotal = 0;
      const startPos = st.size - maxBytes;
      while (readTotal < maxBytes) {
        const n = readSync(fd, buf, readTotal, maxBytes - readTotal, startPos + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      return buf.subarray(0, readTotal).toString('utf8');
    } finally {
      closeSync(fd);
    }
  }
  return readFileSync(filePath, 'utf8');
}

function readTailLogSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  if (st.size <= maxBytes) {
    return { text: readFileSync(filePath, 'utf8'), truncated: false };
  }
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let readTotal = 0;
    const startPos = st.size - maxBytes;
    while (readTotal < maxBytes) {
      const n = readSync(fd, buf, readTotal, maxBytes - readTotal, startPos + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    return { text: buf.subarray(0, readTotal).toString('utf8'), truncated: true };
  } finally {
    closeSync(fd);
  }
}

function redactLaunchGuards(guards, counts) {
  if (!guards || typeof guards !== 'object' || Array.isArray(guards)) return guards;
  const next = { ...guards };
  for (const field of ['launcherAppPath', 'timezoneFile']) {
    if (Object.prototype.hasOwnProperty.call(next, field)) {
      const val = next[field];
      const configured = typeof val === 'string' && val.trim().length > 0;
      let exists = false;
      if (configured) {
        try { exists = existsSync(val); } catch { exists = false; }
      }
      next[field] = { configured, exists };
      if (configured) bump(counts, 'settingsField', 1);
    }
  }
  if (Object.prototype.hasOwnProperty.call(next, 'requireTunPrefix')) {
    const val = next.requireTunPrefix;
    if (typeof val === 'string' && val.trim().length > 0) {
      next.requireTunPrefix = '<TUN_PREFIX>';
      bump(counts, 'settingsField', 1);
    }
  }
  return next;
}

function redactSettingsObject(raw, counts) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const clone = structuredClone(raw);

  const scrubFolderLists = obj => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const key of ['visionFolders', 'relayFolders']) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const val = obj[key];
        if (Array.isArray(val)) {
          obj[key] = { count: val.length };
          if (val.length > 0) bump(counts, 'settingsField', val.length);
        } else if (val && typeof val === 'object') {
          const n = Object.keys(val).length;
          obj[key] = { count: n };
          if (n > 0) bump(counts, 'settingsField', n);
        } else if (typeof val === 'string' && val.trim()) {
          obj[key] = '<CUSTOM_PATH>';
          bump(counts, 'settingsField', 1);
        }
      }
    }
  };

  if (clone.launchGuards) clone.launchGuards = redactLaunchGuards(clone.launchGuards, counts);
  scrubFolderLists(clone);
  if (clone.global) {
    if (clone.global.launchGuards) clone.global.launchGuards = redactLaunchGuards(clone.global.launchGuards, counts);
    if (clone.global.serviceProxyEnv && typeof clone.global.serviceProxyEnv === 'object' && !Array.isArray(clone.global.serviceProxyEnv)) {
      const redactedProxy = {};
      for (const [k, v] of Object.entries(clone.global.serviceProxyEnv)) {
        if (typeof v === 'string' && v.trim()) {
          redactedProxy[k] = '<PROXY_URL>';
          bump(counts, 'settingsField', 1);
        } else {
          redactedProxy[k] = v;
        }
      }
      clone.global.serviceProxyEnv = redactedProxy;
    }
    scrubFolderLists(clone.global);
  }
  if (clone.platforms && typeof clone.platforms === 'object') {
    for (const [platKey, platCfg] of Object.entries(clone.platforms)) {
      if (!platCfg || typeof platCfg !== 'object') continue;
      if (platCfg.launchGuards) platCfg.launchGuards = redactLaunchGuards(platCfg.launchGuards, counts);
      scrubFolderLists(platCfg);
      if (platKey === 'agy' && typeof platCfg.bin === 'string' && platCfg.bin.trim()) {
        platCfg.bin = '<CUSTOM_PATH>';
        bump(counts, 'settingsField', 1);
      }
    }
  }
  return clone;
}

function classifyManagedFile(filePath) {
  const s = String(filePath || '');
  if (s.endsWith('.plist') && s.includes('LaunchAgents')) return 'launch-agent';
  if (s.endsWith('Info.plist') || s.includes('.app/')) return 'launcher-app';
  if (s.endsWith('SKILL.md')) return 'client-skill';
  if (s.endsWith('bridge.mjs')) return 'mac-agent-bridge';
  if (s.endsWith('service.json')) return 'service-marker';
  if (s.endsWith('.claude.json')) return 'claude-mcp-config';
  if (s.endsWith('config.toml')) return 'codex-mcp-config';
  if (s.endsWith('claude_desktop_config.json')) return 'claude-desktop-mcp-config';
  return 'managed-file';
}

function redactUniversalInstall(raw, counts) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { present: false };
  }
  const filesObj = raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files)
    ? raw.files
    : {};
  const entries = Object.entries(filesObj);
  let editedCount = 0;
  let strippedBackups = 0;
  const items = entries.map(([filePath, meta], index) => {
    const edited = Boolean(meta?.edited);
    const hasBackup = Boolean(meta?.original);
    if (edited) editedCount++;
    if (hasBackup) strippedBackups++;
    bump(counts, 'managedPathStripped', 1);
    return {
      index,
      kind: classifyManagedFile(filePath),
      edited,
      hasBackup,
      healthy: Boolean(meta?.digest)
    };
  });
  if (strippedBackups > 0) bump(counts, 'originalBackupStripped', strippedBackups);

  return {
    present: true,
    label: typeof raw.label === 'string' ? raw.label : null,
    clients: Array.isArray(raw.clients) ? raw.clients.filter(c => typeof c === 'string') : [],
    managedFiles: {
      total: items.length,
      editedCount,
      items
    }
  };
}

function parseLaunchctlWhitelist(text) {
  const src = String(text || '');
  const state = /^[ \t]*state = ([^\n]+)/m.exec(src)?.[1]?.trim() || null;
  const pidMatch = /^[ \t]*pid = (\d+)/m.exec(src)?.[1];
  const runsMatch = /^[ \t]*runs = (\d+)/m.exec(src)?.[1];
  const lastExitMatch = /^[ \t]*last exit code = ([^\n]+)/m.exec(src)?.[1]?.trim();
  const lastExitNum = lastExitMatch !== undefined && /^-?\d+$/.test(lastExitMatch)
    ? Number(lastExitMatch)
    : (lastExitMatch || null);
  return {
    state,
    pid: pidMatch ? Number(pidMatch) : null,
    runs: runsMatch ? Number(runsMatch) : null,
    lastExitCode: lastExitNum
  };
}

function collectLaunchctlInfo({ platform, execLaunchctl, label = DEFAULT_LAUNCH_LABEL }) {
  if (platform !== 'darwin' && !execLaunchctl) return null;
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const service = `gui/${uid}/${label}`;
    let raw = '';
    if (typeof execLaunchctl === 'function') {
      raw = String(execLaunchctl('print', service) || '');
    } else if (platform === 'darwin' && typeof process.getuid === 'function') {
      raw = execFileSync('/bin/launchctl', ['print', service], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000
      });
    }
    return raw ? parseLaunchctlWhitelist(raw) : { state: null, pid: null, runs: null, lastExitCode: null };
  } catch {
    return { state: null, pid: null, runs: null, lastExitCode: null };
  }
}

function formatTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function createDoctorBundle({
  outputPath,
  doctorReport = {},
  env = process.env,
  pluginRoot = getPluginRoot(),
  dataPaths,
  home = homedir(),
  label = DEFAULT_LAUNCH_LABEL,
  platform = process.platform,
  execLaunchctl,
  stderr = process.stderr,
  t = createCliTranslator({ env, home }),
  overwrite = false,
  maxLogBytes = 2 * 1024 * 1024
} = {}) {
  const paths = dataPaths || getDataPaths(undefined, { home });
  let realHome = home;
  try { realHome = realpathSync(home); } catch { /* keep home */ }

  const counts = {};
  const extraSecrets = [];
  const pushProxySecrets = sourceObj => {
    if (!sourceObj || typeof sourceObj !== 'object') return;
    for (const secret of extractEnvProxySecrets(sourceObj)) {
      const isFullUrl = /^(?:https?|socks5h?):\/\//i.test(secret);
      const item = isFullUrl
        ? { value: secret, replacement: '<PROXY_URL>', countKey: 'proxyUrl' }
        : { value: secret, replacement: '<redacted>', countKey: 'proxyCredential' };
      if (!extraSecrets.some(x => x.value === item.value && x.countKey === item.countKey)) {
        extraSecrets.push(item);
      }
    }
  };
  pushProxySecrets(env);
  const addExtraSecret = (value, replacement, countKey = 'settingsField') => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < 3) return;
    if (!extraSecrets.some(x => x.value === trimmed)) {
      extraSecrets.push({ value: trimmed, replacement, countKey });
    }
  };
  if (typeof doctorReport?.paths?.geminiLauncher === 'string') {
    addExtraSecret(doctorReport.paths.geminiLauncher, '<CUSTOM_LAUNCHER>');
  }
  const settingsTextPre = paths.settingsJson ? readRegularFileSafe(paths.settingsJson, 512 * 1024) : null;
  let parsedSettingsPre = null;
  if (settingsTextPre !== null) {
    try {
      parsedSettingsPre = JSON.parse(settingsTextPre);
      const gdGuards = parsedSettingsPre?.platforms?.['gemini-desktop']?.launchGuards;
      if (gdGuards?.launcherAppPath) addExtraSecret(gdGuards.launcherAppPath, '<CUSTOM_LAUNCHER>');
      if (gdGuards?.timezoneFile) addExtraSecret(gdGuards.timezoneFile, '<TIMEZONE_FILE>');
      const proxyEnv = parsedSettingsPre?.global?.serviceProxyEnv;
      if (proxyEnv && typeof proxyEnv === 'object') {
        for (const [k, v] of Object.entries(proxyEnv)) {
          if (/^no_proxy$/i.test(k)) continue;
          if (typeof v === 'string' && /^(?:https?|socks5h?):\/\//i.test(v.trim())) {
            addExtraSecret(v, '<PROXY_URL>', 'proxyUrl');
          }
        }
        pushProxySecrets(proxyEnv);
      }
    } catch {}
  }
  extraSecrets.sort((a, b) => b.value.length - a.value.length);
  const sanitize = val => sanitizeForBundle(val, { home, realHome, extraSecrets, counts });

  const finalPath = resolve(outputPath || `/tmp/tensa-doctor-${formatTimestamp()}.tar.gz`);
  if (!overwrite && lstatSync(finalPath, { throwIfNoEntry: false })) {
    throw Object.assign(
      new Error(t`目标诊断包路径已存在，已拒绝覆写: ${finalPath}`),
      { code: 'bundle-exists', path: finalPath }
    );
  }
  mkdirSync(dirname(finalPath), { recursive: true });

  const archiveTmpDir = mkdtempSync(join(dirname(finalPath), '.tensa-doctor-tmp-'));
  chmodSync(archiveTmpDir, 0o700);
  const tmpArchive = join(archiveTmpDir, 'bundle.tar.gz');
  const entries = [];
  const files = [];
  const addEntry = (name, text) => {
    entries.push({ name, data: Buffer.from(text, 'utf8'), mode: 0o600 });
    files.push(name);
  };

  try {
    // 1. doctor.json
    const rawDoctor = doctorReport && typeof doctorReport === 'object' && !Array.isArray(doctorReport)
      ? structuredClone(doctorReport)
      : {};
    if (rawDoctor.paths && typeof rawDoctor.paths === 'object' && typeof rawDoctor.paths.geminiLauncher === 'string' && rawDoctor.paths.geminiLauncher.trim()) {
      rawDoctor.paths.geminiLauncher = '<CUSTOM_LAUNCHER>';
      bump(counts, 'settingsField', 1);
    }
    const cleanDoctor = sanitize(rawDoctor);
    addEntry('doctor.json', JSON.stringify(cleanDoctor, null, 2) + '\n');

    // 2. build-manifest.json (if present)
    const buildManifestPath = join(pluginRoot, 'dist', 'build-manifest.json');
    const buildManifestText = readRegularFileSafe(buildManifestPath, 65536);
    if (buildManifestText !== null) {
      let parsed = null;
      try { parsed = JSON.parse(buildManifestText); } catch { parsed = { raw: buildManifestText }; }
      addEntry('build-manifest.json', JSON.stringify(sanitize(parsed), null, 2) + '\n');
    }

    // 3. settings.redacted.json
    const settingsText = settingsTextPre;
    let settingsOut = { present: false };
    if (settingsText !== null) {
      try {
        const parsed = parsedSettingsPre ?? JSON.parse(settingsText);
        settingsOut = sanitize(redactSettingsObject(parsed, counts));
      } catch {
        settingsOut = { present: true, parseError: true };
      }
    }
    addEntry('settings.redacted.json', JSON.stringify(settingsOut, null, 2) + '\n');

    // 4. universal-install.redacted.json
    const universalPath = paths.stateDir ? join(paths.stateDir, 'universal-install.json') : '';
    const universalText = universalPath ? readRegularFileSafe(universalPath, 512 * 1024) : null;
    let universalOut = { present: false };
    if (universalText !== null) {
      try {
        universalOut = sanitize(redactUniversalInstall(JSON.parse(universalText), counts));
      } catch {
        universalOut = { present: true, parseError: true };
      }
    }
    addEntry('universal-install.redacted.json', JSON.stringify(universalOut, null, 2) + '\n');

    // 5. daemon.tail.log (drop partial first line on tail truncation, sanitize full buffer BEFORE slicing last 200 lines so multi-line PEM blocks cannot leak across boundary)
    const daemonLogPath = paths.runtimeDir ? join(paths.runtimeDir, 'daemon.log') : '';
    const daemonLogRead = daemonLogPath ? readTailLogSafe(daemonLogPath, maxLogBytes) : null;
    let tailLog = '';
    if (daemonLogRead !== null) {
      let normalized = daemonLogRead.text.replace(/\r\n/g, '\n');
      if (daemonLogRead.truncated) {
        const firstNl = normalized.indexOf('\n');
        normalized = firstNl >= 0 ? normalized.slice(firstNl + 1) : '';
        bump(counts, 'truncatedFirstLineDropped', 1);
      }
      const rawLines = normalized.split('\n');
      if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
      // Structurally redact valid NDJSON lines first (handles escaped quotes, arrays, nested sensitive keys cleanly)
      const structurallyRedacted = rawLines.map(line => {
        const trimmed = line.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') {
              return JSON.stringify(sanitize(parsed));
            }
          } catch {}
        }
        return line;
      }).join('\n');
      // Full-buffer sanitize catches multi-line PEM blocks spanning the 200-line boundary
      const sanitizedFull = sanitize(structurallyRedacted);
      const allLines = sanitizedFull.split('\n');
      if (allLines.length && allLines[allLines.length - 1] === '') allLines.pop();
      const last200 = allLines.slice(-200).join('\n');
      tailLog = last200 + (last200 ? '\n' : '');
    }
    addEntry('daemon.tail.log', tailLog);

    // 6. system.json
    const systemInfo = sanitize({
      platform,
      arch: process.arch,
      nodeVersion: process.version,
      osRelease: osRelease(),
      launchctl: collectLaunchctlInfo({ platform, execLaunchctl, label })
    });
    addEntry('system.json', JSON.stringify(systemInfo, null, 2) + '\n');

    // Preview summary to stderr before creating tarball
    const totalRedactions = Object.values(counts).reduce((acc, n) => acc + n, 0);
    const redactionSummary = Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ') : 'none';
    const previewLines = [
      t`[tensa doctor --bundle] 准备打包诊断包: ${finalPath}`,
      t`  包含文件 (${files.length}): ${files.join(', ')}`,
      t`  脱敏命中 (${totalRedactions}): ${redactionSummary}`,
      t('  隐私承诺: 绝不包含数据库 (state.db)、提示词、代码、blobs/worktrees/runs 或密钥盐值 (codex-account-salt)。')
    ];
    if (stderr && typeof stderr.write === 'function') {
      stderr.write(previewLines.join('\n') + '\n');
    }

    // Build canonical zero-PII ustar .tar.gz in memory (uid=0, gid=0, empty uname/gname)
    // and write to an exclusively opened 0600 temp file, then atomically place without clobbering.
    const tarGzBytes = createUstarTarGz(entries, { level: 9 });
    const fd = openSync(tmpArchive, 'wx', 0o600);
    try {
      let written = 0;
      while (written < tarGzBytes.length) {
        written += writeSync(fd, tarGzBytes, written, tarGzBytes.length - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmpArchive, 0o600);
    if (overwrite) {
      renameSync(tmpArchive, finalPath);
    } else {
      try {
        linkSync(tmpArchive, finalPath);
        unlinkSync(tmpArchive);
      } catch (err) {
        if (err?.code === 'EEXIST') {
          throw Object.assign(
            new Error(t`目标诊断包路径已存在，已拒绝覆写: ${finalPath}`),
            { code: 'bundle-exists', path: finalPath }
          );
        }
        throw err;
      }
    }

    const sizeBytes = statSync(finalPath).size;
    return {
      path: finalPath,
      sizeBytes,
      mode: '0600',
      files,
      redactionCounts: { ...counts }
    };
  } finally {
    rmSync(archiveTmpDir, { recursive: true, force: true });
  }
}
