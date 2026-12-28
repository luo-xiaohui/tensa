import { normalizeVerifyCommands, VERIFICATION_LIMITS as limits } from '../shared/verification-contract.mjs';
import { captureWorkspaceIdentity } from '../shared/verification-process.mjs';
import { executeVerificationCommand } from './verification-executor.mjs';

const timeout = { status: 'timed_out', errorCode: 'verify-timeout' };
const cancellation = { status: 'cancelled', errorCode: 'verify-cancelled' };
const denied = { status: 'permission_denied', errorCode: 'verify-permission-denied' };
const persistence = { status: 'failed', errorCode: 'verify-persistence-failed' };

async function authorizeBefore(authorize, index, signal, remaining) {
  if (!authorize) return;
  const stop = Promise.withResolvers();
  const abort = () => stop.resolve(cancellation);
  const timer = setTimeout(() => stop.resolve(timeout), remaining);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const decision = await Promise.race([authorize(index), stop.promise]);
    if (decision === cancellation || decision === timeout) return decision;
    if (decision === false || decision?.ok === false) {
      const { status, errorCode, reason } = decision;
      return { status: ['permission_denied', 'failed', 'cancelled', 'timed_out'].includes(status)
        ? status : denied.status, errorCode: errorCode ?? denied.errorCode, reason };
    }
  } catch { return denied; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function runVerification({
  commands, cwd, permission, expectedWorkspaceIdentity, signal, authorize,
  onPrepared, onCommandStarted, onCommandFinished, executor = executeVerificationCommand,
  groupTimeoutMs = limits.defaultGroupTimeoutMs, sandboxExecBin, trustedPathDirs, graceMs, killWaitMs
}) {
  const start = performance.now();
  const input = Array.isArray(commands) && commands.length <= limits.maxCommands
    ? commands.map((cmd, i) => {
      if (cmd?.index !== i) return cmd;
      const { index, ...raw } = cmd;
      return raw;
    }) : commands;
  const normalized = normalizeVerifyCommands(input);
  if (!normalized.ok || !normalized.configured || !Number.isSafeInteger(groupTimeoutMs) || groupTimeoutMs <= 0)
    return { status: 'failed', errorCode: 'verify-invalid-input', commands: [], total: 0, passed: 0 };
  const deadline = start + Math.min(groupTimeoutMs, limits.maxGroupTimeoutMs);
  const rows = [];
  let workspace = expectedWorkspaceIdentity, failure;
  async function runOne(cmd) {
    const { index } = cmd;
    if (signal?.aborted) return cancellation;
    if (performance.now() >= deadline) return timeout;
    if (!['full-access', 'workspace-exec'].includes(permission)) return denied;
    try { workspace ??= captureWorkspaceIdentity(cwd); }
    catch { return { ...denied, errorCode: 'verify-workspace-mismatch' }; }
    const rejected = await authorizeBefore(authorize, index, signal, deadline - performance.now());
    if (rejected) return rejected;
    if (signal?.aborted) return cancellation;
    const timeoutMs = Math.min(cmd.timeoutMs, Math.ceil(deadline - performance.now()));
    if (timeoutMs <= 0) return timeout;
    try {
      return await executor({ command: { ...cmd, timeoutMs }, index, timeoutMs, cwd, permission,
        expectedWorkspaceIdentity: workspace, signal, authorize, onPrepared, onCommandStarted, sandboxExecBin,
        trustedPathDirs, graceMs, killWaitMs });
    } catch { return { status: 'failed', errorCode: 'verify-failed' }; }
  }
  for (const cmd of normalized.commands) {
    const { index } = cmd;
    if (failure) {
      rows.push({ index, status: 'skipped' });
      continue;
    }
    const row = { ...await runOne(cmd), index };
    if (row.status === 'passed' && (row.incomplete || row.residualUnconfirmed || row.cleanupFailed))
      Object.assign(row, { status: 'failed', errorCode: 'verify-failed' });
    try { await onCommandFinished?.(index, row); }
    catch { Object.assign(row, persistence); }
    rows.push(row);
    if (row.status !== 'passed') failure = row;
  }
  return {
    status: failure?.status ?? 'passed', errorCode: failure?.errorCode ?? null,
    reason: failure?.reason ?? failure?.errorCode ?? null, failedIndex: failure?.index ?? null,
    total: rows.length, passed: rows.filter(row => row.status === 'passed').length,
    commands: rows, durationMs: Math.round(performance.now() - start),
    executionMode: rows[0].executionMode ?? null,
    truncated: rows.some(row => row.output?.truncated), incomplete: rows.some(row => row.incomplete)
  };
}
