import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const put = (cwd, file, data) => writeFileSync(join(cwd,file), data);
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'m2-a-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root,'项目 space');
  mkdirSync(repo);
  const manager = new WorktreeManager(getDataPaths(join(root,'data')));
  const run = (...args) => git(repo,...args);
  run('init','-qb','main');
  run('config','user.email','test@example.invalid');
  run('config','user.name','Tester');
  for (const file of ['a','del','old','script','user']) put(repo,file,file + '\n');
  run('add','.');
  run('commit','-qm','base');
  const create = options => manager.createWorktree({ sessionId:'source', backend:'codex', sourceCwd:repo, worktreeBase:'head', ...options });
  const derive = async (src, id = 'target', hooks, extra) => {
    const snap = await manager.computeSealedTree(src);
    return manager.deriveWorktree({ sourceRecord:src, sourceSessionId:src.sessionId, sourceRunId:'run-'+src.sessionId,
      sourceCwd:src.sourceCwd, backend:'claude', runId:'run-'+id, sessionId:id,
      expectedSnapshotHash:snap.snapshotHash, sealedEvidence:snap, ...extra }, hooks);
  };
  return { repo, manager, run, create, derive };
}

test('A01 HEAD materializes exactly including binary, rename, deletion and mode', async t => {
  const { manager, create, derive } = fixture(t);
  const source = await create();
  const cwd = source.worktreePath;
  put(cwd,'a','changed');
  put(cwd,'new','added');
  put(cwd,'bin',Buffer.from([0,255]));
  chmodSync(join(cwd,'script'),0o755);
  renameSync(join(cwd,'old'),join(cwd,'renamed'));
  rmSync(join(cwd,'del'));
  const { worktreeRecord: target, origin } = await derive(source);
  const path = target.worktreePath;
  for (const file of ['a','new','bin','renamed']) assert.deepEqual(readFileSync(join(path,file)),readFileSync(join(cwd,file)));
  for (const file of ['del','old']) assert.equal(existsSync(join(path,file)),false);
  assert.ok(statSync(join(path,'script')).mode & 0o111);
  const snap = await manager.computeSealedTree(target);
  assert.equal(snap.treeHash,origin.inheritedTreeHash);
  assert.equal(origin.originalBaseTreeHash,git(cwd,'rev-parse','HEAD^{tree}'));
  assert.equal(target.snapshotRef,'');
  assert.equal(git(path,'diff','--cached','--name-only'),'');
  assert.equal(snap.hasStagedChanges,false);
});

for (const id of ['A02','A03','A04','A05/H09']) test(id + ' preserves B through apply', async t => {
  const { repo, manager, run, create, derive } = fixture(t);
  const user = id === 'A03' ? 'untracked' : 'user';
  put(repo,user,'U\n');
  const hash = run('hash-object',user);
  const source = await create({ worktreeBase:'snapshot', includeUntracked:id === 'A03' ? [user] : [] });
  const base = source.snapshotRef.slice(5);
  assert.equal(base,run('rev-parse','refs/tensa-init/source'));
  put(source.worktreePath,'a','H\n');
  const h = await manager.computeSealedTree(source);
  let { worktreeRecord: target, origin } = await derive(source);
  assert.equal(origin.originalBaseTreeHash,base);
  assert.equal(origin.inheritedTreeHash,h.treeHash);
  assert.equal(git(target.worktreePath,'hash-object',user),hash);
  if (id === 'A04') {
    put(target.worktreePath,'round','1');
    await manager.createSealedSnapshot(target);
    put(target.worktreePath,'round','2');
    target = (await derive(target,'chain')).worktreeRecord;
    assert.equal(target.snapshotRef,source.snapshotRef);
  }
  if (id === 'A05/H09') {
    await manager.cleanupWorktree(source,{ force:true, expectedSnapshotHash:h.snapshotHash, expectedCleanupHash:h.cleanupHash });
    assert.equal(existsSync(source.worktreePath),false);
    assert.equal(run('for-each-ref','refs/tensa-init/source','refs/heads/tensa/source'),'');
    run('gc','--prune=now');
    assert.equal(run('rev-parse','refs/tensa-init/target'),base);
  }
  put(target.worktreePath,'more','T\n');
  const final = await manager.createSealedSnapshot(target);
  const expected = id === 'A04' ? ['a','more','round'] : ['a','more'];
  assert.deepEqual(final.files.map(f => f.path),expected);
  assert.equal(final.baseRef,base);
  const state = await manager.inspectSourceState(repo);
  const result = await manager.applyWorktreeSnapshot(target,{ expectedSnapshotHash:final.snapshotHash,
    expectedTargetHead:state.targetHead, expectedTargetRef:state.targetRef, allowDirtyNonOverlapping:true });
  assert.equal(result.outcome,'applied');
  assert.equal(run('hash-object',user),hash);
  for (const file of expected) assert.deepEqual(readFileSync(join(repo,file)),readFileSync(join(target.worktreePath,file)));
  t.diagnostic('B=' + base + ' H=' + h.treeHash + ' T=' + final.treeHash);
});
