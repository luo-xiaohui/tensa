import { captureRunSnapshot, diffRunSnapshots, releaseRunSnapshot } from './handoff-snapshot.mjs';
import { captureSharedWorkspaceState, diffSharedWorkspaceStates } from './handoff-workspace-scan.mjs';
import { attributeChanges } from './handoff-attribution.mjs';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkTree } from './handoff-derive.mjs';
import { gitExec } from './worktree-manager.mjs';

const incomplete = { evidenceState: 'incomplete', reason: 'evidence-incomplete' };

async function unsafeTree(runtimeDir, cwd, ...trees) {
  const index = join(runtimeDir, 'handoff-' + randomBytes(16).toString('hex'));
  try {
    for (const tree of new Set(trees)) await checkTree(cwd, tree, { GIT_INDEX_FILE: index });
    return false;
  } catch (error) {
    if (error.code === 'handoff-derive-failed') return true;
    throw error;
  } finally {
    for (const file of [index, index + '.lock']) rmSync(file, { force: true });
  }
}

async function worktreeEvidence(runtimeDir, ctx, start, end, after, events) {
  const cwd = ctx.worktreePath;
  const handoff = after ?? end;
  const base = start.baseTreeHash;
  if (!handoff.treeHash || end.baseTreeHash !== base || handoff.baseTreeHash !== base) return incomplete;
  const diff = (from,to) => from === to ? [] : diffRunSnapshots(ctx, from, to);
  const [previousChanges, currentTurnChanges, cumulativeChanges, verificationChanges] = await Promise.all([
    diff(base,start.treeHash), diff(start.treeHash,end.treeHash), diff(base,end.treeHash), diff(end.treeHash,handoff.treeHash)
  ]);
  const remaining = new Set(cumulativeChanges.flatMap(f => [f.path,f.oldPath]));
  const restoredToBaseline = previousChanges.filter(f => !remaining.has(f.path) && (!f.oldPath || !remaining.has(f.oldPath)));
  const hazard = await unsafeTree(runtimeDir, cwd, base, handoff.treeHash);
  const { toolHints } = attributeChanges({ cwd: ctx.effectiveCwd, root: cwd, events, changes: currentTurnChanges });
  return { scope: 'worktree', evidenceState: 'complete', hazard, sealedEvidence: handoff.sealedEvidence,
    snapshot: { baseTreeHash: base, startTreeHash: start.treeHash, endTreeHash: end.treeHash,
      startSnapshotHash: start.snapshotHash, endSnapshotHash: end.snapshotHash,
      afterTreeHash: after?.treeHash, treeHash: handoff.treeHash, snapshotHash: handoff.snapshotHash,
      hasUniqueStagedChanges: handoff.hasUniqueStagedChanges, hasStagedChanges: handoff.hasStagedChanges },
    changes: { changeScope: 'worktree_isolated', coverage: 'complete', previousChanges, currentTurnChanges,
      cumulativeChanges, verificationChanges, restoredToBaseline, toolHints } };
}

export function handoffLifecycle(orch, ctx) {
  let start, end;
  const cwd = ctx.effectiveCwd;
  const capture = phase => (ctx.worktreePath ? captureRunSnapshot(orch, ctx, { phase, pin: true })
    : captureSharedWorkspaceState(cwd)).catch(() => null);
  return {
    async start() {
      if (!ctx.worktreePath) {
        // Remember overlaps on both entries: a shorter concurrent writer can finish before our E scan.
        const entry = orch.activeRuns.get(ctx.runId);
        const writer = run => run.permission !== 'read-only' || run.backend === 'gemini-desktop';
        const others = new Set([...orch.activeRuns.values()].filter(run => run.slotAcquired));
        for (const run of orch.unconfirmedRunsMeta.values()) others.add(run);
        for (const other of others) {
          if (other === entry || other.worktreePath) continue;
          if (!orch._pathsOverlap(entry.sourceRepo?.repoRoot || cwd, other.sourceRepo?.repoRoot || other.effectiveCwd)) continue;
          if (writer(other)) entry.handoffConflict = true;
          if (writer(entry)) other.handoffConflict = true;
        }
      }
      start = await capture('S');
      if (ctx.targetInitialSnapshotHash && (typeof ctx.targetManifestHash !== 'string' ||
          start?.snapshotHash !== ctx.targetInitialSnapshotHash ||
          start.sealedEvidence?.changedDependencyPaths?.length !== 0))
        throw Object.assign(new Error('Derived workspace changed before launch'), { code: 'handoff-snapshot-drifted' });
    },
    async agentEnd() {
      end = await capture('E');
      return ctx.worktreePath ? end : undefined;
    },
    async finish(result, unconfirmed) {
      if (!start || !end || unconfirmed) return incomplete;
      try {
        const events = [...(orch.eventBus.runItems?.get(ctx.runId)?.values() ?? [])];
        if (ctx.worktreePath) {
          if (result?.verification && !result.afterSnapshot && result.verification.status !== 'permission_denied')
            return incomplete;
          return await worktreeEvidence(orch.paths.runtimeDir, ctx, start, end, result?.afterSnapshot, events);
        }
        const diff = diffSharedWorkspaceStates(start, end);
        const root = start.scope === 'git'
          ? (await gitExec(['rev-parse','--show-toplevel'], { cwd })).stdout.trim() : cwd;
        const conflict = orch.activeRuns.get(ctx.runId)?.handoffConflict;
        return { scope: start.scope, evidenceState: diff.coverage === 'complete' ? 'complete' : 'partial',
          changes: { changeScope: 'shared_workspace', coverage: diff.coverage,
            ...attributeChanges({ cwd, root, events, ...diff, conflict }) } };
      } catch { return incomplete; }
    },
    async release() {
      const pins = [start?.pin, end?.pin].filter(Boolean);
      start = end = null;
      await Promise.allSettled(pins.map(pin => releaseRunSnapshot(ctx, pin)));
    }
  };
}
