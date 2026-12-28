import { verifyWorkspaceIdentity } from '../shared/verification-process.mjs';
import { toVerificationOutcome } from '../shared/verification-contract.mjs';
import { assertLiveLaunchPolicy } from './orchestrator-start.mjs';
import { captureSnapshot } from './verification-snapshot.mjs';
import { runVerification } from './verification-runner.mjs';

export function enterVerification(entry) {
  // Never signal adapter listeners after the agent has returned (notably Gemini AX).
  const previous = entry.abortController.signal;
  entry.abortController = new AbortController();
  if (previous.aborted) entry.abortController.abort(previous.reason);
  entry.executionPhase = 'verifying';
  entry.steerHandle = null;
  entry.abortFn = null;
  entry.cleanupConfirmed = false;
  entry.pid = entry.pgid = 0;
}

export async function verifyAgentResult(orch, ctx, entry, plan, workspace, agent, options = {}) {
  // Support both the existing positional caller and the handoff options object.
  if (plan === undefined) {
    options = entry;
    ({ entry, plan, workspace, agent } = options);
  }
  let afterSnapshot = null;
  const { runId, effectiveCwd: cwd, permission } = ctx;
  const { signal } = entry.abortController;
  const authorize = () => {
    const settings = orch.settingsStore.get();
    if (!settings?.platforms?.[ctx.backend]) return false;
    assertLiveLaunchPolicy(ctx, settings);
    return verifyWorkspaceIdentity(cwd, workspace) ? true :
      { ok: false, errorCode: 'verify-workspace-mismatch' };
  };
  const persist = async (method, params) => {
    const receipt = await orch.db.call(method, { runId, ...params });
    if (receipt?.ok !== true) throw new Error('Verification write not acknowledged');
  };
  let verification;
  try {
    await persist('beginVerification', { agentFinalText: agent.finalText || '' });
    orch.eventBus.emitStatusLine(runId, '正在验证改动', 'verifying');
    let allowed = false;
    try { allowed = ['workspace-exec','full-access'].includes(permission) && authorize() === true; } catch {}
    const before = allowed ? (options.beforeSnapshot ?? await captureSnapshot(orch, ctx))
      : { hash: null, scope: ctx.worktreePath ? 'worktree' : null };
    const beforeHash = before.hash ?? before.snapshotHash ?? null;
    const snapshot = { scope: before.scope, beforeHash, afterHash: null, changedDuringVerify: false };
    await persist('recordVerificationSnapshot', { snapshot });
    verification = await runVerification({
      commands: plan.commands, cwd, permission, signal, expectedWorkspaceIdentity: workspace, authorize,
      async onPrepared(index, identity) {
        entry.pid = identity.pid;
        entry.pgid = identity.pgid;
        await persist('recordVerificationCommand', { index, identity });
      },
      async onCommandFinished(index, result) {
        await persist('recordVerificationCommand', { index, result });
      }
    });
    if (allowed && verifyWorkspaceIdentity(cwd, workspace)) {
      afterSnapshot = await captureSnapshot(orch, ctx, 'V');
      snapshot.afterHash = afterSnapshot.hash;
      snapshot.changedDuringVerify = Boolean(beforeHash && snapshot.afterHash && beforeHash !== snapshot.afterHash);
    }
    verification.snapshot = snapshot;
    if (signal.aborted && verification.status === 'passed') {
      Object.assign(verification, { status: 'cancelled', reason: 'verify-cancelled', errorCode: 'verify-cancelled' });
    }
  } catch {
    verification = { status: 'failed', errorCode: 'verify-persistence-failed', total: plan.commands.length, incomplete: true };
  }
  if (verification.errorCode === 'verify-persistence-failed') verification.incomplete = true;
  const { runStatus, errorCode } = toVerificationOutcome({ agentStatus: 'completed', verification });
  const { commands, ...summary } = verification;
  const isolated = commands?.some(c => c.residualUnconfirmed);
  if (runStatus !== 'completed') entry.holdQueue = true;
  return { ...agent, afterSnapshot, agentStatus: 'completed', verification: summary, status: isolated ? 'cancel_unconfirmed' : runStatus,
    errorCode, errorMessage: errorCode };
}
