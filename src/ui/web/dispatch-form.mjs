import { t } from '../../i18n/ui.mjs';
// Pure helpers for the standalone "new run" dialog. They only describe what
// the saved settings already allow; the server stays the authority and clamps.
import { MODEL_CATALOG } from '../../shared/model-catalog.mjs';
import { pickBackend } from '../../shared/backend-fallback.mjs';
import { BACKEND_FULL_LABEL } from '../shared/status-meta.mjs';

export { canAllowWebSearch, WEB_SEARCH_BACKENDS } from '../../shared/handoff-params.mjs';

export const BACKEND_LABELS = BACKEND_FULL_LABEL;
const keepCurrent = MODEL_CATALOG['gemini-desktop'].find(model => model.id === 'active');

export function modelOptionLabel(backend, id, label) {
  return backend === 'gemini-desktop' && id === keepCurrent.id && label === keepCurrent.label
    ? t('保持当前模型') : label;
}
export const FORM_BACKENDS = Object.freeze(['claude','codex','agy','gemini-desktop']);
const LEVELS = ['read-only','workspace-write','workspace-exec','full-access'];
export const PERMISSION_LABELS = Object.freeze({
  get 'read-only'() { return t('只读'); },
  get 'workspace-write'() { return t.in('权限', '编辑'); },
  get 'workspace-exec'() { return t('编辑与命令'); },
  get 'full-access'() { return t('完全访问'); }
});
export const PERMISSION_DESCRIPTIONS = Object.freeze({
  get 'read-only'() { return t('只查看文件与回答问题，不改代码、不跑命令'); },
  get 'workspace-write'() { return t('可修改当前工作目录内的文件，不运行终端命令'); },
  get 'workspace-exec'() { return t('可改文件并运行测试、构建等本机命令'); },
  get 'full-access'() { return t('可读写当前目录外路径并执行完整本机操作'); }
});
export const WORKTREE_DESCRIPTION = '在独立临时分支副本里改动，不影响当前工作区文件';
export const NEW_RUN_HOST_STORAGE_KEY = 'agysub:new-run-host';
export const HOST_CHOICES = Object.freeze([
  { key: 'workbench', get label() { return t('工作台（独立，不归属宿主）'); }, get note() { return t('不归属任何宿主，仅在工作台与全局列表可见'); } },
  { key: 'antigravity', label: 'Antigravity', get note() { return t('归属 Antigravity，可在桌面客户端与工作台继续'); } },
  { key: 'claude', label: 'Claude Code', get note() { return t('归属 Claude Code，会话列表按 Claude 宿主归类'); } },
  { key: 'codex', label: 'OpenAI Codex', get note() { return t('归属 OpenAI Codex，会话列表按 Codex 宿主归类'); } }
]);
export const hostNote = key => (HOST_CHOICES.find(c => c.key === key) || HOST_CHOICES[0]).note;
export function normalizeHostKind(value) {
  return HOST_CHOICES.some(c => c.key === value) ? value : 'workbench';
}
export function readRememberedHostKind(storage) {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const raw = store?.getItem?.(NEW_RUN_HOST_STORAGE_KEY);
    return raw ? normalizeHostKind(raw) : 'workbench';
  } catch {
    return 'workbench';
  }
}
export function writeRememberedHostKind(hostKind, storage) {
  const next = normalizeHostKind(hostKind);
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    store?.setItem?.(NEW_RUN_HOST_STORAGE_KEY, next);
  } catch {}
  return next;
}
const isLevel = p => typeof p === 'string' && LEVELS.includes(p);
const rank = p => LEVELS.indexOf(p);
const lower = (a,b) => {
  const ra = rank(a), rb = rank(b);
  if (ra < 0 && rb < 0) return 'read-only';
  if (ra < 0) return 'read-only';
  if (rb < 0) return 'read-only';
  return ra <= rb ? a : b;
};
const normalizeCeiling = value => (value == null || value === '' ? 'full-access' : isLevel(value) ? value : 'read-only');

/** Backend options with their enabled state; unknown settings leave every backend selectable. */
export function backendChoices(settings) {
  return FORM_BACKENDS.map(key => ({key, label:BACKEND_LABELS[key], enabled:settings ? settings.platforms?.[key]?.enabled === true : true}));
}

/** Saved default backend if enabled (and detected when probes exist), else first ready/enabled one, else ''. */
export function initialBackendInfo(settings, draft, probes = null) {
  const res = pickBackend({
    requested: draft && FORM_BACKENDS.includes(draft) ? draft : '',
    saved: settings?.global?.defaultBackend,
    platforms: settings?.platforms || null,
    probes,
    requireKnownEnabled: Boolean(settings),
    fallbackToFirstEnabled: true
  });
  const note = res.fallback && res.from && res.backend
    ? t`已临时改用 ${BACKEND_LABELS[res.backend] || res.backend}（${BACKEND_LABELS[res.from] || res.from} 未检测到）· 仅本次`
    : '';
  return { ...res, note };
}

/** Saved default backend if enabled, else the first enabled one, else ''. */
export function initialBackend(settings, draft, probes = null) {
  return initialBackendInfo(settings, draft, probes).backend;
}

/**
 * Describe a backend: saved default model/permission, effective ceiling and
 * the permission levels the user may pick explicitly. Never offers Codex
 * workspace-write or anything above the ceiling.
 */
export function backendProfile(settings, backend) {
  const platform = settings?.platforms?.[backend];
  const known = Boolean(platform);
  const hasGlobalCeiling = settings?.global?.permissionCeiling != null && settings.global.permissionCeiling !== '';
  const globalCeiling = hasGlobalCeiling ? normalizeCeiling(settings.global.permissionCeiling) : 'full-access';
  const ceiling = known
    ? lower(normalizeCeiling(platform.permissionCeiling), globalCeiling)
    : (hasGlobalCeiling ? globalCeiling : null);
  let options = LEVELS.filter(p => !ceiling || rank(p) <= rank(ceiling));
  if (!known) options = options.filter(p => p !== 'full-access');
  if (backend === 'codex') options = options.filter(p => p !== 'workspace-write');
  if (!options.length) options = ['read-only'];
  let savedPermission = known ? (platform.defaultPermission || settings.global?.defaultPermission || null) : null;
  if (savedPermission !== null && !isLevel(savedPermission)) savedPermission = 'read-only';
  if (savedPermission && ceiling) savedPermission = lower(savedPermission, ceiling);
  if (backend === 'codex' && savedPermission === 'workspace-write') savedPermission = 'read-only';
  return {
    known,
    enabled: known ? platform.enabled === true : !settings?.platforms,
    model: known ? platform.defaultModel || '' : '',
    modelOverride: settings ? settings.global?.allowCallerModelOverride !== false : true,
    savedPermission,
    ceiling,
    options
  };
}

/** Prefer requested draft permission (failing safe to read-only if unsupported), else saved backend permission, else read-only. */
export function initialPermission(profile, requested) {
  if (requested) {
    return profile?.options?.includes(requested) ? requested : 'read-only';
  }
  if (profile?.savedPermission && profile?.options?.includes(profile.savedPermission)) return profile.savedPermission;
  return 'read-only';
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const isFocusable = el => (
  !el.hidden &&
  !el.disabled &&
  el.getAttribute?.('aria-hidden') !== 'true' &&
  !(typeof el.tabIndex === 'number' && el.tabIndex < 0) &&
  (!el.closest || !el.closest('[hidden],[aria-hidden="true"],[inert],fieldset[disabled]'))
);

/** Keep Tab / Shift+Tab inside the dialog. Returns true when focus was wrapped. */
export function trapTab(event, container, doc = globalThis.document) {
  if (!event || event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || !container) return false;
  const items = Array.from(container.querySelectorAll(FOCUSABLE)).filter(isFocusable);
  if (!items.length) { event.preventDefault(); return true; }
  const first = items[0], last = items[items.length - 1];
  const active = doc?.activeElement;
  const inside = Boolean(active && active !== container && container.contains(active));
  if (event.shiftKey && (active === first || !inside)) { event.preventDefault(); last.focus(); return true; }
  if (!event.shiftKey && (active === last || !inside)) { event.preventDefault(); first.focus(); return true; }
  return false;
}

/** Escape closes only when plain (no modifiers, not already handled, no IME composition). */
export const isPlainEscape = event => Boolean(
  event &&
  event.key === 'Escape' &&
  !event.defaultPrevented &&
  !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
  !event.isComposing && !event.nativeEvent?.isComposing &&
  event.keyCode !== 229
);

/** Dynamic model suggestions for any backend from live `modelCatalog` with static `MODEL_CATALOG` fallback. */
export function modelOptionsForBackend(catalog, backend) {
  const source = catalog && typeof catalog === 'object' ? catalog : MODEL_CATALOG;
  const entry = source?.[backend] ?? MODEL_CATALOG[backend];
  const models = Array.isArray(entry)
    ? entry
    : Array.isArray(entry?.models)
      ? entry.models
      : Array.isArray(MODEL_CATALOG[backend])
        ? MODEL_CATALOG[backend]
        : [];
  return models
    .filter(m => m && typeof m.id === 'string' && m.id.trim())
    .map(m => ({
      id: m.id.trim(),
      label: typeof m.label === 'string' && m.label.trim() ? m.label.trim() : m.id.trim(),
      efforts: Array.isArray(m.efforts) ? m.efforts.filter(Boolean) : []
    }));
}

/** Available reasoning effort choices for the currently selected or default model. */
export function effortOptionsForModel(catalog, backend, modelId, fallbackModel = '') {
  const list = modelOptionsForBackend(catalog, backend);
  if (!list.length) return [];
  const target = (typeof modelId === 'string' ? modelId.trim() : '') || (typeof fallbackModel === 'string' ? fallbackModel.trim() : '');
  const matched = target ? list.find(m => m.id === target) : list[0];
  return matched?.efforts || [];
}

const TEMP_CWD_RE = /(?:^|[\\/])(?:\.tmp|tmp|temp|var[\\/]folders|private[\\/]tmp)(?:[\\/]|$)|worktree|-batch-[a-z0-9]/i;

/** Whether a path looks like a temporary directory or ephemeral git worktree. */
export function isTempOrWorktreePath(cwd) {
  return typeof cwd === 'string' && TEMP_CWD_RE.test(cwd);
}

/** Deduplicated recent workspace paths from known sessions for quick selection chips. */
export function recentCwdsFromSessions(sessions = [], limit = 6) {
  const out = [];
  const seen = new Set();
  for (const s of sessions || []) {
    const cwd = typeof s?.cwd === 'string' ? s.cwd.trim() : '';
    if (!cwd || seen.has(cwd) || isTempOrWorktreePath(cwd)) continue;
    seen.add(cwd);
    out.push(cwd);
    if (out.length >= limit) break;
  }
  return out;
}
