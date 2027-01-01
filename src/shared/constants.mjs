import { readRuntimeRecord } from './managed-runtime.mjs';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function nodeVersionCandidates(names) {
  return names.filter(name => {
    const m = /^v(\d+)\.(\d+)\.\d+$/.exec(name);
    if (!m) return false;
    const major = Number(m[1]), minor = Number(m[2]);
    return major > 24 || (major === 24 && minor >= 2);
  }).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

function resolveNodeBin() {
  const recorded = readRuntimeRecord()?.node;
  if (recorded && existsSync(recorded)) return recorded;
  const [major = 0, minor = 0] = (process.versions?.node || '0.0').split('.').map(Number);
  if ((major > 24 || (major === 24 && minor >= 2)) && process.execPath && existsSync(process.execPath)) {
    return process.execPath;
  }
  const nvmVersions = join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmVersions)) {
    try {
      const dirs = nodeVersionCandidates(readdirSync(nvmVersions));
      for (const d of dirs) {
        const p = join(nvmVersions, d, 'bin', 'node');
        if (existsSync(p)) return p;
      }
    } catch {}
  }
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (existsSync(p)) return p;
  }
  return process.execPath || '/usr/local/bin/node';
}

export const PLUGIN_ID = 'tensa';
export const LEGACY_PLUGIN_ID = 'agy-subagents';
export const PRODUCT_NAME = 'Tensa';
export const DEFAULT_LAUNCH_LABEL = 'io.tensa.daemon';
export const LEGACY_LAUNCH_LABEL = 'local.agy-subagents';
export const DEFAULT_RELEASE_REPO = 'luo-xiaohui/tensa';
export { PLUGIN_VERSION, RELEASE_EPOCH } from './release.mjs';
export const NODE24_BIN = resolveNodeBin();

export const PERMISSION_LEVELS = Object.freeze([
  'read-only',
  'workspace-write',
  'workspace-exec',
  'full-access'
]);

export const PERMISSION_RANK = Object.freeze({
  'read-only': 0,
  'workspace-write': 1,
  'workspace-exec': 2,
  'full-access': 3
});

export const ACTIVE_BACKENDS = Object.freeze([
  'claude',
  'codex',
  'gemini-desktop',
  'agy'
]);
export const BACKENDS = Object.freeze([...ACTIVE_BACKENDS, 'direct-api']);
export const FORK_BACKENDS = Object.freeze(['claude', 'codex', 'agy']);

export const QUOTA_FOLLOW_UP_MESSAGE = '后端限额冷却中，排队追问已暂停，切号后可手动重试';

// Codex account-switch detection and live quota sync (v7.24.0).
export const CODEX_ACCOUNT_SYNC = Object.freeze({
  AUTH_MAX_BYTES: 64 * 1024,
  CHECK_THROTTLE_MS: 1000,
  WATCH_DEBOUNCE_MS: 400,
  AUTO_PROBE_INTERVAL_MS: 60_000,
  MANUAL_PROBE_INTERVAL_MS: 10_000,
  PROBE_BACKOFF_BASE_MS: 60_000,
  PROBE_BACKOFF_MAX_MS: 10 * 60_000,
  // Five seconds on an idle Mac, more right after the start.
  PROBE_TIMEOUT_MS: 20_000,
  // The first-sighting probe is scheduled, not immediate, so short-lived daemons never spawn it.
  STARTUP_PROBE_DELAY_MS: 30_000,
  SHELF_MAX: 4,
  SHELF_RATE_LIMIT_TTL_MS: 7 * 24 * 60 * 60_000,
  RATE_LIMIT_DEDUPE_MS: 60_000
});

export const QUOTA_REFRESH_INTERVAL_MS = 10 * 60_000;
export const GEMINI_QUOTA_TIMEOUT_MS = 4500;

// Claude Code and Antigravity CLI only tell when asked, and asking starts a process for some seconds.
export const CLI_QUOTA_SYNC = Object.freeze({ AUTO_PROBE_INTERVAL_MS: 5 * 60_000, PROBE_TIMEOUT_MS: 20_000 });

export const QUOTA_SYNC_STATES = Object.freeze([
  'idle', 'probing', 'synced', 'deferred-busy', 'pending-first-run', 'unsupported', 'not-applicable', 'error'
]);

export { TERMINAL_RUN_STATUSES } from './status-phase.mjs';

export const MIN_HARD_TIMEOUT_MS = 60_000;
export const MAX_HARD_TIMEOUT_MS = 4 * 60 * 60_000;
export const MIN_IDLE_TIMEOUT_MS = 30_000;
export const MAX_IDLE_TIMEOUT_MS = 2 * 60 * 60_000;

export const LIMITS = Object.freeze({
  MIN_HARD_TIMEOUT_MS,
  MAX_HARD_TIMEOUT_MS,
  MIN_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  MAX_WAIT_RUN_IDS: 16,
  MAX_READ_CHARS: 32_768,
  MAX_WAIT_CHARS: 32_768,
  MAX_LIST_LIMIT: 100,
  INLINE_OUTPUT_BYTES: 64 * 1024,
  MAX_TOOL_EVENT_PAYLOAD_BYTES: 32 * 1024,
  MAX_EVENT_PAYLOAD_BYTES: 256 * 1024,
  MAX_CLI_FRAME_BYTES: 16 * 1024 * 1024,
  MAX_MCP_FRAME_BYTES: 4 * 1024 * 1024,
  MAX_UDS_WRITE_BUFFER_BYTES: 16 * 1024 * 1024,
  DEFAULT_HOST_WAIT_CAP_MS: 290_000,
  BASH_TIMEOUT_MS: 600_000,
  CLAUDE_HARD_TIMEOUT_MS: 60 * 60_000,
  CLAUDE_WATCHDOG_MS: 660_000,
  CLAUDE_HANDSHAKE_TIMEOUT_MS: 45_000,
  CLAUDE_HANDSHAKE_MAX_TIMEOUT_MS: 90_000,
  CODEX_HARD_TIMEOUT_MS: 60 * 60_000,
  CODEX_WATCHDOG_MS: 660_000,
  AGY_HARD_TIMEOUT_MS: 10 * 60_000,
  AGY_WATCHDOG_MS: 5 * 60_000,
  AGY_EXIT_GRACE_MS: 15_000,
  GEMINI_HARD_TIMEOUT_MS: 60 * 60_000,
  GEMINI_WATCHDOG_MS: 20 * 60_000,
  DEFAULT_CONCURRENCY: 6,
  GEMINI_DEFAULT_CONCURRENCY: 2,
  AGY_DEFAULT_CONCURRENCY: 3,
  EVENT_RETENTION_DAYS: 30,
  BACKUP_RETENTION_DAYS: 7
});

export const MIGRATION_BACKUP_RE = /^state-\d{8}[A-Za-z0-9._-]*-pre-[A-Za-z0-9._-]+\.(?:db|zod)$/;
export const DAILY_BACKUP_RE = /^state-(\d{8})(?:\d{6}|-[A-Za-z0-9._-]+)?\.db$/;

export function isMigrationBackupName(name) {
  return typeof name === 'string' && MIGRATION_BACKUP_RE.test(name);
}

export function parseDailyBackupDay(name) {
  if (typeof name !== 'string' || isMigrationBackupName(name)) return '';
  const m = DAILY_BACKUP_RE.exec(name);
  return m ? m[1] : '';
}

export function getTensaHomeDir(home = homedir()) {
  return join(home, '.local', 'share', PLUGIN_ID);
}

export function getLegacyPluginDataDir(home = homedir()) {
  return join(home, '.gemini', 'antigravity', 'plugin_data', LEGACY_PLUGIN_ID);
}

export function getDefaultPluginDataDir(home = homedir(), platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', PRODUCT_NAME);
  }
  const xdg = typeof env?.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()
    ? resolve(env.XDG_DATA_HOME.trim())
    : join(home, '.local', 'share');
  return join(xdg, PLUGIN_ID);
}

export function getPluginRoot() {
  const override = process.env.TENSA_PLUGIN_ROOT || process.env.AGY_SUBAGENTS_PLUGIN_ROOT;
  if (override) {
    return resolve(override);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from src/shared, src/cli, sidecars/core, dist, bin, or scripts
  if (here.endsWith(join('sidecars', 'core')) || here.endsWith(join('src', 'shared')) || here.endsWith(join('src', 'cli'))) {
    return resolve(here, '..', '..');
  }
  if (here.endsWith('dist') || here.endsWith('bin') || here.endsWith('scripts')) {
    return resolve(here, '..');
  }
  return resolve(homedir(), '.gemini', 'config', 'plugins', PLUGIN_ID);
}

export function getPluginDataDir() {
  const override = process.env.TENSA_DATA_DIR || process.env.AGY_SUBAGENTS_DATA_DIR;
  if (override) {
    return resolve(override);
  }
  return getDefaultPluginDataDir();
}

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected a private directory: ' + dir);
  chmodSync(dir, 0o700);
}

export function getDataPaths(dataDir = getPluginDataDir(), { home = homedir() } = {}) {
  const root = resolve(dataDir);
  const runtimeDir = join(root, 'runtime');
  const stateDir = join(root, 'state');
  const worktreesDir = join(root, 'worktrees');
  const legacyDataDir = getLegacyPluginDataDir(home);
  return {
    root,
    runtimeDir,
    stateDir,
    worktreesDir,
    runsRuntimeDir: join(runtimeDir, 'runs'),
    daemonSock: join(runtimeDir, 'daemon.sock'),
    daemonJson: join(runtimeDir, 'daemon.json'),
    ownerLockDb: join(runtimeDir, 'owner.lock.db'),
    stateDb: join(stateDir, 'state.db'),
    quotaStateJson: join(stateDir, 'quota-state.json'),
    codexAccountSalt: join(stateDir, 'codex-account-salt'),
    settingsJson: join(stateDir, 'settings.json'),
    modelWindowsJson: join(stateDir, 'model-windows.json'),
    updateCacheJson: join(stateDir, 'update-check.json'),
    cliUpdateCacheJson: join(stateDir, 'cli-update-check.json'),
    migrationSentinel: join(stateDir, 'migration.done'),
    blobsDir: join(stateDir, 'blobs'),
    backupsDir: join(stateDir, 'backups'),
    geminiDir: join(root, 'gemini'),
    legacyDataDir,
    legacyBridgeDir: join(legacyDataDir, 'runtime', 'mac-agent-bridge')
  };
}

export const NON_MAC_SUPPORTED_SCOPE = Object.freeze(['js-build', 'portable-tests', 'doctor', 'status', 'update-check']);
