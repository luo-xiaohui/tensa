import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { captureWorkspaceIdentity } from '../src/shared/verification-process.mjs';
import { captureRunSnapshot, diffRunSnapshots, releaseRunSnapshot } from '../src/core/handoff-snapshot.mjs';
import { verifyAgentResult } from '../src/core/verification-lifecycle.mjs';
import { captureSharedWorkspaceState as scan, diffSharedWorkspaceStates as diff } from '../src/core/handoff-workspace-scan.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'m2-snap-')));
  t.after(() => rmSync(root,{ recursive:true,force:true }));
  const repo = join(root,'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git',args,{ cwd:repo,encoding:'utf8' }).trim();
  git('init','-qb','main');
  writeFileSync(join(repo,'a'),'base\n');
  writeFileSync(join(repo,'rename'),'rename\n');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
  return { root, repo, git };
}

test('A08 single S/E/V seal per phase, exact attribution and GC pins', async t => {
  const { root, repo, git } = fixture(t);
  const worktrees = new WorktreeManager(getDataPaths(join(root,'data')));
  const record = await worktrees.createWorktree({ sourceCwd:repo, sessionId:'src',backend:'claude' });
  const cwd = record.worktreePath;
  const settings = createDefaultSettings();
  settings.global.permissionCeiling = 'full-access';
  Object.assign(settings.platforms.claude,{ enabled:true,permissionCeiling:'full-access' });
  const orch = { worktrees, db:{ call:async method => method === 'getSession' ? { worktree:record } : { ok:true } },
    settingsStore:{ get:() => settings },eventBus:{ emitStatusLine() {} } };
  const ctx = { sessionId:'src',runId:'run',worktreePath:cwd,effectiveCwd:cwd,backend:'claude',permission:'full-access' };
  const compute = t.mock.method(worktrees,'_computeSealedTree');
  writeFileSync(join(cwd,'a'),'inherited\n');
  const start = await captureRunSnapshot(orch,ctx,{ phase:'S',pin:true });
  writeFileSync(join(cwd,'a'),'base\n');
  writeFileSync(join(cwd,'binary'),Buffer.from([0,255]));
  renameSync(join(cwd,'rename'),join(cwd,'中文\tfile'));
  const end = await captureRunSnapshot(orch,ctx,{ phase:'E',pin:true,includeStats:true });
  assert.equal(compute.mock.callCount(),2);
  git('gc','--prune=now');
  const result = await verifyAgentResult(orch,ctx,{
    entry:{ abortController:new AbortController() }, plan:{ commands:[{ argv:[process.execPath,'-e',
      "require('fs').writeFileSync('verified','ok')"] }] }, workspace:captureWorkspaceIdentity(cwd),
    agent:{ finalText:'done' }, beforeSnapshot:end
  });
  assert.equal(result.status,'completed');
  assert.equal(compute.mock.callCount(),3);
  assert.deepEqual(compute.mock.calls.map(({ arguments: [,opts] }) =>
    [opts.skipIgnoredHash,opts.checkDependencies]), [[true,false],[false,true],[false,true]]);
  const after = result.afterSnapshot;
  assert.equal(after.phase,'V');
  assert.deepEqual(result.verification.snapshot,{ scope:'worktree',beforeHash:end.hash,afterHash:after.hash,changedDuringVerify:true });
  const changes = (a,b) => diffRunSnapshots(record,a.treeHash,b.treeHash);
  const base = { treeHash:start.baseTreeHash };
  assert.deepEqual(await changes(base,start),[{ path:'a',oldPath:null,status:'M',additions:1,deletions:1,binary:false }]);
  const agent = await changes(start,end);
  assert.deepEqual(agent.map(x => x.path),['a','binary','中文\tfile']);
  assert.equal(agent[1].binary,true);
  assert.equal(agent[2].oldPath,'rename');
  assert.equal(agent[2].status,'R');
  assert.deepEqual(await changes(base,end),agent.slice(1));
  assert.deepEqual(await changes(end,after),[{ path:'verified',oldPath:null,status:'A',additions:1,deletions:0,binary:false }]);
  await releaseRunSnapshot(record,start.pin);
  assert.equal(git('for-each-ref','--format=%(refname)','refs/tensa-turn'),end.pin.ref);
  await releaseRunSnapshot(record,end.pin);
  assert.equal(git('for-each-ref','refs/tensa-turn'),'');
  t.diagnostic('S=' + start.treeHash + ' E=' + end.treeHash + ' V=' + after.treeHash);
});

test('A08 Git shared workspace measures content even when both states are M', async t => {
  const { repo,git } = fixture(t);
  const put = data => writeFileSync(join(repo,'a'),data);
  put('first');
  const before = await scan(repo);
  assert.equal(before.scope,'git');
  assert.equal(git('status','--porcelain'),'M a');
  put('other');
  assert.equal(git('status','--porcelain'),'M a');
  writeFileSync(join(repo,'new'),'new');
  const after = await scan(repo);
  assert.deepEqual(diff(before,after),{ coverage:'complete',headChanged:false,indexChanged:false,
    changes:[{ path:'a',status:'M' },{ path:'new',status:'A' }] });
  git('add','a');
  const staged = await scan(repo);
  assert.equal(diff(after,staged).indexChanged,true);
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','new');
  assert.equal(diff(staged,await scan(repo)).headChanged,true);
});

test('A08 non-Git scan counts bytes and files, skips sensitive directories', async t => {
  const { root } = fixture(t);
  const cwd = join(root,'shared');
  mkdirSync(cwd);
  for (const dir of ['.ssh','.aws','node_modules']) {
    mkdirSync(join(cwd,dir));
    writeFileSync(join(cwd,dir,'private'),'secret');
  }
  for (const name of ['a','b']) writeFileSync(join(cwd,name),'123');
  const full = await scan(cwd);
  assert.equal(full.scope,'non-git');
  assert.equal(full.coverage,'complete');
  assert.equal(full.scannedBytes,6);
  for (const limits of [{ maxScanBytes:3 },{ maxScanFiles:1 }]) {
    const partial = await scan(cwd,limits);
    assert.equal(partial.coverage,'partial');
    assert.equal(partial.scannedFiles,1);
    assert.deepEqual(diff(full,partial).changes,[]);
  }
});

test('A08 concurrent real index replacement refuses a mixed snapshot and preserves the new index', async t => {
  const { root, repo, git } = fixture(t);
  const manager = new WorktreeManager(getDataPaths(join(root,'data')));
  const record = await manager.createWorktree({ sourceCwd:repo, sessionId:'race',backend:'codex' });
  const cwd = record.worktreePath;
  const index = git('-C',cwd,'rev-parse','--git-path','index');
  writeFileSync(join(cwd,'a'),'new');
  let replaced;
  const watcher = setInterval(() => {
    if (replaced || !readdirSync(manager.paths.runtimeDir).some(name => name.startsWith('wt-index-'))) return;
    git('-C',cwd,'add','a');
    replaced = readFileSync(index);
  },1);
  t.after(() => clearInterval(watcher));
  await assert.rejects(manager.computeSealedTree(record),{ code:'handoff-snapshot-drifted' });
  assert.deepEqual(readFileSync(index),replaced);
  assert.equal(git('-C',cwd,'diff','--cached','--name-only'),'a');
});
