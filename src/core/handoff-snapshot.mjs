import { randomBytes } from 'node:crypto';
import { gitExec } from './worktree-manager.mjs';

const pathOf = record => record.worktree_path || record.worktreePath;
const validOid = hash => typeof hash === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash);

export async function captureRunSnapshot(orch, ctx, { phase, pin = false, includeStats = false } = {}) {
  const manager = orch.worktrees;
  const isolated = Boolean(ctx.worktreePath || ctx.worktreeRecord);
  let record = ctx.worktreeRecord;
  if (isolated) {
    record ??= (await orch.db.call('getSession', { sessionId: ctx.sessionId }))?.worktree;
    if (!record || (ctx.worktreePath && pathOf(record) !== ctx.worktreePath))
      throw Object.assign(new Error('Missing worktree'), { code: 'handoff-worktree-unavailable' });
  } else {
    const { repoRoot, repoCommonDir, baseSha } = await manager.inspectRepo(ctx.effectiveCwd);
    record = { worktreePath: repoRoot, repoCommonDir, baseSha };
  }
  const cwd = pathOf(record);
  const repoCommonDir = record.repo_common_dir || record.repoCommonDir;
  return manager.withRepoLock(repoCommonDir, async () => {
    const seal = isolated && (phase === 'E' || phase === 'V');
    const checkDependencies = seal || Boolean(ctx.targetInitialSnapshotHash);
    const snap = await manager._createSealedSnapshot(record, false, {
      skipIgnoredHash: !seal, checkDependencies, includeStats,
      ...(phase === 'S' && ctx.targetInitialSnapshotHash && { expectedManifestHash: ctx.targetManifestHash })
    });
    const baseTreeHash = (await gitExec(['rev-parse','--verify',snap.baseRef + '^{tree}'], { cwd })).stdout.trim();
    const result = { scope: isolated ? 'worktree' : 'git', phase, hash: snap.snapshotHash,
      snapshotHash: snap.snapshotHash, treeHash: snap.treeHash, baseTreeHash, realIndexTree: snap.realIndexTree,
      hasStagedChanges: snap.hasStagedChanges, hasUniqueStagedChanges: snap.hasUniqueStagedChanges };
    if (checkDependencies) result.sealedEvidence = { cleanupHash: snap.cleanupHash, changedDependencyPaths: snap.changedDependencyPaths };
    if (includeStats) result.files = snap.files;
    if (pin) {
      if (!['S','E','V'].includes(phase)) throw new Error('Invalid snapshot phase');
      const ref = 'refs/tensa-turn/' + randomBytes(12).toString('hex') + '/' + phase;
      const detail = { ref, treeHash: snap.treeHash, repoCommonDir, runId: ctx.runId };
      manager._writeWorktreeOp('turn', 'pin', { sessionId: ctx.sessionId, worktreePath: cwd }, detail);
      await gitExec(['update-ref','--no-deref',ref,snap.treeHash,'0'.repeat(snap.treeHash.length)], { cwd });
      result.pin = detail;
      Object.defineProperty(result.pin, 'manager', { value: manager });
    }
    return result;
  });
}

export async function releaseRunSnapshot(record, pin) {
  if (!pin) return;
  if (!/^refs\/tensa-turn\/[0-9a-f]{24}\/[SEV]$/.test(pin.ref) || !validOid(pin.treeHash))
    throw new Error('Invalid snapshot pin');
  const { manager, repoCommonDir } = pin;
  await manager.withRepoLock(repoCommonDir, () => gitExec(
    ['--git-dir',repoCommonDir,'update-ref','--no-deref','-d',pin.ref,pin.treeHash], { cwd: repoCommonDir }));
}

export async function diffRunSnapshots(record, from, to) {
  if (!validOid(from) || !validOid(to)) throw new Error('Invalid tree OID');
  const diff = async format => (await gitExec(['diff-tree','-r','-M','-z','--no-commit-id','--no-ext-diff',
    '--no-textconv',format,from,to], { cwd: pathOf(record) })).stdout.split('\0');
  const [names, stats] = await Promise.all([diff('--name-status'), diff('--numstat')]);
  const files = [];
  let j = 0;
  for (let i = 0; names[i];) {
    const status = names[i++][0];
    const oldPath = 'RC'.includes(status) ? names[i++] : null;
    const path = names[i++];
    const [, plus, minus, name] = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(stats[j++]);
    if (name ? name !== path : (stats[j++] !== oldPath || stats[j++] !== path))
      throw new Error('Inconsistent Git diff');
    files.push({ path, oldPath, status, additions: Number(plus) || 0, deletions: Number(minus) || 0, binary: plus === '-' });
  }
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}
