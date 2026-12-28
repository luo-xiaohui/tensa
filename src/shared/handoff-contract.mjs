import { isVerificationEvent } from './verification-contract.mjs';

export const HANDOFF_VERSION = 1;
export const HANDOFF_EVENT_PREFIX = 'tensa:handoff:v1:';
export const HANDOFF_SUMMARY_EVENT_ID = HANDOFF_EVENT_PREFIX + 'summary';
export const HANDOFF_ORIGIN_EVENT_ID = HANDOFF_EVENT_PREFIX + 'origin';
export const HANDOFF_SNAPSHOT_EVENT_ID = HANDOFF_EVENT_PREFIX + 'snapshot';
export const handoffChangesEventId = (page = 0) => HANDOFF_EVENT_PREFIX + 'changes:' + page;
export const HANDOFF_EVENT_TYPES = Object.freeze([
  'handoff_summary', 'handoff_changes', 'handoff_origin', 'handoff_snapshot', 'handoff_lineage'
]);
export const HANDOFF_LIMITS = Object.freeze({
  maxSummaryChars: 12000, defaultReadLimit: 4000, maxReadLimit: 16384, maxCompletedTurns: 5,
  maxChangesPerPage: 200, maxScanFiles: 5000, maxScanBytes: 32 * 1024 * 1024
});
export const HANDOFF_ERROR_CODES = Object.freeze([
  'handoff-backend-incompatible', 'handoff-invalid-params', 'handoff-param-conflict',
  'handoff-worktree-unsupported', 'handoff-source-busy', 'handoff-source-unconfirmed',
  'handoff-worktree-unavailable', 'handoff-snapshot-drifted', 'worktree-unique-staged-changes',
  'worktree-cwd-missing', 'handoff-evidence-incomplete', 'handoff-derive-failed'
]);

export function isHandoffEvent(event) {
  return [event, event?.id, event?.itemId].some(id => typeof id === 'string' && id.startsWith(HANDOFF_EVENT_PREFIX))
    || HANDOFF_EVENT_TYPES.includes(event?.type) || HANDOFF_EVENT_TYPES.includes(event?.kind);
}
export const isReservedSystemEvent = event => isVerificationEvent(event) || isHandoffEvent(event);

const derived = p => p?.worktreeFromSessionId !== undefined || p?.worktreeFromRunId !== undefined;
export function requiresHandoffV1(method, params) {
  if (method === 'subagent_read') return params?.section === 'handoff';
  if (method === 'subagent_run') return derived(params);
  if (method !== 'panel.read' && method !== 'ui.rpc') return false;
  return params?.method === 'runs.handoff'
    || (params?.method === 'sessions.handoffSummary' && (Boolean(params.params?.runId) || params.params?.mode === 'handoff'))
    || (method === 'ui.rpc' && params?.method === 'runs.start' &&
      (derived(params.params) || params.params?.handoffSourceRunId !== undefined));
}

const hash = value => typeof value === 'string' && /^[a-f0-9]{12,64}$/i.test(value);
const validId = id => typeof id === 'string' && !/^(?:native|nativerun):/i.test(id) && /^[^\s\p{Cc}]+$/u.test(id);
export function inferModelFamily(backend, model = '') {
  switch (backend) {
    case 'codex': return 'openai';
    case 'claude': return 'anthropic';
    case 'gemini-desktop': return 'google';
    case 'agy': return /claude/i.test(model) ? 'anthropic' : /gemini/i.test(model) ? 'google' : '';
    default: return '';
  }
}

export const DERIVATION_BACKENDS = Object.freeze(['claude', 'codex', 'agy']);
export const supportsWorktreeDerivation = backend => DERIVATION_BACKENDS.includes(backend);
export function validateHandoffOperation(p) {
  if (!derived(p)) return { ok: true, isDerived: false };
  const invalid = { ok: false, errorCode: 'handoff-invalid-params' };
  if ((p.operation !== undefined && p.operation !== 'run') || !validId(p.worktreeFromSessionId)
    || !validId(p.worktreeFromRunId) || !hash(p.expectedSnapshotHash)) return invalid;
  if (p.worktree !== true || p.sessionId !== undefined || p.worktreeBase !== undefined || p.includeUntracked !== undefined)
    return { ok: false, errorCode: 'handoff-param-conflict' };
  if (p.backend === 'gemini-desktop') return { ok: false, errorCode: 'handoff-worktree-unsupported' };
  return supportsWorktreeDerivation(p.backend) ? { ok: true, isDerived: true } : invalid;
}

const enums = {
  section: ['handoff'],
  mode: ['handoff', 'quota', 'context'],
  backend: [...DERIVATION_BACKENDS, 'gemini-desktop'],
  scope: ['worktree', 'git', 'non-git'],
  changeScope: ['worktree_isolated', 'shared_workspace', 'unknown'],
  coverage: ['complete', 'partial', 'unknown', 'unavailable'],
  freshness: ['current', 'stale', 'unknown'],
  evidenceState: ['complete', 'partial', 'incomplete', 'missing', 'unavailable'],
  status: [
    'completed', 'failed', 'cancelled', 'interrupted', 'paused_quota', 'cancel_unconfirmed',
    'input_required', 'auth_required', 'starting', 'cancelling', 'running', 'queued', 'planned', 'passed', 'skipped', 'timed_out', 'permission_denied'
  ],
  agentStatus: ['completed', 'failed', 'cancelled', 'interrupted', 'paused_quota', 'cancel_unconfirmed', 'running', 'queued'],
  worktreeStatus: ['applied', 'active', 'merged', 'cleaned', 'missing'],
  errorCode: HANDOFF_ERROR_CODES,
  baseMode: ['head', 'snapshot']
};
function publicFields(pkg) {
  const out = {};
  if (pkg?.version === HANDOFF_VERSION) out.version = HANDOFF_VERSION;
  for (const [key, allowed] of Object.entries(enums)) if (allowed.includes(pkg?.[key])) out[key] = pkg[key];
  for (const key of ['sessionId','runId','sourceSessionId','sourceRunId','targetSessionId','targetRunId']) {
    const value = pkg?.[key];
    if (validId(value) && /^[a-z0-9][a-z0-9_.-]{0,255}$/i.test(value)) out[key] = value;
  }
  for (const key of ['snapshotHash','expectedSnapshotHash','sourceSnapshotHash','inheritedTreeHash','originalBaseTreeHash',
    'targetInitialSnapshotHash','treeHash','baseTreeHash','startTreeHash','endTreeHash','afterTreeHash','baseSha']) {
    if (hash(pkg?.[key])) out[key] = pkg[key];
  }
  for (const key of ['found','configured','truncated','incomplete','canDerive','canInheritWorktree','canStartWritable',
    'worktree','hasWorktree','hasImages','requiresOriginal','originalPromptIntact','mixedOwnership','hasStagedChanges',
    'hasUniqueStagedChanges','changedDuringVerify']) {
    if (typeof pkg?.[key] === 'boolean') out[key] = pkg[key];
  }
  for (const key of ['turn','offset','limit','totalChars','nextOffset','changeCount','fileCount','changedFileCount',
    'untrackedFileCount','ignoredFileCount','warningCount','additions','deletions','completedTurns','page','pageCount',
    'passed','total','failedIndex']) {
    if (Number.isSafeInteger(pkg?.[key]) && pkg[key] >= 0) out[key] = pkg[key];
  }
  if (pkg?.changeCount === null) out.changeCount = null;
  if (pkg?.nextOffset === null) out.nextOffset = null;
  if (pkg?.failedIndex === null) out.failedIndex = null;
  if (Array.isArray(pkg?.reasonCodes)) {
    out.reasonCodes = pkg.reasonCodes.filter(c => typeof c === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(c)).slice(0, 16);
  }
  return out;
}

const SEG = String.raw`(?:\\ |[^\s\r\n<>"'\x60,;:，。；：！？、（）()[\]{}【】「」『』《》“”‘’])`;
const UNQUOTED_BODY = SEG + '*';
const PATH_PREFIX = String.raw`(?:file:\/\/\/|~\/|\/(?:Users|home|private|tmp|var|Volumes|opt|Applications|Library|System|etc|usr|root|mnt|srv)\/|\b[A-Za-z]:[\\/]|(?<![\w:./])\/(?=[^\s/]+\/))`;
const QUOTE_PAIR_RES = [
  ['"', '"'], ["'", "'"], ['`', '`'],
  ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['【', '】'], ['《', '》'], ['（', '）']
].map(([open, close]) => {
  const body = open === '"' || open === "'"
    ? '(?:\\\\.|[^\\\\\\r\\n' + close + '])+'
    : '[^\\r\\n' + close + ']+';
  return [open, close, new RegExp(open + '((?:file:\\/\\/\\/|~?\\/|[A-Za-z]:[\\\\/])' + body + ')' + close, 'g')];
});
const URL_TOKEN = String.raw`(https?:\/\/[^\s<>"'\x60，。；！？]+)`;
const UNQUOTED_PATH_RE = new RegExp(URL_TOKEN + '|' + PATH_PREFIX + UNQUOTED_BODY, 'g');
const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function toPublicHandoffPackage(pkg) {
  if (!pkg) return null;
  const out = publicFields(pkg);
  for (const key of ['source','origin','snapshot','changes','verification','continuation','stats']) {
    if (pkg[key] && typeof pkg[key] === 'object') out[key] = publicFields(pkg[key]);
  }
  if (typeof pkg.text === 'string') {
    out.text = maskHandoffPaths(pkg.text).slice(0, HANDOFF_LIMITS.maxReadLimit).replace(/[\uD800-\uDBFF]$/, '');
  }
  return out;
}

export const normalizeLineBreaks = value => value.replace(/\r\n?|\u2028|\u2029/g, '\n');

export function quoteForFollowUp(value) {
  return normalizeLineBreaks(value).split('\n').map(line => line ? '> ' + line : '>').join('\n');
}

// Old clients prefixed only LF-delimited lines. Strip the entire old line
// before normalizing embedded CR or Unicode breaks into separate lines.
export function userInstruction(value) {
  if (typeof value !== 'string') return '';
  const stripQuotes = text => text.split('\n').filter(line => !/^[ \t]*>/.test(line)).join('\n');
  const text = stripQuotes(normalizeLineBreaks(stripQuotes(value))).trim();
  // Only recognize generated envelopes, never an isolated keyword in a task.
  if (/^(?:请核对以下进度和文件归属，再继续未完成的工作。|请接手以下任务，先核对当前文件和进度，再继续未完成的部分。)\n+原目标\n/.test(text)
      || /^原目标\n[\s\S]*\n已完成轮次的关键结论（最近五轮，仅供核对）\n/.test(text)
      || /^请严格只读盲审，禁止修改文件。请从磁盘独立核验目标与实际实现。\n+复核范围为/.test(text)) return '';
  return text;
}

// Mask before clipping or paging. String.length counts UTF-16 code units, like the cursor.
export function maskHandoffPaths(text, roots = []) {
  const mask = path => '•'.repeat(path.length);
  for (const [open, close, re] of QUOTE_PAIR_RES) {
    text = text.replace(re, (_, path) => open + mask(path) + close);
  }
  // Prefer known roots (including literal spaces), consuming their tails in
  // the same pass. A prefix-only match must not leave the rest of a path visible.
  const known = [...new Set(roots)].filter(p => p && p !== '/').sort((a,b) => b.length - a.length)
    .map(p => escapeRegExp(p).replace(/ /g, '(?:\\\\ | )'));
  const pattern = known.length
    ? new RegExp(URL_TOKEN + '|(?:(?:file://)?(?:' + known.join('|') + ')|' + PATH_PREFIX + ')' + UNQUOTED_BODY, 'g')
    : UNQUOTED_PATH_RE;
  return text.replace(pattern, (path, url) => url || mask(path));
}
