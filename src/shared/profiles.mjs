import { GEMINI_APP_PATH } from './gemini-app.mjs';
import {foldersOverlap} from './relay-folders.mjs';
import {canRegisterRelay, pathProblem} from './relay-path.mjs';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ACTIVE_BACKENDS, BACKENDS, LIMITS, PERMISSION_LEVELS, PERMISSION_RANK, getDataPaths } from './constants.mjs';
import { CLAUDE_WINDOW_SUFFIX, readClaudeConfiguredCompactWindow } from './context-window.mjs';
import { MODEL_CATALOG, formatModelLabel, normalizeModelId } from './model-catalog.mjs';
import { DEFAULT_HOST_CONNECTOR_ID, validateConnectorId } from './host-contract.mjs';

export { MODEL_CATALOG, formatModelLabel, normalizeModelId };

/**
 * Settings keys kept only for on-disk backward compatibility. They are still loaded, merged and
 * validated (existing `settings.json` files carry `"autoApprovePopups": true`), but nothing reads them:
 * - `autoApprovePopups` is an unwired no-op: Gemini.app manages MCP tool approvals natively, so the
 *   daemon never clicks Allow on the user's behalf. The run surfaces `waiting_approval` instead.
 * - `managedWriteGuard` was never wired to any enforcement path.
 * Omitted or `null` values normalize to the default `false`; non-boolean values are still rejected.
 */
export const DEPRECATED_SETTING_KEYS = Object.freeze([
  'platforms.gemini-desktop.autoApprovePopups',
  'platforms.gemini-desktop.managedWriteGuard'
]);

/**
 * Preserve compatibility with existing settings files and rollback builds.
 * Native UI v7 is shared by all workbenches. Older settings remain readable.
 * - `global.showResumeCommand` / `global.theme` were part of the retired web UI.
 * - `platforms.direct-api`: reserved placeholder backend (src/backends/base.mjs). Its probe reports
 *   `available: false` even when `enabled` and `baseUrl` make it configured. The transport is unimplemented.
 * Preserve these values when saving settings.
 */
export const LEGACY_OFFLINE_UI_SETTING_KEYS = Object.freeze([
  'global.showResumeCommand',
  'global.theme',
  'platforms.direct-api'
]);

function normalizeDeprecatedSettings(settings) {
  const cfg = settings.platforms?.codex;
  if (typeof cfg?.historySectionName === 'string') cfg.historySectionName = cfg.historySectionName.trim();
  for (const dotted of DEPRECATED_SETTING_KEYS) {
    const [section, backend, key] = dotted.split('.');
    const target = settings?.[section]?.[backend];
    if (target && typeof target === 'object' && (target[key] === undefined || target[key] === null)) {
      target[key] = false;
    }
  }
  const gemini = settings?.platforms?.['gemini-desktop'];
  if (gemini && typeof gemini === 'object' && (gemini.desktopDriver === 'auto' || gemini.desktopDriver === 'cua')) {
    gemini.desktopDriver = 'native';
  }
  return settings;
}

const RUN_DEFAULTS = { hardTimeoutMs: 0, idleTimeoutMs: 0, inheritProxy: true, isolateEnv: true };
const TIMEOUT_DEFAULTS = {
  claude: { hardTimeoutMs: LIMITS.CLAUDE_HARD_TIMEOUT_MS, idleTimeoutMs: LIMITS.CLAUDE_WATCHDOG_MS },
  codex: { hardTimeoutMs: LIMITS.CODEX_HARD_TIMEOUT_MS, idleTimeoutMs: LIMITS.CODEX_WATCHDOG_MS },
  agy: { hardTimeoutMs: LIMITS.AGY_HARD_TIMEOUT_MS, idleTimeoutMs: LIMITS.AGY_WATCHDOG_MS },
  'gemini-desktop': { hardTimeoutMs: LIMITS.GEMINI_HARD_TIMEOUT_MS, idleTimeoutMs: LIMITS.GEMINI_WATCHDOG_MS }
};
const TIMEOUT_BOUNDS = {
  hardTimeoutMs: [LIMITS.MIN_HARD_TIMEOUT_MS, LIMITS.MAX_HARD_TIMEOUT_MS],
  idleTimeoutMs: [LIMITS.MIN_IDLE_TIMEOUT_MS, LIMITS.MAX_IDLE_TIMEOUT_MS]
};

function validTimeout(value, [min, max]) {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function resolveBackendTimeouts(settings, backend) {
  if (!ACTIVE_BACKENDS.includes(backend)) {
    throw Object.assign(new Error(`Unknown active backend: ${backend}`), { code: 'unknown-backend' });
  }
  const config = settings?.platforms?.[backend];
  const timeouts = { ...TIMEOUT_DEFAULTS[backend] };
  for (const [key, bounds] of Object.entries(TIMEOUT_BOUNDS)) {
    if (validTimeout(config?.[key], bounds)) timeouts[key] = config[key];
  }
  return timeouts;
}

export function resolveBackendEnvPolicy(settings, backend) {
  const config = settings?.platforms?.[backend];
  return { backend, inheritProxy: config?.inheritProxy !== false, isolateEnv: config?.isolateEnv !== false };
}

export function resolveGeminiLaunchGuards(settings, { home = homedir() } = {}) {
  const guards = settings?.platforms?.['gemini-desktop']?.launchGuards;
  const expandHome = value => {
    const s = typeof value === 'string' ? value.trim() : '';
    if (!s) return '';
    return s.startsWith('~/') ? join(home, s.slice(2)) : s;
  };
  const rawLauncher = typeof guards?.launcherAppPath === 'string' ? guards.launcherAppPath.trim() : '';
  const launcherAppPath = expandHome(rawLauncher) || GEMINI_APP_PATH;
  const requireTunPrefix = typeof guards?.requireTunPrefix === 'string' ? guards.requireTunPrefix.trim() : '';
  const timezoneFile = expandHome(guards?.timezoneFile);
  return {
    launcherAppPath,
    customLauncher: Boolean(rawLauncher),
    requireTunPrefix,
    timezoneFile
  };
}

// One absolute deadline and one idle check. Traffic updates only the timestamp,
// so a burst of frames never reallocates timers or extends the hard deadline.
export function startBackendWatchdog({ hardTimeoutMs, idleTimeoutMs }, onTimeout) {
  let lastActivityAt = Date.now();
  const hardTimeout = setTimeout(() => expire('hard'), hardTimeoutMs).unref();
  let idleTimer = setTimeout(checkIdle, idleTimeoutMs).unref();
  function checkIdle() {
    const remaining = idleTimeoutMs - (Date.now() - lastActivityAt);
    if (remaining > 0) idleTimer = setTimeout(checkIdle, remaining).unref();
    else expire('idle');
  }
  function dispose() {
    clearTimeout(hardTimeout);
    clearTimeout(idleTimer);
  }
  function expire(kind) {
    dispose();
    onTimeout(kind);
  }
  return { activity: () => { lastActivityAt = Date.now(); }, dispose };
}

export function createDefaultSettings() {
  return {
    version: 1,
    defaultBackendChosen: false,
    global: {
      defaultBackend: 'codex',
      defaultPermission: 'workspace-exec',
      permissionCeiling: 'workspace-exec',
      allowCallerModelOverride: true,
      maxConcurrent: 6,
      showHostNativeSubagents: true,
      desktopNotifications: 'blockers',
      uiLanguage: 'auto',
      quotaDisplayMode: 'remaining',
      showResumeCommand: false,
      theme: 'system',
      updates: {
        autoCheckDaily: true,
        dismissedVersion: ''
      }
    },
    platforms: {
      claude: {
        ...RUN_DEFAULTS,
        enabled: true,
        defaultModel: 'claude-opus-5-6',
        defaultEffort: 'high',
        defaultPermission: 'workspace-exec',
        permissionCeiling: 'workspace-exec',
        quotaTier: '',
        mcpProfile: 'minimal',
        strictSeatbelt: true,
        autoCompactWindow: readClaudeConfiguredCompactWindow(),
        cacheTtl: 'native-1h',
        excludeDynamicSystemPrompt: true
      },
      codex: {
        ...RUN_DEFAULTS,
        enabled: true,
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'high',
        defaultPermission: 'workspace-exec',
        permissionCeiling: 'workspace-exec',
        quotaTier: '',
        historyMode: 'section',
        historySectionName: 'Tensa',
        disablePlugins: true,
        disableMultiAgentV2: true,
        allowedMcpServers: [],
        serviceTier: '',
        experimentalAppServer: true
      },
      'gemini-desktop': {
        ...RUN_DEFAULTS,
        enabled: true,
        defaultModel: 'neon',
        defaultEffort: '',
        defaultPermission: 'workspace-exec',
        permissionCeiling: 'workspace-exec',
        quotaTier: '',
        maxConcurrent: 2,
        autoLaunch: true,
        desktopDriver: 'native',
        hostMode: 'auto',
        hostPort: 0,
        hostConnectorId: DEFAULT_HOST_CONNECTOR_ID,
        hostStrictSession: false,
        useLegacyBridgeDir: false,
        autoImages: true,
        structuredDelivery: true,
        processPatrol: false,
        processPatrolSec: 30,
        visionFolders: [],
        relayFolders: [],
        visionAutoConnect: true,
        folderAccess: 'off',
        folderAccessReadOnly: false,
        launchGuards: {
          launcherAppPath: '',
          requireTunPrefix: '',
          timezoneFile: ''
        },
        // Deprecated no-ops kept for settings.json compatibility; see DEPRECATED_SETTING_KEYS.
        autoApprovePopups: false,
        managedWriteGuard: false
      },
      agy: {
        ...RUN_DEFAULTS,
        enabled: true,
        defaultModel: 'default',
        defaultEffort: '',
        defaultPermission: 'workspace-exec',
        permissionCeiling: 'workspace-exec',
        quotaTier: '',
        maxConcurrent: LIMITS.AGY_DEFAULT_CONCURRENCY,
        transport: 'stream-json',
        bin: ''
      },
      'direct-api': {
        enabled: false,
        defaultModel: 'custom',
        defaultEffort: '',
        defaultPermission: 'read-only',
        permissionCeiling: 'read-only',
        baseUrl: '',
        apiKeyEnv: ''
      }
    },
    worktree: {
      copyDependencies: []
    }
  };
}

export function minPermission(...levels) {
  const valid = levels.filter(l => typeof l === 'string' && Object.hasOwn(PERMISSION_RANK, l));
  if (!valid.length) return 'read-only';
  return valid.reduce((a, b) => (PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b));
}

const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);
const ALLOWED_CLAUDE_MCP_PROFILES = new Set(['minimal', 'custom', 'standard', 'full']);
const ALLOWED_CACHE_TTLS = new Set(['native-1h', '5m', 'default']);
const ALLOWED_QUOTA_TIERS = new Set(['', 'abundant', 'medium', 'scarce']);
export const SAFE_IDENT_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const SAFE_TOKEN_RE = /^[a-zA-Z0-9_-]{1,32}$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function assertOnlyKnownKeys(obj, template, pathPrefix, errors) {
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !Object.hasOwn(template, key)) {
      errors.push(`Unknown settings key: ${pathPrefix}.${key}`);
    }
  }
}

function pickKnownKeys(src, template) {
  const out = { ...template };
  if (!isPlainObject(src)) return out;
  for (const key of Object.keys(template)) {
    if (Object.hasOwn(src, key)) {
      out[key] = src[key];
    }
  }
  return out;
}

export function validateSettings(candidate) {
  const errors = [];
  if (!isPlainObject(candidate)) {
    return { ok: false, errors: ['Settings root must be an object.'] };
  }
  const defaults = createDefaultSettings();
  assertOnlyKnownKeys(candidate, defaults, 'settings', errors);

  if (candidate.defaultBackendChosen !== undefined && typeof candidate.defaultBackendChosen !== 'boolean') {
    errors.push('defaultBackendChosen must be a boolean.');
  }
  const g = candidate.global;
  if (!isPlainObject(g)) {
    errors.push('Missing global settings object.');
  } else {
    assertOnlyKnownKeys(g, defaults.global, 'global', errors);
    if (!BACKENDS.includes(g.defaultBackend)) {
      errors.push(`Invalid global.defaultBackend: ${g.defaultBackend}`);
    }
    if (!PERMISSION_LEVELS.includes(g.defaultPermission)) {
      errors.push(`Invalid global.defaultPermission: ${g.defaultPermission}`);
    }
    if (!PERMISSION_LEVELS.includes(g.permissionCeiling)) {
      errors.push(`Invalid global.permissionCeiling: ${g.permissionCeiling}`);
    }
    if (PERMISSION_RANK[g.defaultPermission] > PERMISSION_RANK[g.permissionCeiling]) {
      errors.push('global.defaultPermission cannot exceed global.permissionCeiling.');
    }
    if (typeof g.allowCallerModelOverride !== 'boolean') {
      errors.push('global.allowCallerModelOverride must be a boolean.');
    }
    if (!Number.isInteger(g.maxConcurrent) || g.maxConcurrent < 1 || g.maxConcurrent > 32) {
      errors.push('global.maxConcurrent must be an integer between 1 and 32.');
    }
    if (!['blockers', 'attention', 'all', 'off'].includes(g.desktopNotifications)) {
      errors.push('global.desktopNotifications must be blockers, attention, all or off.');
    }
    if (!['auto', 'zh-CN', 'en'].includes(g.uiLanguage)) {
      errors.push('global.uiLanguage must be auto, zh-CN or en.');
    }
    if (!['remaining', 'used'].includes(g.quotaDisplayMode)) {
      errors.push('global.quotaDisplayMode must be remaining or used.');
    }
    if (typeof g.showHostNativeSubagents !== 'boolean') {
      errors.push('global.showHostNativeSubagents must be a boolean.');
    }
    if (typeof g.showResumeCommand !== 'boolean') {
      errors.push('global.showResumeCommand must be a boolean.');
    }
    if (!ALLOWED_THEMES.has(g.theme)) {
      errors.push(`Invalid global.theme: ${g.theme}`);
    }
    if (g.updates !== undefined) {
      if (!isPlainObject(g.updates)) {
        errors.push('global.updates must be a plain object.');
      } else {
        assertOnlyKnownKeys(g.updates, defaults.global.updates, 'global.updates', errors);
        if (g.updates.autoCheckDaily !== undefined && typeof g.updates.autoCheckDaily !== 'boolean') {
          errors.push('global.updates.autoCheckDaily must be a boolean.');
        }
        if (g.updates.dismissedVersion !== undefined && (
          typeof g.updates.dismissedVersion !== 'string' ||
          g.updates.dismissedVersion.length > 64 ||
          (g.updates.dismissedVersion !== '' && !SAFE_IDENT_RE.test(g.updates.dismissedVersion))
        )) {
          errors.push('Invalid global.updates.dismissedVersion.');
        }
      }
    }
  }

  const platforms = candidate.platforms;
  if (!isPlainObject(platforms)) {
    errors.push('Missing platforms settings object.');
  } else {
    assertOnlyKnownKeys(platforms, defaults.platforms, 'platforms', errors);
    for (const backend of BACKENDS) {
      const p = platforms[backend];
      if (!isPlainObject(p)) {
        errors.push(`Missing platforms.${backend}`);
        continue;
      }
      assertOnlyKnownKeys(p, defaults.platforms[backend], `platforms.${backend}`, errors);
      if (ACTIVE_BACKENDS.includes(backend)) {
        for (const [key, bounds] of Object.entries(TIMEOUT_BOUNDS)) {
          const value = p[key];
          if (value != null && value !== 0 && !validTimeout(value, bounds)) {
            errors.push(`platforms.${backend}.${key} must be null, 0 or an integer in [${bounds.join(', ')}].`);
          }
        }
        for (const key of ['inheritProxy', 'isolateEnv']) {
          if (p[key] !== undefined && typeof p[key] !== 'boolean') {
            errors.push(`platforms.${backend}.${key} must be a boolean.`);
          }
        }
      }
      if (typeof p.enabled !== 'boolean') {
        errors.push(`platforms.${backend}.enabled must be a boolean.`);
      }
      if (typeof p.defaultModel !== 'string' || !SAFE_IDENT_RE.test(
        backend === 'claude' ? p.defaultModel.replace(CLAUDE_WINDOW_SUFFIX, '') : p.defaultModel
      )) {
        errors.push(`Invalid platforms.${backend}.defaultModel.`);
      }
      if (typeof p.defaultEffort !== 'string' || (p.defaultEffort !== '' && !SAFE_TOKEN_RE.test(p.defaultEffort))) {
        errors.push(`Invalid platforms.${backend}.defaultEffort.`);
      }
      if (!PERMISSION_LEVELS.includes(p.defaultPermission)) {
        errors.push(`Invalid platforms.${backend}.defaultPermission: ${p.defaultPermission}`);
      }
      if (!PERMISSION_LEVELS.includes(p.permissionCeiling)) {
        errors.push(`Invalid platforms.${backend}.permissionCeiling: ${p.permissionCeiling}`);
      }
      if (backend === 'codex' && p.defaultPermission === 'workspace-write') {
        errors.push('Codex does not support workspace-write without command execution; use read-only or workspace-exec.');
      }
      if (PERMISSION_RANK[p.defaultPermission] > PERMISSION_RANK[p.permissionCeiling]) {
        errors.push(`platforms.${backend}.defaultPermission cannot exceed its permissionCeiling.`);
      }
      if (Object.hasOwn(defaults.platforms[backend], 'quotaTier') && p.quotaTier !== undefined) {
        if (typeof p.quotaTier !== 'string' || !ALLOWED_QUOTA_TIERS.has(p.quotaTier)) {
          errors.push(`Invalid platforms.${backend}.quotaTier: ${p.quotaTier}`);
        }
      }
      if (backend === 'claude') {
        if (!ALLOWED_CLAUDE_MCP_PROFILES.has(p.mcpProfile)) {
          errors.push(`Invalid platforms.claude.mcpProfile: ${p.mcpProfile}`);
        }
        if (typeof p.strictSeatbelt !== 'boolean' || typeof p.excludeDynamicSystemPrompt !== 'boolean') {
          errors.push('platforms.claude boolean flags must be booleans.');
        }
        if (!Number.isInteger(p.autoCompactWindow) || p.autoCompactWindow < 50000 || p.autoCompactWindow > 2000000) {
          errors.push('platforms.claude.autoCompactWindow must be an integer between 50000 and 2000000.');
        }
        if (!ALLOWED_CACHE_TTLS.has(p.cacheTtl)) {
          errors.push(`Invalid platforms.claude.cacheTtl: ${p.cacheTtl}`);
        }
      } else if (backend === 'codex') {
        if (!['section', 'archive', 'ephemeral', 'normal'].includes(p.historyMode)) errors.push('Invalid platforms.codex.historyMode.');
        if (typeof p.historySectionName !== 'string' || !p.historySectionName.trim() ||
            Array.from(p.historySectionName.trim()).length > 64 || /[\x00-\x1f\x7f]/.test(p.historySectionName)) {
          errors.push('Invalid platforms.codex.historySectionName.');
        }
        if (typeof p.disablePlugins !== 'boolean' || typeof p.disableMultiAgentV2 !== 'boolean' || typeof p.experimentalAppServer !== 'boolean') {
          errors.push('platforms.codex boolean flags must be booleans.');
        }
        if (!Array.isArray(p.allowedMcpServers) || !p.allowedMcpServers.every(s => typeof s === 'string' && SAFE_IDENT_RE.test(s))) {
          errors.push('platforms.codex.allowedMcpServers must be an array of safe MCP server names.');
        }
        if (typeof p.serviceTier !== 'string' || (p.serviceTier !== '' && !SAFE_TOKEN_RE.test(p.serviceTier))) {
          errors.push('Invalid platforms.codex.serviceTier.');
        }
      } else if (backend === 'gemini-desktop') {
        if (!Number.isInteger(p.maxConcurrent) || p.maxConcurrent < 1 || p.maxConcurrent > 8) {
          errors.push('platforms.gemini-desktop.maxConcurrent must be an integer between 1 and 8.');
        }
        if (p.desktopDriver !== undefined) {
          const canonicalDriver = (p.desktopDriver === 'auto' || p.desktopDriver === 'cua') ? 'native' : p.desktopDriver;
          if (canonicalDriver !== 'native') {
            errors.push('Gemini Desktop driver must be native.');
          }
        }
        if (p.hostMode !== undefined && !['auto', 'builtin', 'external'].includes(p.hostMode)) {
          errors.push('platforms.gemini-desktop.hostMode must be auto, builtin or external.');
        }
        if (p.hostPort !== undefined && (!Number.isInteger(p.hostPort) || (p.hostPort !== 0 && (p.hostPort < 1024 || p.hostPort > 65535)))) {
          errors.push('platforms.gemini-desktop.hostPort must be 0 or an integer between 1024 and 65535.');
        }
        if (p.hostConnectorId !== undefined) {
          try {
            validateConnectorId(p.hostConnectorId);
          } catch {
            errors.push('Invalid platforms.gemini-desktop.hostConnectorId.');
          }
        }
        if (p.hostStrictSession !== undefined && typeof p.hostStrictSession !== 'boolean') {
          errors.push('platforms.gemini-desktop.hostStrictSession must be a boolean.');
        }
        if (p.useLegacyBridgeDir !== undefined && typeof p.useLegacyBridgeDir !== 'boolean') {
          errors.push('platforms.gemini-desktop.useLegacyBridgeDir must be a boolean.');
        }
        for (const key of ['autoImages','structuredDelivery','processPatrol']) {
          if (p[key] !== undefined && typeof p[key] !== 'boolean') errors.push('Gemini Desktop ' + key + ' must be boolean.');
        }
        if (p.processPatrolSec !== undefined && (!Number.isInteger(p.processPatrolSec) || p.processPatrolSec < 10 || p.processPatrolSec > 600)) {
          errors.push('platforms.gemini-desktop.processPatrolSec must be an integer between 10 and 600.');
        }
        const folders = p.visionFolders;
        if (folders !== undefined && (!Array.isArray(folders) || folders.length > 12 ||
          folders.some(f => typeof f !== 'string' || f === '/' || f.length > 4096 ||
            !isAbsolute(f) || resolve(f) !== f || f.trim() !== f || /[\x00-\x1f\x7f`]/.test(f)) ||
          new Set(folders).size !== folders.length)) {
          errors.push('Gemini 图片目录必须是唯一的绝对路径，最多登记 12 个专用目录。');
        }
        if (p.relayFolders !== undefined) {
          const relays = p.relayFolders;
          const invalid = !Array.isArray(relays) || relays.length > 2 ||
            relays.some(f => typeof f !== 'string' || !isAbsolute(f) || resolve(f) !== f ||
              f.length > 4096 || f.trim() !== f || /[\x00-\x1f\x7f`]/.test(f) ||
              pathProblem(f));
          const all = invalid ? [] : [...relays, ...(Array.isArray(folders) ? folders.filter(x=>typeof x==='string') : [])];
          if (invalid || relays.some((path,i) => all.some((other,j) => i !== j && foldersOverlap(path,other))))
            errors.push('中转目录最多两个，请选择独立的绝对路径，不能与其他图片目录同名或嵌套。');
        }
        if (p.folderAccess !== undefined && !['workspace', 'home', 'off'].includes(p.folderAccess)) {
          errors.push('platforms.gemini-desktop.folderAccess must be workspace, home or off.');
        }
        if (p.folderAccessReadOnly !== undefined && typeof p.folderAccessReadOnly !== 'boolean') {
          errors.push('platforms.gemini-desktop.folderAccessReadOnly must be a boolean.');
        }
        if (p.visionAutoConnect !== undefined && typeof p.visionAutoConnect !== 'boolean') {
          errors.push('platforms.gemini-desktop.visionAutoConnect must be a boolean.');
        }
        if (p.launchGuards !== undefined) {
          if (!isPlainObject(p.launchGuards)) {
            errors.push('platforms.gemini-desktop.launchGuards must be a plain object.');
          } else {
            const lg = p.launchGuards;
            assertOnlyKnownKeys(lg, defaults.platforms['gemini-desktop'].launchGuards, 'platforms.gemini-desktop.launchGuards', errors);
            if (lg.launcherAppPath !== undefined) {
              const v = lg.launcherAppPath;
              const stripped = typeof v === 'string' ? v.replace(/\/+$/, '') : '';
              const valid = typeof v === 'string' && v.length <= 4096 && !/[\x00-\x1f\x7f`]/.test(v)
                && !v.split(/[\\/]/).includes('..')
                && (v === '' || ((v.startsWith('/') || v.startsWith('~/')) && stripped.endsWith('.app') && basename(stripped).length > 4));
              if (!valid) {
                errors.push('platforms.gemini-desktop.launchGuards.launcherAppPath must be empty or an absolute/home-relative .app bundle path without ".." or control characters.');
              }
            }
            if (lg.requireTunPrefix !== undefined) {
              const v = lg.requireTunPrefix;
              const valid = typeof v === 'string' && v.length <= 32
                && (v === '' || (/^(?:\d{1,3}\.){1,3}\d{0,3}$/.test(v) && v.split('.').filter(Boolean).every(seg => Number(seg) <= 255)));
              if (!valid) {
                errors.push('platforms.gemini-desktop.launchGuards.requireTunPrefix must be empty or a valid IPv4 prefix (e.g. "198.18.").');
              }
            }
            if (lg.timezoneFile !== undefined) {
              const v = lg.timezoneFile;
              const valid = typeof v === 'string' && v.length <= 4096 && !/[\x00-\x1f\x7f`]/.test(v)
                && !v.split(/[\\/]/).includes('..')
                && (v === '' || v.startsWith('/') || v.startsWith('~/'));
              if (!valid) {
                errors.push('platforms.gemini-desktop.launchGuards.timezoneFile must be empty or an absolute/home-relative path without ".." or control characters.');
              }
            }
          }
        }
        // Deprecated keys tolerate omission; when present they must still be booleans.
        const optionalBool = v => v === undefined || typeof v === 'boolean';
        if (typeof p.autoLaunch !== 'boolean' || !optionalBool(p.autoApprovePopups) || !optionalBool(p.managedWriteGuard)) {
          errors.push('platforms.gemini-desktop boolean flags must be booleans.');
        }
      } else if (backend === 'agy') {
        if (p.transport !== undefined && p.transport !== 'stream-json') {
          errors.push('platforms.agy.transport must be stream-json.');
        }
        if (!Number.isInteger(p.maxConcurrent) || p.maxConcurrent < 1 || p.maxConcurrent > 32) {
          errors.push('platforms.agy.maxConcurrent must be an integer between 1 and 32.');
        }
        if (typeof p.bin !== 'string' || p.bin.length > 4096 || p.bin.includes('\0') ||
            (p.bin !== '' && !isAbsolute(p.bin) && !p.bin.startsWith('~/'))) {
          errors.push('platforms.agy.bin must be empty or an absolute or home-relative executable path.');
        }
      } else if (backend === 'direct-api') {
        if (typeof p.baseUrl !== 'string' || p.baseUrl.length > 512) {
          errors.push('platforms.direct-api.baseUrl must be a string <= 512 chars.');
        }
        if (typeof p.apiKeyEnv !== 'string' || (p.apiKeyEnv !== '' && !/^[A-Z0-9_]{1,64}$/.test(p.apiKeyEnv))) {
          errors.push('platforms.direct-api.apiKeyEnv must be an empty string or uppercase env var name.');
        }
      }
    }
  }

  const wt = candidate.worktree;
  if (!isPlainObject(wt)) {
    errors.push('Missing worktree settings object.');
  } else {
    assertOnlyKnownKeys(wt, defaults.worktree, 'worktree', errors);
    if (!Array.isArray(wt.copyDependencies) || !wt.copyDependencies.every(
      s => typeof s === 'string' && s.length > 0 && s.length <= 200 && !s.startsWith('/') && !s.split(/[\\/]/).includes('..')
    )) {
      errors.push('worktree.copyDependencies must be an array of safe relative paths.');
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Web search is strictly limited to read-only runs across all backends.
 */
export function assertWebSearchPolicy(backend, permission, allowWebSearch) {
  if (allowWebSearch === true && permission !== 'read-only') {
    const err = new Error(
      `allowWebSearch is only permitted in read-only mode (backend=${backend || 'unknown'}, permission=${permission || 'unknown'}).`
    );
    err.code = 'web-search-requires-read-only';
    throw err;
  }
}

/**
 * Resolve effective permission without silent downgrade:
 *   min(requested ?? sessionSaved ?? platformDefault ?? globalDefault, platformCeiling, globalCeiling)
 */
export function resolveEffectivePermission({
  backend,
  requested = null,
  sessionSaved = null,
  settings
}) {
  const platformCfg = settings?.platforms?.[backend];
  if (!platformCfg) {
    const err = new Error(`Unknown backend: ${backend}`);
    err.code = 'unknown-backend';
    throw err;
  }

  const desired = requested || sessionSaved || platformCfg.defaultPermission || settings.global.defaultPermission || 'workspace-exec';
  if (!PERMISSION_LEVELS.includes(desired)) {
    const err = new Error(`Unsupported permission level: ${desired}`);
    err.code = 'invalid-permission';
    throw err;
  }

  // Codex does NOT support workspace-write (never silently escalate to workspace-exec)
  if (backend === 'codex' && desired === 'workspace-write') {
    const err = new Error('Codex does not support "workspace-write" (sandbox workspace-write allows shell execution). Explicitly request "workspace-exec" or "read-only".');
    err.code = 'unsupported-permission';
    throw err;
  }

  const ceiling = minPermission(
    platformCfg.permissionCeiling || 'full-access',
    settings.global.permissionCeiling || 'full-access'
  );

  let effective = minPermission(desired, ceiling);
  // If clamping pushed Codex from workspace-exec/full-access down onto a workspace-write ceiling, clamp safely to read-only (never escalate)
  if (backend === 'codex' && effective === 'workspace-write') {
    effective = 'read-only';
  }

  const clampedFrom = effective !== desired ? desired : null;
  return {
    effectivePermission: effective,
    desiredPermission: desired,
    ceiling,
    clampedFrom
  };
}

export function compatibleEffort(backend, model, effort, catalog) {
  const id = backend === 'claude' ? String(model).replace(CLAUDE_WINDOW_SUFFIX, '') : model;
  const target = catalog?.find?.(entry => entry.id === id) ?? MODEL_CATALOG[backend]?.find(entry => entry.id === id);
  return target?.efforts && !target.efforts.includes(effort) ? '' : effort;
}

export function resolveModelAndEffort({ backend, requestedModel = null, requestedEffort = null, settings, catalog }) {
  const platformCfg = settings.platforms[backend];
  const allowOverride = settings.global.allowCallerModelOverride !== false;
  const overridden = {};

  let model = platformCfg.defaultModel;
  if (requestedModel && (requestedModel !== 'default' || backend === 'agy')) {
    if (allowOverride) {
      model = requestedModel;
    } else if (requestedModel !== platformCfg.defaultModel) {
      overridden.model = { requested: requestedModel, enforced: platformCfg.defaultModel };
    }
  }

  let effort = platformCfg.defaultEffort || '';
  if (requestedEffort != null) {
    if (allowOverride) {
      effort = requestedEffort;
    } else if (requestedEffort !== effort) {
      overridden.effort = { requested: requestedEffort, enforced: effort };
    }
  }

  return {
    model,
    effort: compatibleEffort(backend, model, effort, catalog),
    overridden: Object.keys(overridden).length > 0 ? overridden : null
  };
}

/**
 * §6.1 Resume permission transition matrix.
 */
export function checkResumePermissionTransition({ backend, previousPermission, nextPermission }) {
  if (backend === 'codex' && nextPermission === 'workspace-write') {
    return {
      allowed: false,
      code: 'permission-unsupported',
      message: 'Codex does not support "workspace-write". Use "read-only", "workspace-exec", or "full-access".'
    };
  }
  if (!previousPermission || previousPermission === nextPermission) {
    return { allowed: true };
  }
  if (backend === 'agy') {
    return {
      allowed: false,
      code: 'permission-transition-requires-new-session',
      message: `Antigravity CLI locks permissions on resume ("${previousPermission}" -> "${nextPermission}"). Start a new session.`
    };
  }
  if (backend === 'claude') {
    const nonRestricted = new Set(['workspace-exec', 'full-access']);
    const crossesRestricted = !(nonRestricted.has(previousPermission) && nonRestricted.has(nextPermission));
    return { allowed: true, ...(crossesRestricted ? { cacheRebuildRisk: true } : {}) };
  }
  if (backend === 'codex') {
    return { allowed: true, cacheRebuildRisk: true };
  }
  // gemini-desktop soft prompt rules can adjust per turn within ceiling
  return { allowed: true };
}

const LEGACY_PERMISSION_CEILING = 'full-access';

export class SettingsStore {
  constructor(filePath = getDataPaths().settingsJson) {
    this.filePath = filePath;
    this.tamperedAlert = null;
    this.current = this._loadOrInit();
  }

  _createRestrictedFallback() {
    const restricted = createDefaultSettings();
    restricted.global.defaultPermission = 'read-only';
    restricted.global.permissionCeiling = 'read-only';
    for (const backend of BACKENDS) {
      restricted.platforms[backend].defaultPermission = 'read-only';
      restricted.platforms[backend].permissionCeiling = 'read-only';
    }
    return restricted;
  }

  _loadOrInit() {
    const defaults = createDefaultSettings();
    if (!existsSync(this.filePath)) {
      this._persist(defaults);
      return defaults;
    }
    let reason = 'corrupt settings.json';
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!isPlainObject(raw) || !isPlainObject(raw.global) || !isPlainObject(raw.platforms)
          || (raw.worktree !== undefined && !isPlainObject(raw.worktree))) {
        throw new Error('Malformed settings root/section types');
      }
      for (const b of BACKENDS) {
        if (raw.platforms[b] !== undefined && !isPlainObject(raw.platforms[b])) {
          throw new Error(`Malformed platforms.${b} object`);
        }
      }
      const merged = {
        version: Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : defaults.version,
        defaultBackendChosen: raw.defaultBackendChosen ?? (raw.global.defaultBackend != null && raw.global.defaultBackend !== defaults.global.defaultBackend),
        global: pickKnownKeys(raw.global, defaults.global),
        platforms: Object.fromEntries(BACKENDS.map(backend => [
          backend, pickKnownKeys(raw.platforms[backend], defaults.platforms[backend])
        ])),
        worktree: pickKnownKeys(raw.worktree, defaults.worktree)
      };
      // Files written before 1.0.1 relied on this default. Tightening it must not change a working install.
      if (!Object.hasOwn(raw.global, 'permissionCeiling')) merged.global.permissionCeiling = LEGACY_PERMISSION_CEILING;
      // The interface was Chinese only up to 1.4.0. An upgrade must not switch it because the system is in English.
      if (!Object.hasOwn(raw.global, 'uiLanguage')) merged.global.uiLanguage = 'zh-CN';
      for (const backend of ACTIVE_BACKENDS) {
        if (!Object.hasOwn(raw.platforms[backend] || {}, 'permissionCeiling')) merged.platforms[backend].permissionCeiling = LEGACY_PERMISSION_CEILING;
      }
      const rawGemini = raw.platforms['gemini-desktop'];
      if (!Object.hasOwn(rawGemini ?? {}, 'folderAccess')) {
        // Older installs connected the workspace by default. Persist only on the next save.
        const kept = this._keptFolderAccess();
        const gemini = merged.platforms['gemini-desktop'];
        gemini.folderAccess = kept.folderAccess ?? 'workspace';
        if (!Object.hasOwn(rawGemini ?? {}, 'folderAccessReadOnly')) {
          gemini.folderAccessReadOnly = kept.folderAccessReadOnly ?? false;
        }
      }
      const rawUpdates = raw.global?.updates;
      if (rawUpdates === undefined) {
        merged.global.updates = { ...defaults.global.updates };
      } else if (isPlainObject(rawUpdates)) {
        merged.global.updates = pickKnownKeys(rawUpdates, defaults.global.updates);
      }
      const rawLg = raw.platforms['gemini-desktop']?.launchGuards;
      if (rawLg === undefined) {
        merged.platforms['gemini-desktop'].launchGuards = { ...defaults.platforms['gemini-desktop'].launchGuards };
      } else if (isPlainObject(rawLg)) {
        merged.platforms['gemini-desktop'].launchGuards = pickKnownKeys(rawLg, defaults.platforms['gemini-desktop'].launchGuards);
      }
      if (merged.platforms['gemini-desktop'].useLegacyBridgeDir === undefined ||
          merged.platforms['gemini-desktop'].useLegacyBridgeDir === null) {
        merged.platforms['gemini-desktop'].useLegacyBridgeDir = false;
      } else if (typeof merged.platforms['gemini-desktop'].useLegacyBridgeDir === 'boolean') {
        merged.platforms['gemini-desktop'].useLegacyBridgeDir = Boolean(merged.platforms['gemini-desktop'].useLegacyBridgeDir);
      }
      // Keep the original migration shape for files predating an entire
      // platform. The resolvers supply optional run settings until configured.
      for (const backend of ACTIVE_BACKENDS) {
        if (raw.platforms[backend] === undefined) {
          for (const key of Object.keys(RUN_DEFAULTS)) delete merged.platforms[backend][key];
        }
      }
      normalizeDeprecatedSettings(merged);
      const check = validateSettings(merged);
      if (check.ok) {
        this.diskSettingsJson = JSON.stringify(raw);
        return merged;
      }
      reason = check.errors.join('; ');
    } catch (err) {
      reason = err?.message || 'parse error';
    }
    // Fail-safe: NEVER reset corrupt settings to full-access! Preserve a backup and fall back to read-only ceiling.
    try {
      renameSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
    } catch {}
    const safeFallback = this._createRestrictedFallback();
    this.tamperedAlert = {
      detectedAt: new Date().toISOString(),
      message: `settings.json failed validation (${reason}); backed up and fell back to fail-safe read-only ceiling.`
    };
    this._persist(safeFallback);
    return safeFallback;
  }

  _persist(settings) {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const write = (path, text) => {
      const tmp = `${path}.tmp.${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, path);
    };
    // A save that fails must leave both files as they were, or the next start could allow more than this one.
    const { folderAccess, folderAccessReadOnly } = settings.platforms['gemini-desktop'];
    const keptFile = this._folderAccessFile();
    let before = null;
    try { before = readFileSync(keptFile, 'utf8'); } catch { /* none yet */ }
    if (folderAccess !== undefined) write(keptFile, JSON.stringify({ folderAccess, folderAccessReadOnly }) + '\n');
    try { write(this.filePath, JSON.stringify(settings, null, 2) + '\n'); }
    catch (error) {
      if (before === null) rmSync(keptFile, { force: true });
      else write(keptFile, before);
      throw error;
    }
    this.diskSettingsJson = JSON.stringify(settings);
  }

  /** Version 1.0 does not know the folder access keys and drops them when it saves. Whether Gemini may open folders must outlive that. */
  _folderAccessFile() { return `${this.filePath}.folder-access`; }

  _keptFolderAccess() {
    try {
      const { folderAccess, folderAccessReadOnly } = JSON.parse(readFileSync(this._folderAccessFile(), 'utf8'));
      return ['workspace', 'home', 'off'].includes(folderAccess) ? { folderAccess, folderAccessReadOnly: folderAccessReadOnly === true } : {};
    } catch { return {}; }
  }

  get() {
    return structuredClone(this.current);
  }

  /**
   * Memory-authoritative CAS update. Rejects version mismatch or invalid configs.
   */
  update(patch, expectedVersion, { automatic = false } = {}) {
    if (Number(expectedVersion) !== Number(this.current.version)) {
      const err = new Error(`Settings CAS version conflict: expected ${expectedVersion}, current is ${this.current.version}.`);
      err.code = 'settings-version-conflict';
      throw err;
    }
    if (!isPlainObject(patch)) {
      const err = new Error('Settings patch must be a plain object.');
      err.code = 'invalid-settings';
      throw err;
    }
    const patchKeys = new Set(['global', 'platforms', 'worktree']);
    for (const k of Object.keys(patch)) {
      if (!patchKeys.has(k)) {
        const err = new Error(`Unknown top-level settings patch key: ${k}`);
        err.code = 'invalid-settings';
        throw err;
      }
    }
    const next = structuredClone(this.current);
    if (patch.global !== undefined) {
      if (!isPlainObject(patch.global)) {
        const err = new Error('settings.global patch must be a plain object.');
        err.code = 'invalid-settings';
        throw err;
      }
      for (const [k, v] of Object.entries(patch.global)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (k === 'updates' && isPlainObject(v)) {
          const baseUpdates = isPlainObject(next.global.updates)
            ? { ...next.global.updates }
            : { ...createDefaultSettings().global.updates };
          for (const [uk, uv] of Object.entries(v)) {
            if (uk === '__proto__' || uk === 'constructor' || uk === 'prototype') continue;
            baseUpdates[uk] = uv;
          }
          next.global.updates = baseUpdates;
        } else {
          next.global[k] = v;
        }
      }
    }
    if (patch.platforms !== undefined) {
      if (!isPlainObject(patch.platforms)) {
        const err = new Error('settings.platforms patch must be a plain object.');
        err.code = 'invalid-settings';
        throw err;
      }
      for (const [backend, pPatch] of Object.entries(patch.platforms)) {
        if (!BACKENDS.includes(backend)) {
          const err = new Error(`Unknown platform in settings patch: ${backend}`);
          err.code = 'invalid-settings';
          throw err;
        }
        if (!isPlainObject(pPatch)) {
          const err = new Error(`settings.platforms.${backend} patch must be a plain object.`);
          err.code = 'invalid-settings';
          throw err;
        }
        for (const [k, v] of Object.entries(pPatch)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (backend === 'gemini-desktop' && k === 'launchGuards' && isPlainObject(v)) {
            const baseGuards = isPlainObject(next.platforms[backend].launchGuards)
              ? { ...next.platforms[backend].launchGuards }
              : { ...createDefaultSettings().platforms['gemini-desktop'].launchGuards };
            for (const [gk, gv] of Object.entries(v)) {
              if (gk === '__proto__' || gk === 'constructor' || gk === 'prototype') continue;
              baseGuards[gk] = gv;
            }
            next.platforms[backend].launchGuards = baseGuards;
          } else {
            next.platforms[backend][k] = v;
          }
        }
      }
    }
    if (patch.worktree !== undefined) {
      if (!isPlainObject(patch.worktree)) {
        const err = new Error('settings.worktree patch must be a plain object.');
        err.code = 'invalid-settings';
        throw err;
      }
      for (const [k, v] of Object.entries(patch.worktree)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        next.worktree[k] = v;
      }
    }
    if (!automatic && Object.hasOwn(patch.global || {}, 'defaultBackend')) next.defaultBackendChosen = true;
    normalizeDeprecatedSettings(next);
    const check = validateSettings(next);
    if (!check.ok) {
      const err = new Error(`Invalid settings: ${check.errors.join('; ')}`);
      err.code = 'invalid-settings';
      throw err;
    }
    const previous = this.current.platforms['gemini-desktop']?.relayFolders || [];
    for (const dir of next.platforms['gemini-desktop']?.relayFolders || []) {
      if (!previous.includes(dir) && !canRegisterRelay(dir)) {
        throw Object.assign(new Error('请选择本人可读写的专用空目录，不能是链接、共享可写目录或系统目录。'),
          {code:'invalid-settings'});
      }
    }
    next.version = this.current.version + 1;
    this._persist(next);
    this.current = next;
    return this.get();
  }

  checkDiskIntegrity() {
    try {
      const onDisk = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (JSON.stringify(onDisk) !== this.diskSettingsJson) {
        this.tamperedAlert = {
          detectedAt: new Date().toISOString(),
          message: 'settings.json was modified outside daemon RPC; memory-authoritative state preserved.'
        };
        this._persist(this.current);
        return false;
      }
    } catch (err) {
      // Removed or no longer JSON. A file that only cannot be read right now is left alone.
      if (this.diskSettingsJson && (err?.code === 'ENOENT' || err instanceof SyntaxError)) {
        let restored = true;
        try { this._persist(this.current); } catch { restored = false; }
        this.tamperedAlert = {
          detectedAt: new Date().toISOString(),
          message: 'settings.json was removed or damaged outside daemon RPC; '
            + (restored ? 'restored from memory.' : 'it could not be written again and memory-authoritative state is kept.')
        };
        return false;
      }
    }
    return true;
  }
}
