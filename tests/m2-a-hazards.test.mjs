import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { isReservedSystemEvent, requiresHandoffV1, validateHandoffOperation, toPublicHandoffPackage,
  HANDOFF_EVENT_TYPES, handoffChangesEventId } from '../src/shared/handoff-contract.mjs';

test('H08 contract routes, identity, conflicts and public projection', () => {
  const p = { worktreeFromSessionId:'s', worktreeFromRunId:'r', expectedSnapshotHash:'abcdef123456', backend:'agy', worktree:true };
  const hashOnly = { expectedSnapshotHash:p.expectedSnapshotHash };
  assert.deepEqual(validateHandoffOperation(hashOnly),{ ok:true, isDerived:false });
  for (const backend of ['agy','codex','claude']) assert.deepEqual(validateHandoffOperation({ ...p,backend,operation:'run' }),{ ok:true,isDerived:true });
  for (const change of [{ operation:'fork' },{ operation:null },{ worktreeFromSessionId:'native:s' },{ worktreeFromRunId:'nativerun:r' },
    { worktreeFromSessionId:'a b' },{ worktreeFromRunId:'' },{ worktreeFromRunId:undefined },{ worktreeFromSessionId:null },
    { expectedSnapshotHash:undefined },{ expectedSnapshotHash:'a'.repeat(65) },{ expectedSnapshotHash:'z'.repeat(12) },
    { expectedSnapshotHash:'a'.repeat(11) },{ backend:'other' },{ backend:undefined }])
    assert.equal(validateHandoffOperation({ ...p,...change }).errorCode,'handoff-invalid-params');
  for (const change of [{ worktree:false },{ worktree:1 },{ includeUntracked:[] },{ worktreeBase:null },{ sessionId:'' }])
    assert.equal(validateHandoffOperation({ ...p,...change }).errorCode,'handoff-param-conflict');
  assert.equal(validateHandoffOperation({ ...p,backend:'gemini-desktop' }).errorCode,'handoff-worktree-unsupported');
  for (const method of ['panel.read','ui.rpc']) {
    assert.ok(requiresHandoffV1(method,{ method:'runs.handoff' }));
    assert.ok(requiresHandoffV1(method,{ method:'sessions.handoffSummary',params:{ runId:'r' } }));
    assert.equal(requiresHandoffV1(method,{ method:'sessions.handoffSummary',params:{} }),false);
    assert.equal(requiresHandoffV1(method,{ method:'runs.start',params:p }),method === 'ui.rpc');
    assert.equal(requiresHandoffV1(method,{ method:'runs.start',params:hashOnly }),false);
  }
  for (const operation of ['worktree_apply','worktree_cleanup'])
    assert.equal(requiresHandoffV1('subagent_run',{ ...hashOnly, operation }),false);
  for (const key of ['worktreeFromSessionId','worktreeFromRunId']) assert.ok(requiresHandoffV1('subagent_run',{ [key]:null }));
  assert.ok(requiresHandoffV1('subagent_read',{ section:'handoff' }));
  assert.equal(requiresHandoffV1('subagent_read',{ section:'verify' }),false);
  for (const kind of HANDOFF_EVENT_TYPES) assert.ok(isReservedSystemEvent({ kind }));
  for (const id of [handoffChangesEventId(), 'tensa:verify:v1:summary']) assert.ok(isReservedSystemEvent(id));
  assert.ok(isReservedSystemEvent({ id:'other',itemId:handoffChangesEventId(2) }));
  const safe = { text:'🧪',offset:0,limit:2,totalChars:2,nextOffset:null,truncated:false,origin:{ sourceRunId:'r' } };
  const privateFields = { cwd:'/private', worktreePath:'/private', ownerKey:'secret', ignoredFiles:['secret'],
    cleanupHash:'f'.repeat(64), runId:'/private', snapshotHash:{ secret:true }, status:'secret' };
  assert.deepEqual(toPublicHandoffPackage({ ...safe,...privateFields, origin:{ ...safe.origin,...privateFields,text:'secret' } }),safe);
});

for (const hazard of ['staged','conflict','lfs','link','gitlink','.gitmodules','.git','dependency','drift','ignored','gemini','base','foreign']) {
  test('H08 rejects ' + hazard + ' without changing source index', async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(),'m2-hazard-')));
    t.after(() => rmSync(root,{ recursive:true,force:true }));
    const repo = join(root,'repo');
    mkdirSync(repo);
    const manager = new WorktreeManager(getDataPaths(join(root,'data')));
    const git = (cwd,...args) => execFileSync('git',args,{ cwd,encoding:'utf8' }).trim();
    const init = cwd => {
      git(cwd,'init','-qb','main');
      writeFileSync(join(cwd,'file'),'initial');
      writeFileSync(join(cwd,'.gitignore'),'ignored\ndep\n');
      if (hazard === 'link') symlinkSync('file',join(cwd,'link'));
      if (hazard === 'lfs') writeFileSync(join(cwd,'.gitattributes'),'file filter=lfs\n');
      git(cwd,'-c','filter.lfs.required=false','-c','filter.lfs.process=','-c','filter.lfs.clean=','add','.');
      git(cwd,'-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
    };
    init(repo);
    writeFileSync(join(repo,'dep'),'original');
    const sourceRecord = await manager.createWorktree({ sessionId:'src', backend:'codex', sourceCwd:repo, copyDependencies:['dep'] });
    const cwd = sourceRecord.worktreePath;
    const put = (file,data) => writeFileSync(join(cwd,file),data);
    if (hazard === 'staged') {
      put('file','index');
      git(cwd,'add','file');
      put('file','working');
    }
    if (hazard === 'gitlink') {
      mkdirSync(join(cwd,'nested'));
      init(join(cwd,'nested'));
    }
    if (hazard === '.gitmodules') put('.gitmodules','');
    if (hazard === 'dependency') put('dep','changed');
    if (hazard === 'ignored') put('ignored','old');
    if (hazard === 'conflict') {
      const oid = git(cwd,'rev-parse','HEAD:file');
      execFileSync('git',['update-index','--index-info'],{ cwd,input:'0 ' + '0'.repeat(40) + '\tfile\n100644 ' + oid + ' 2\tfile\n' });
      assert.match(git(cwd,'ls-files','-u'),/ 2\tfile/);
    }
    const index = resolve(cwd,git(cwd,'rev-parse','--git-path','index'));
    const before = readFileSync(index);
    const snap = hazard === 'conflict' ? { snapshotHash:'a'.repeat(16) } : await manager.computeSealedTree(sourceRecord);
    if (hazard === 'ignored') put('ignored','new');
    if (hazard === '.git') put('nested\\.Git\\config','protected');
    if (hazard === 'drift') put('file','different');
    if (hazard === 'base') sourceRecord.snapshotRef = 'tree:' + 'a'.repeat(40);
    if (hazard === 'foreign') sourceRecord.repoCommonDir = root;
    const code = ({ staged:'worktree-unique-staged-changes',gemini:'handoff-worktree-unsupported',foreign:'handoff-worktree-unavailable',
      ignored:'handoff-snapshot-drifted',drift:'handoff-snapshot-drifted' })[hazard] || 'handoff-derive-failed';
    const refs = git(repo,'show-ref'), file = readFileSync(join(cwd,'file'));
    await assert.rejects(manager.deriveWorktree({ sourceSessionId:'src',sourceRunId:'r1',sourceCwd:repo,
      sessionId:'dst', runId:'r2', backend:hazard === 'gemini' ? 'gemini-desktop' : 'agy',
      sourceRecord, expectedSnapshotHash:snap.snapshotHash, sealedEvidence:snap }),{ code });
    assert.deepEqual(readFileSync(index),before);
    assert.equal(existsSync(index + '.lock'),false);
    assert.deepEqual(readFileSync(join(cwd,'file')),file);
    assert.equal(git(repo,'show-ref'),refs);
    assert.equal(manager.readWorktreeOps('dst').length,0);
  });
}
