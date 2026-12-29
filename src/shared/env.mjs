/**
 * Build a sanitized environment for spawned subagent child processes.
 * Strictly strips ALL Antigravity host/sidecar control-plane secrets (ANTIGRAVITY_*)
 * and sensitive internal plugin tokens so subagents cannot call Sidecar HTTP APIs or agentapi.
 */
export const TENSA_SUBAGENT_RUN_ID = 'TENSA_SUBAGENT_RUN_ID';
export const TENSA_SUBAGENT_DEPTH = 'TENSA_SUBAGENT_DEPTH';
export const AGY_SUBAGENT_RUN_ID = 'AGY_SUBAGENT_RUN_ID';
export const AGY_SUBAGENT_DEPTH = 'AGY_SUBAGENT_DEPTH';

const BLOCKED_ENV_PREFIXES = [
  'ANTIGRAVITY_',
  'AGY_SIDECAR_',
  'AGY_SUBAGENTS_UI_',
  'AGY_SUBAGENTS_ADMIN_',
  'TENSA_UI_',
  'TENSA_ADMIN_',
  'MAC_AGENT_MCP_',
  'VSCODE_',
  'ELECTRON_'
];

const BLOCKED_ENV_KEYS = new Set([
  'AGY_DISABLE_MEMORY', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AGY_SUBAGENTS_UNIVERSAL',
  'AGY_SUBAGENTS_ALLOW_TEST_PEERS',
  'TENSA_UNIVERSAL',
  'TENSA_ALLOW_TEST_PEERS',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'NODE_OPTIONS',
  'CLAUDECODE'
]);

export function buildSubagentRecursionEnv(runId, depth = 1) {
  const id = String(runId || '');
  const d = String(Number.isFinite(Number(depth)) && Number(depth) >= 1 ? Math.floor(Number(depth)) : 1);
  return {
    [TENSA_SUBAGENT_RUN_ID]: id,
    [TENSA_SUBAGENT_DEPTH]: d,
    [AGY_SUBAGENT_RUN_ID]: id,
    [AGY_SUBAGENT_DEPTH]: d
  };
}

export function readSubagentRecursionEnv(env = process.env) {
  const src = env && typeof env === 'object' ? env : {};
  const runId = String(src[TENSA_SUBAGENT_RUN_ID] || src[AGY_SUBAGENT_RUN_ID] || '').trim();
  const d1 = Number(src[TENSA_SUBAGENT_DEPTH] || 0);
  const d2 = Number(src[AGY_SUBAGENT_DEPTH] || 0);
  const depth = Math.max(Number.isFinite(d1) ? d1 : 0, Number.isFinite(d2) ? d2 : 0);
  return {
    runId,
    depth,
    isManagedChild: Boolean(runId) || depth >= 1
  };
}

const PROXY_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
const KEY_OWNERS = new Map([
  ['ANTHROPIC_API_KEY', 'claude'], ['ANTHROPIC_AUTH_TOKEN', 'claude'],
  ['CLAUDE_API_KEY', 'claude'], ['CLAUDE_CODE_OAUTH_TOKEN', 'claude'],
  ['OPENAI_API_KEY', 'codex'], ['OPENAI_ORG_ID', 'codex'],
  ['OPENAI_PROJECT', 'codex'], ['CODEX_API_KEY', 'codex'],
  ['GEMINI_API_KEY', 'google'], ['GOOGLE_API_KEY', 'google'], ['GOOGLE_GENAI_USE_VERTEXAI', 'google']
]);

const TRUSTED_DESKTOP_STRIP_KEYS = new Set([
  TENSA_SUBAGENT_RUN_ID,
  TENSA_SUBAGENT_DEPTH,
  AGY_SUBAGENT_RUN_ID,
  AGY_SUBAGENT_DEPTH,
  'NODE_OPTIONS',
  'NODE_PATH'
]);

export function buildTrustedDesktopLaunchEnv(baseEnv = process.env, context = {}) {
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    if (TRUSTED_DESKTOP_STRIP_KEYS.has(key) || key.startsWith('DYLD_')) continue;
    clean[key] = val;
  }
  const overrides = context && typeof context === 'object' ? (context.overrides || context.env || null) : null;
  if (overrides && typeof overrides === 'object') {
    for (const [key, val] of Object.entries(overrides)) {
      if (val === undefined) continue;
      if (TRUSTED_DESKTOP_STRIP_KEYS.has(key) || key.startsWith('DYLD_')) continue;
      clean[key] = val;
    }
  }
  return clean;
}

export function buildSanitizedChildEnv(overrides = {}, baseEnv = process.env, options = {}) {
  const { backend, inheritProxy, isolateEnv } = options;
  const vendor = backend === 'agy' || backend === 'gemini-desktop' ? 'google' : backend;
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    if (BLOCKED_ENV_KEYS.has(key)) continue;
    if (BLOCKED_ENV_PREFIXES.some(p => key.startsWith(p))) continue;
    const upper = key.toUpperCase();
    if (inheritProxy === false && PROXY_KEYS.has(upper)) continue;
    const owner = KEY_OWNERS.get(upper);
    if (backend && isolateEnv !== false && owner && owner !== vendor) continue;
    clean[key] = val;
  }
  return { ...clean, ...overrides };
}
