import { redactText } from './redact.mjs';

export const VERIFICATION_FRESHNESS = Object.freeze(['current', 'stale', 'unknown']);

export function requiresVerificationV1(method, params) {
  if (method === 'subagent_run') return params?.verifyCommands !== undefined;
  if (method === 'subagent_read') return params?.section === 'verify';
  if (method === 'panel.read') return params?.method === 'runs.verify';
  return method === 'ui.rpc' && (params?.method === 'runs.verify' ||
    (params?.method === 'runs.start' && params.params?.verifyCommands !== undefined));
}

export const VERIFICATION_VERSION = 1;
export const VERIFICATION_LIMITS = Object.freeze({
  maxCommands: 8, maxArgvItems: 64, maxArgChars: 4096, maxCommandArgvBytes: 32768,
  maxLabelChars: 120, defaultTimeoutMs: 120_000, minTimeoutMs: 1_000,
  maxTimeoutMs: 600_000, defaultGroupTimeoutMs: 900_000, maxGroupTimeoutMs: 900_000,
  headChars: 4096, tailChars: 12288, totalCommandChars: 16384, streamReadMaxBytes: 1_048_576
});
export const VERIFICATION_STATUSES = Object.freeze([
  'planned', 'running', 'passed', 'failed', 'timed_out', 'permission_denied', 'cancelled', 'skipped'
]);
export const VERIFICATION_ERROR_CODES = Object.freeze([
  'verify-invalid-input', 'verify-unsupported-operation', 'verify-permission-denied',
  'verify-failed', 'verify-timeout', 'sandbox-unavailable', 'verify-workspace-mismatch',
  'verify-persistence-failed', 'verify-cancelled', 'verify-backend-incompatible'
]);
export const VERIFICATION_EVENT_PREFIX = 'tensa:verify:v1:';
export const VERIFICATION_SUMMARY_EVENT_ID = VERIFICATION_EVENT_PREFIX + 'summary';
export const verificationCommandEventId = index => VERIFICATION_EVENT_PREFIX + 'cmd:' + index;
const reserved = new Set(['verification_command', 'verification_summary', 'verify_command', 'verify_summary']);
export function isVerificationEvent(event) {
  const id = typeof event === 'string' ? event : event?.id;
  return (typeof id === 'string' && id.startsWith(VERIFICATION_EVENT_PREFIX))
    || reserved.has(event?.type) || reserved.has(event?.kind);
}

const L = VERIFICATION_LIMITS;
const invalid = reason => ({ ok: false, errorCode: 'verify-invalid-input', reason });
export function normalizeVerifyCommands(input) {
  if (input === undefined) return { ok: true, configured: false, commands: [], digestPayload: null };
  if (!Array.isArray(input) || !input.length || input.length > L.maxCommands) return invalid('commands');
  const commands = [];
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(item, 'argv')
      || Reflect.ownKeys(item).some(key => !['argv', 'timeoutMs', 'label'].includes(key))) return invalid('command');
    const { argv, timeoutMs = L.defaultTimeoutMs, label = '' } = item;
    if (!Array.isArray(argv) || !argv.length || argv.length > L.maxArgvItems) return invalid('argv');
    let bytes = 0;
    for (const arg of argv) {
      if (typeof arg !== 'string' || !arg || arg.length > L.maxArgChars || arg.includes('\0')
        || !arg.isWellFormed()) return invalid('argument');
      bytes += Buffer.byteLength(arg);
    }
    if (bytes > L.maxCommandArgvBytes) return invalid('argv-bytes');
    if (!Number.isInteger(timeoutMs) || timeoutMs < L.minTimeoutMs || timeoutMs > L.maxTimeoutMs)
      return invalid('timeoutMs');
    if (typeof label !== 'string' || label.length > L.maxLabelChars || /\p{Cc}/u.test(label)
      || !label.isWellFormed()) return invalid('label');
    commands.push({ index: commands.length, argv: [...argv], timeoutMs, label });
  }
  return { ok: true, configured: true, commands, digestPayload: JSON.stringify(commands) };
}

export function validateVerificationOperation({ operation, verifyCommands }) {
  if (verifyCommands !== undefined && operation !== undefined && operation !== 'run')
    return { ok: false, errorCode: 'verify-unsupported-operation' };
  return { ok: true };
}

export function formatCommandPreview(argv, maxChars = 160) {
  const preview = redactText(argv.map(arg => /^[\w./:+@-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(' '))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
  if (maxChars <= 0) return '';
  return preview.length <= maxChars ? preview : preview.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// Only machine-readable reasons cross the public boundary.
const tag = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
export function toVerificationSummary(record) {
  if (!record) return null;
  const rows = record.commands ?? [];
  const summary = {
    status: VERIFICATION_STATUSES.includes(record.status) ? record.status : 'failed',
    total: count(record.total) ?? rows.length,
    passed: count(record.passed) ?? rows.filter(row => row.status === 'passed').length,
    failedIndex: count(record.failedIndex) ?? rows.find(row =>
      ['failed', 'permission_denied', 'cancelled', 'timed_out'].includes(row.status))?.index ?? null,
    reason: tag(record.reason) ?? tag(record.errorCode), durationMs: count(record.durationMs) ?? 0,
    executionMode: tag(record.executionMode)
  };
  summary.failedIndex = count(summary.failedIndex);
  if ('freshness' in record) summary.freshness = VERIFICATION_FRESHNESS.includes(record.freshness) ? record.freshness : 'unknown';
  if ('freshnessReason' in record) summary.freshnessReason = tag(record.freshnessReason);
  for (const key of ['truncated', 'incomplete']) if (key in record) summary[key] = record[key] === true;
  return summary;
}

export function toVerificationOutcome({ agentStatus, verification }) {
  if (agentStatus !== 'completed' || !verification || verification.status === 'passed')
    return { runStatus: agentStatus, agentStatus, errorCode: null, retrySafe: false };
  const { status, errorCode } = verification;
  const fallback = { timed_out: 'verify-timeout', permission_denied: 'verify-permission-denied',
    cancelled: 'verify-cancelled' };
  return { runStatus: status === 'cancelled' ? 'cancelled' : 'failed', agentStatus,
    errorCode: VERIFICATION_ERROR_CODES.includes(errorCode) ? errorCode : fallback[status] ?? 'verify-failed',
    retrySafe: false };
}
