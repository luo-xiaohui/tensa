// Pure data and pure functions for the unified mac-agent-host tool and sensitive-path contract.
// Zero filesystem or network I/O.

export const DEFAULT_HOST_CONNECTOR_ID = 'tensa-host';
export const LEGACY_HOST_CONNECTOR_ID = 'mac-agent-host';
export const HOST_META_AUDIT_KEY = 'tensa/auditId';
export const PREVIOUS_META_AUDIT_KEY = 'agy-subagents/auditId';
export const LEGACY_META_AUDIT_KEY = 'mac-agent-mcp/auditId';

export function shSingleQuote(value) {
  const str = String(value ?? '');
  return /^[a-zA-Z0-9_./-]+$/.test(str) ? str : `'${str.replaceAll("'", "'\\''")}'`;
}

export const RW_HOME_PATHS = Object.freeze([
  '.mac-agent-mcp',
  '.claude',
  '.claude.json',
  '.codex',
  '.codex/auth.json',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.git-credentials',
  '.config/gh',
  '.netrc',
  '.docker',
  '.npmrc',
  'Library/Keychains',
  '.gemini/config'
]);

const WRITE_ONLY_HOME_PATHS = Object.freeze([
  'Library/LaunchAgents'
]);

const SHELL_RC_HOME_PATHS = Object.freeze([
  '.zshenv',
  '.zshrc',
  '.zprofile',
  '.zlogin',
  '.zlogout',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile'
]);

export const PROTECTED_HOME_RULES = Object.freeze([
  ...RW_HOME_PATHS.map(path => Object.freeze({ path, category: 'rw', deny: 'rw', runDeny: 'rw' })),
  ...WRITE_ONLY_HOME_PATHS.map(path => Object.freeze({ path, category: 'w', deny: 'w', runDeny: 'w' })),
  ...SHELL_RC_HOME_PATHS.map(path => Object.freeze({ path, category: 'shell-rc', deny: 'w', runDeny: 'rw' }))
]);

// Compatible list for Claude guard-policy.mjs (covers all original entries plus .git-credentials).
export const CLAUDE_PROTECTED_HOME_PATHS = Object.freeze(
  PROTECTED_HOME_RULES.map(rule => rule.path)
);

const PLUGIN_DATA_RW_SUBPATHS = Object.freeze([
  'state',
  'runtime',
  'backups',
  'settings.json'
]);

const REPO_WRITE_DENY_PATHS = Object.freeze([
  '.git/hooks',
  '.git/config'
]);

function joinPosix(base, rel = '') {
  const trimmedBase = String(base).replace(/\/+$/, '') || '/';
  if (!rel) return trimmedBase;
  const trimmedRel = String(rel).replace(/^\/+/, '');
  return trimmedBase === '/' ? `/${trimmedRel}` : `${trimmedBase}/${trimmedRel}`;
}

export function buildProtectedPathRules({ home, pluginDataDir, hostStateDir } = {}) {
  const rules = [];

  if (typeof home === 'string' && home.trim()) {
    const cleanHome = home.trim();
    for (const rule of PROTECTED_HOME_RULES) {
      rules.push(Object.freeze({
        path: joinPosix(cleanHome, rule.path),
        relPath: rule.path,
        category: rule.category,
        deny: rule.deny,
        runDeny: rule.runDeny,
        scope: 'home',
        relative: false
      }));
    }
  }

  if (typeof pluginDataDir === 'string' && pluginDataDir.trim()) {
    const cleanPluginData = pluginDataDir.trim();
    for (const sub of PLUGIN_DATA_RW_SUBPATHS) {
      rules.push(Object.freeze({
        path: joinPosix(cleanPluginData, sub),
        relPath: sub,
        category: 'rw',
        deny: 'rw',
        runDeny: 'rw',
        scope: 'plugin-data',
        relative: false
      }));
    }
  }

  if (typeof hostStateDir === 'string' && hostStateDir.trim()) {
    rules.push(Object.freeze({
      path: joinPosix(hostStateDir.trim()),
      relPath: '',
      category: 'rw',
      deny: 'rw',
      runDeny: 'rw',
      scope: 'host-state',
      relative: false
    }));
  }

  for (const rel of REPO_WRITE_DENY_PATHS) {
    rules.push(Object.freeze({
      path: rel,
      relPath: rel,
      category: 'w',
      deny: 'w',
      runDeny: 'w',
      scope: 'repo',
      relative: true
    }));
  }

  return rules;
}

export const HOST_TOOL_CATALOG = Object.freeze({
  fs_read: Object.freeze({ name: 'fs_read', capability: 'read' }),
  fs_list: Object.freeze({ name: 'fs_list', capability: 'read' }),
  fs_search: Object.freeze({ name: 'fs_search', capability: 'read' }),
  fs_write: Object.freeze({ name: 'fs_write', capability: 'write' }),
  fs_edit: Object.freeze({ name: 'fs_edit', capability: 'write' }),
  run_shell: Object.freeze({ name: 'run_shell', capability: 'exec' }),
  job_start: Object.freeze({ name: 'job_start', capability: 'exec' }),
  job_kill: Object.freeze({ name: 'job_kill', capability: 'exec' }),
  job_status: Object.freeze({ name: 'job_status', capability: 'exec-read' }),
  job_list: Object.freeze({ name: 'job_list', capability: 'exec-read' }),
  mac_applescript: Object.freeze({ name: 'mac_applescript', capability: 'desktop' }),
  mac_open: Object.freeze({ name: 'mac_open', capability: 'desktop' }),
  mac_clipboard: Object.freeze({ name: 'mac_clipboard', capability: 'desktop' }),
  mac_notify: Object.freeze({ name: 'mac_notify', capability: 'desktop' }),
  host_info: Object.freeze({ name: 'host_info', capability: 'meta' }),
  subagent_progress: Object.freeze({ name: 'subagent_progress', capability: 'delivery' }),
  subagent_request_images: Object.freeze({ name: 'subagent_request_images', capability: 'delivery' }),
  subagent_complete: Object.freeze({ name: 'subagent_complete', capability: 'delivery' })
});

export const ALL_HOST_TOOL_NAMES = Object.freeze(Object.keys(HOST_TOOL_CATALOG));

export const STRUCTURED_DELIVERY_TOOLS = Object.freeze(
  ALL_HOST_TOOL_NAMES.filter(name => HOST_TOOL_CATALOG[name].capability === 'delivery')
);

export const READ_ONLY_CAPABILITIES = Object.freeze(['read', 'meta', 'delivery']);
const READ_ONLY_CAPABILITY_SET = new Set(READ_ONLY_CAPABILITIES);

export const PROFILE_ALLOWED_CAPABILITIES = Object.freeze({
  'read-only': Object.freeze(['read', 'meta', 'delivery']),
  'workspace-write': Object.freeze(['read', 'write', 'meta', 'delivery']),
  'workspace-exec': Object.freeze(['read', 'write', 'exec', 'exec-read', 'meta', 'delivery']),
  'full-access': Object.freeze(['read', 'write', 'exec', 'exec-read', 'desktop', 'meta', 'delivery'])
});

export function toolsForProfile(profile, { structuredDelivery = true } = {}) {
  if (typeof profile !== 'string' || !Object.hasOwn(PROFILE_ALLOWED_CAPABILITIES, profile)) {
    throw new Error(`Unknown host permission profile: ${String(profile)}`);
  }
  const allowedCaps = new Set(PROFILE_ALLOWED_CAPABILITIES[profile]);
  const result = [];
  for (const name of ALL_HOST_TOOL_NAMES) {
    const cap = HOST_TOOL_CATALOG[name].capability;
    if (!allowedCaps.has(cap)) continue;
    if (!structuredDelivery && cap === 'delivery') continue;
    result.push(name);
  }
  return result;
}

export function validateAllowedToolsList(list) {
  if (!Array.isArray(list)) {
    throw new TypeError('allowedTools must be an array of valid host tool names.');
  }
  const seen = new Set();
  const validated = [];
  for (const item of list) {
    if (typeof item !== 'string' || !Object.hasOwn(HOST_TOOL_CATALOG, item)) {
      throw new Error(`Invalid host tool name in allowedTools: ${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      validated.push(item);
    }
  }
  return validated;
}

export function authorizeHostTool({ toolName, allowedTools, readOnly = false, registeredTools } = {}) {
  if (typeof toolName !== 'string' || !Object.hasOwn(HOST_TOOL_CATALOG, toolName)) {
    return { allowed: false, reason: `Unknown host tool: ${String(toolName)}` };
  }

  if (registeredTools != null) {
    const regSet = registeredTools instanceof Set
      ? registeredTools
      : Array.isArray(registeredTools)
        ? new Set(registeredTools)
        : null;
    if (!regSet || !regSet.has(toolName)) {
      return { allowed: false, reason: `Host tool is not registered: ${toolName}` };
    }
  }

  const entry = HOST_TOOL_CATALOG[toolName];

  if (readOnly === true && !READ_ONLY_CAPABILITY_SET.has(entry.capability)) {
    return {
      allowed: false,
      reason: `Host tool "${toolName}" (capability "${entry.capability}") is blocked in read-only mode.`
    };
  }

  if (allowedTools != null) {
    let normalized;
    try {
      normalized = validateAllowedToolsList(
        allowedTools instanceof Set ? [...allowedTools] : allowedTools
      );
    } catch (err) {
      return { allowed: false, reason: err.message };
    }
    if (!normalized.includes(toolName)) {
      return { allowed: false, reason: `Host tool "${toolName}" is not in allowedTools.` };
    }
  }

  return { allowed: true, capability: entry.capability };
}

const CONNECTOR_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidConnectorId(id) {
  return typeof id === 'string' && CONNECTOR_ID_RE.test(id);
}

export function validateConnectorId(id) {
  if (!isValidConnectorId(id)) {
    throw new Error('Invalid host connector ID.');
  }
  return id;
}
