import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorktreeManager, worktreeRoots } from '../src/core/worktree-manager.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'m2-derive-')));
  t.after(() => rmSync(root,{ recursive:true, force:true }));
  const repo = join(root,'项目 space'), sourceCwd = join(repo,'中文 子目录');
  mkdirSync(sourceCwd,{ recursive:true });
  const manager = new WorktreeManager(getDataPaths(join(root,'data')));
  const git = (...args) => execFileSync('git',args,{ cwd:repo, encoding:'utf8' }).trim();
  git('init','-qb','main');
  writeFileSync(join(sourceCwd,'file'),'hello');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=t@example.com','commit','-qm','base');
  writeFileSync(join(repo,'dep'),'dependency');
  const sourceRecord = await manager.createWorktree({ sessionId:'src', backend:'codex', sourceCwd, worktreeBase:'head',
    includeUntracked:[], copyDependencies:['dep'] });
  writeFileSync(join(sourceRecord.effectiveCwd,'file'),'changed');
  const snap = await manager.computeSealedTree(sourceRecord);
  const options = { sourceRecord, sourceCwd, sourceSessionId:'src', sourceRunId:'r1', sessionId:'target',
    runId:'r2', backend:'claude', expectedSnapshotHash:snap.snapshotHash };
  const target = join(manager.paths.worktreesDir,'target');
  return { options, git, manager, target, sourceRecord };
}

test('A06 agy root, DB record, subdirectory and copied dependency', async t => {
  const { options, manager, sourceRecord, git } = await fixture(t);
  const row = Object.fromEntries(Object.entries(sourceRecord).filter(([key]) => !['copiedDependencies','repoRoot'].includes(key))
    .map(([key,val]) => [key.replace(/[A-Z]/g,c => '_' + c.toLowerCase()),val]));
  const { worktreeRecord: target } = await manager.deriveWorktree({ ...options, sourceRecord:row, backend:'agy' });
  const roots = worktreeRoots(manager.paths);
  assert.equal(target.worktreePath, join(roots.agy.startsWith(manager.paths.root) ? roots.alternate : roots.agy,'target'));
  assert.equal(target.effectiveCwd,join(target.worktreePath,'中文 子目录'));
  assert.equal(readFileSync(join(target.worktreePath,'dep'),'utf8'),'dependency');
  assert.deepEqual(target.copiedDependencies,['dep']);
  assert.equal(git('-C',target.worktreePath,'diff','--cached','--name-only'),'');
  const snap = await manager.computeSealedTree(target);
  assert.equal(snap.hasStagedChanges,false);
  assert.deepEqual(snap.files.map(f => f.path),['中文 子目录/file']);
  assert.equal(manager.readWorktreeOps('target').at(-1).phase,'completed');
});

for (const mode of ['missing cwd','reseal','accept','lost receipt','existing pin','existing directory','busy','dedup']) {
  test('A07 ' + mode, { timeout:15000 }, async t => {
    const { options, manager, target, git, sourceRecord } = await fixture(t);
    if (mode === 'missing cwd') {
      options.sourceCwd = join(sourceRecord.repoRoot,'empty');
      mkdirSync(options.sourceCwd);
    }
    if (mode === 'existing pin') git('update-ref','refs/tensa-init/target','HEAD');
    if (mode === 'existing directory') mkdirSync(target);
    if (mode === 'reseal') {
      const compute = manager._computeSealedTree.bind(manager);
      t.mock.method(manager,'_computeSealedTree',async (row,...args) => {
        if (row.sessionId === 'target') writeFileSync(join(target,'extra'),'drift');
        return compute(row,...args);
      });
    }
    const refs = git('show-ref'), registrations = git('worktree','list','--porcelain');
    let queried = false;
    const pending = manager.deriveWorktree(options,{
      async assertSourceIdle() {
        assert.equal(manager.repoLocks.size,1);
        if (mode === 'busy') throw Object.assign(new Error('busy'),{ code:'handoff-source-busy' });
      },
      async accept(row,origin) {
        assert.equal(row.worktreePath,target);
        assert.equal(origin.sourceSnapshotHash,options.expectedSnapshotHash);
        if (mode === 'dedup') return { deduplicated:true, response:{ sessionId:'another', runId:'other' } };
        throw new Error('receipt unavailable');
      },
      async lookupAccepted(runId) {
        assert.equal(runId,'r2');
        queried = true;
        return mode === 'lost receipt' ? { runId } : null;
      }
    });
    if (mode === 'lost receipt') {
      const result = await pending;
      assert.equal(result.accept.runId,'r2');
      assert.ok(existsSync(target));
      assert.equal(git('rev-parse','refs/tensa-init/target'),result.origin.originalBaseTreeHash);
    } else {
      if (mode === 'dedup') assert.equal((await pending).deduplicated,true);
      else await assert.rejects(pending,{ code:mode === 'missing cwd' ? 'worktree-cwd-missing' :
        mode === 'busy' ? 'handoff-source-busy' : 'handoff-derive-failed' });
      assert.equal(git('show-ref'),refs);
      assert.equal(git('worktree','list','--porcelain'),registrations);
      assert.equal(existsSync(target),mode === 'existing directory');
      assert.equal(existsSync(manager._dependencyManifestPath(target)),false);
    }
    assert.equal(queried,['accept','lost receipt'].includes(mode));
    assert.equal(manager.repoLocks.size,0);
    assert.equal((await manager.computeSealedTree(sourceRecord)).snapshotHash,options.expectedSnapshotHash);
    assert.equal(readFileSync(join(sourceRecord.worktreePath,'dep'),'utf8'),'dependency');
  });
}

test('A07 same-repo derivations serialize idle checks through acceptance', { timeout:15000 }, async t => {
  const { manager, options } = await fixture(t);
  const accepted = Promise.withResolvers(), resume = Promise.withResolvers();
  const events = [];
  const first = manager.deriveWorktree(options,{
    async accept() {
      events.push('accept');
      accepted.resolve();
      await resume.promise;
      events.push('done');
    }
  });
  await Promise.race([accepted.promise,first]);
  const second = manager.deriveWorktree({ ...options,sessionId:'second',runId:'r3' },{
    async assertSourceIdle() { events.push('idle'); }
  });
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  const results = await Promise.all([first,second]);
  assert.deepEqual(events,['accept','done','idle']);
  assert.equal(results[0].origin.inheritedTreeHash,results[1].origin.inheritedTreeHash);
  assert.equal(manager.repoLocks.size,0);
});
