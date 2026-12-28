import { quoteForFollowUp, userInstruction } from '../src/shared/handoff-contract.mjs';
import { REVIEW_MODEL } from '../src/core/request-identity.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMiniReact, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { fixture, until } from './m1-harness.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { buildCrossReviewDraft } from './legacy-review-fixture.mjs';

const contents = dir => ['added','changed','deleted','U'].map(file =>
  existsSync(join(dir,file)) ? readFileSync(join(dir,file),'utf8') : null);

async function setup(t, resumed) {
  const observed = [];
  const f = await fixture(t, ctx => {
    if (ctx.turn > 1) return resumed?.promise;
    const dir = ctx.effectiveCwd;
    if (ctx.backend === 'codex') observed.push(contents(dir));
    else {
      writeFileSync(join(dir,'added'),'new');
      writeFileSync(join(dir,'changed'),'edit');
      unlinkSync(join(dir,'deleted'));
    }
    return { finalText: 'ORIGINAL_VERDICT_MUST_NEVER_LEAK' };
  });
  const { cwd, orch, settings, db, adapter } = f;
  orch.registerBackend('codex', adapter);
  Object.assign(settings.platforms.codex, { enabled: true, defaultModel: 'gpt-5.4', permissionCeiling:'full-access' });
  const git = (...args) => execFileSync('git', args, { cwd, encoding:'utf8' }).trim();
  git('init','-qb','main');
  for (const file of ['changed','deleted','U']) writeFileSync(join(cwd,file),'base');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
  writeFileSync(join(cwd,'U'),'uncommitted\n');
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore: orch.settingsStore, eventBus: orch.eventBus });
  const rpc = (method, params, hostKind = 'workbench') => router.invoke({ method, params }, { hostKind });
  const ref = await f.run(undefined, { worktree:true, worktreeBase:'head', ownerKey:'claude' });
  const run = await f.finish(ref);
  assert.equal(run.status,'completed');
  const session = await db.call('getSession',ref);
  const pkg = await rpc('sessions.handoffSummary',{ sessionId:ref.sessionId, runId:ref.runId, mode:'handoff' });
  const { crossReview, notice, lockPermission, ...request } = buildCrossReviewDraft({ session, run, pkg, targetBackend:'codex' });
  assert.equal(crossReview.requiresWorktree,true);
  assert.doesNotMatch(request.prompt,/ORIGINAL_VERDICT/);
  return { ...f, session, request, git, rpc, observed };
}

test('M3 real Git + SQLite: blind copy, protected landing and reviewed cleanup', async t => {
  const { orch, request, db, finish, cwd, session, git, rpc, observed } = await setup(t);
  const primary = () => {
    assert.deepEqual(contents(cwd),[null,'base','base','uncommitted\n']);
    assert.equal(git('status','--porcelain'),'M U');
    assert.deepEqual(contents(session.worktreePath),['new','edit',null,'base']);
  };
  primary();
  const target = await rpc('runs.start',request);
  assert.ok(target.runId, JSON.stringify(target));
  assert.equal((await finish(target)).status,'completed');
  assert.deepEqual(observed,[['new','edit',null,'base']]);
  const { sessionId } = target;
  const row = await db.call('getSession',{ sessionId });
  assert.equal(row.permission,'read-only');
  assert.notEqual(row.worktreePath,session.worktreePath);
  // A follow-up has no origin event. Protection must still use the first turn.
  const next = await orch.run({ sessionId, backend:'codex', cwd, prompt:'verify again', permission:'read-only', ownerKey:'workbench' });
  assert.equal((await finish(next)).status,'completed');
  const info = await rpc('worktree.inspect',{ sessionId });
  assert.equal(info.readonlyReview.targetInitialSnapshotHash,info.snapshotHash);
  assert.equal((await rpc('sessions.detail',{ sessionId })).session.readonlyReview,true);
  assert.ok(info.cleanupHash && info.snapshotHash);
  const guards = { sessionId, expectedSnapshotHash: info.snapshotHash, expectedCleanupHash: info.cleanupHash };
  for (const mode of ['apply','merge']) {
    const forged = { ...guards, mode, permission:'full-access', readonlyReview:null };
    await assert.rejects(orch.applyWorktree(forged), { code:'worktree-readonly-review' });
    assert.equal((await rpc('worktree.apply',forged)).code,'worktree-readonly-review');
  }
  primary();
  const pins = () => git('for-each-ref','--format=%(refname)','refs/tensa-init');
  assert.ok(pins());
  const gentle = await rpc('worktree.cleanup',{ ...guards, force:false });
  assert.equal(gentle.code,'worktree-unmerged-changes');
  assert.ok(existsSync(row.worktreePath));
  for (const field of ['expectedSnapshotHash','expectedCleanupHash']) {
    const denied = await rpc('worktree.cleanup',{ ...guards, [field]:'0'.repeat(64), force:true });
    assert.equal(denied.code,'snapshot-hash-mismatch');
    assert.ok(existsSync(row.worktreePath));
  }
  assert.equal((await rpc('worktree.cleanup',{ ...guards, force:true })).ok,true);
  assert.equal(existsSync(row.worktreePath),false);
  assert.equal(git('branch','--list',row.worktree.branch_name),'');
  assert.equal(pins(),'');
  assert.ok(git('branch','--list',session.worktree.branch_name));
  primary();
});

test('M3 rejects other hosts and post-review drift before creating a copy', async t => {
  const { session, request, rpc, git, observed } = await setup(t);
  const before = git('worktree','list','--porcelain');
  assert.equal((await rpc('runs.start',request,'codex')).code,'host-scope-denied');
  writeFileSync(join(session.worktreePath,'changed'),'drift');
  assert.equal((await rpc('runs.start',request)).code,'handoff-snapshot-drifted');
  assert.equal(git('worktree','list','--porcelain'),before);
  assert.deepEqual(observed,[]);
});

test('M3 rejects an actual running follow-up before allocating the review copy', async t => {
  const gate = Promise.withResolvers();
  const { session, request, rpc, git, run, finish } = await setup(t,gate);
  const before = git('worktree','list','--porcelain');
  const ref = await run(undefined,{ sessionId:session.sessionId, ownerKey:'claude', prompt:'follow up' });
  try {
    assert.equal((await rpc('runs.start',request)).code,'handoff-source-busy');
    assert.equal(git('worktree','list','--porcelain'),before);
  } finally {
    gate.resolve();
    await finish(ref);
  }
});

for (const chain of [['read-only','full-access'],['full-access','read-only'],['read-only','full-access','read-only']]) {
  test('M3 writable history permits ordinary landing: ' + chain.join(' → '),async t => {
    const { orch, request, finish, cwd, rpc, db, git } = await setup(t);
    const target = await rpc('runs.start',{ ...request, permission:chain[0], role:'developer' });
    assert.equal((await finish(target)).permission,chain[0]);
    const { sessionId } = target;
    for (const permission of chain.slice(1)) {
      const next = await orch.run({ sessionId, backend:'codex', cwd, permission, ownerKey:'workbench', prompt:'continue' });
      assert.equal((await finish(next)).permission,permission);
    }
    const detail = await db.call('getSessionDetail',{ sessionId });
    assert.deepEqual(detail.runs.map(r => r.permission),chain);
    assert.equal(detail.session.permission,chain.at(-1));
    const info = await rpc('worktree.inspect',{ sessionId });
    assert.equal(info.readonlyReview,null);
    assert.equal(detail.session.readonlyReview,false);
    const res = await orch.applyWorktree({ sessionId, mode:'apply', allowDirtyNonOverlapping:true,
      expectedSnapshotHash:info.snapshotHash, expectedTargetHead:info.targetHead, expectedTargetRef:info.targetRef });
    assert.equal(res.outcome,'applied');
    const inspect = () => rpc('worktree.inspect',{ sessionId, reviewProject:true });
    const landed = await inspect();
    assert.ok(landed.projectTree,JSON.stringify(landed));
    writeFileSync(join(cwd,'U'),'new user edit');
    const changed = await inspect();
    assert.equal(changed.targetDirtyCount,landed.targetDirtyCount);
    assert.notEqual(changed.projectTree,landed.projectTree);
    assert.equal(changed.snapshotHash,landed.snapshotHash);
    writeFileSync(join(cwd,'U'),'uncommitted\n');
    assert.deepEqual(contents(cwd),['new','edit',null,'uncommitted\n']);
    if (chain.length === 3) {
      const cleaned = await rpc('worktree.cleanup',{sessionId,force:true,expectedSnapshotHash:landed.snapshotHash,
        expectedCleanupHash:landed.cleanupHash});
      assert.equal(cleaned.ok,true);
      const after = await inspect();
      assert.equal(after.cleaned,true);
      assert.equal(after.landing.mode,'apply');
      assert.equal(after.targetRef,'refs/heads/main');
      assert.equal(after.targetHead,git('rev-parse','HEAD'));
      git('switch','-qc','other');
      const switched = await inspect();
      assert.equal(switched.targetHead,after.targetHead);
      assert.notEqual(switched.targetRef,after.targetRef);
    }
  });
}

test('M3 summary handoff records an authenticated goal link independently of checkout origin',async t => {
  const { orch,run,finish,db,cwd } = await fixture(t,ctx => {
    ctx.onEvent({ type:'tool_call_update', itemId:'tool', status:'ok', payload:{name:'Read',text:'TOOL_BODY_SENTINEL'} });
    return { finalText:ctx.turn === 1 ? 'HISTORY_SENTINEL' : 'PRIOR_VERDICT_SENTINEL' };
  });
  const router = new UiRpcRouter({ orchestrator:orch, settingsStore:orch.settingsStore, eventBus:orch.eventBus });
  const rpc = (method,params) => router.invoke({ method,params },{ hostKind:'workbench' });
  const summary = ref => rpc('sessions.handoffSummary',{ sessionId:ref.sessionId,runId:ref.runId,mode:'handoff' });
  const a = await run(undefined,{ prompt:'> QUOTE_SENTINEL\n\n检查文件一致性', ownerKey:'workbench' });
  await finish(a);
  const last = await run(undefined,{ sessionId:a.sessionId,ownerKey:'workbench',prompt:'继续检查' });
  await finish(last);
  const prior = await summary(last);
  assert.match(prior.summaryPrompt,/PRIOR_VERDICT_SENTINEL/);
  assert.match(prior.summaryPrompt,/HISTORY_SENTINEL/);
  const launch = async (source,prompt) => {
    const ref = await rpc('runs.start',{ cwd, backend:'claude', hostKind:'workbench', prompt, permission:'read-only',
      handoffSourceRunId:source.runId });
    assert.ok(ref.runId,JSON.stringify(ref));
    const row = await finish(ref);
    const session = await db.call('getSession',ref);
    const pkg = await summary(ref);
    assert.equal(pkg.goal.original,prompt);
    assert.equal(pkg.goal.currentInstruction,prompt);
    assert.equal(pkg.blindGoal.original,'检查文件一致性');
    assert.equal(pkg.blindGoal.currentInstruction,'');
    assert.equal(pkg.blindGoal.traced,true);
    const draft = buildCrossReviewDraft({ session, run:row, pkg, targetBackend:'codex' });
    assert.doesNotMatch(draft.title,/PRIOR_VERDICT_SENTINEL/);
    assert.equal(draft.title,'另一家模型复核 · 检查文件一致性');
    assert.match(draft.prompt,/检查文件一致性/);
    assert.doesNotMatch(draft.prompt,/SENTINEL|此前已完成轮次|继续检查/);
    return ref;
  };
  const b = await launch(last,prior.summaryPrompt + '\n> TOOL_BODY_SENTINEL');
  await launch(b,'edited summary PRIOR_VERDICT_SENTINEL');
});

test('ordinary handoff retains keywords and edits to a derived task, blind goal stays separate', async t => {
  const { rpc, session, request, db, finish, orch, cwd } = await setup(t);
  const summary = ref => rpc('sessions.handoffSummary',{ sessionId:ref.sessionId,runId:ref.runId,mode:'handoff' });
  const prior = await summary({sessionId:session.sessionId,runId:session.latestRunId});
  const legitimate = '请严格只读盲审，检查交接提示词中“此前已完成轮次”的显示。';
  const edited = prior.summaryPrompt + '\n人工补充：' + legitimate;
  const derived = await rpc('runs.start',{ ...request, role:'developer',prompt:edited });
  await finish(derived);
  const first = await summary(derived);
  assert.equal(first.goal.original,edited);
  assert.equal(first.goal.currentInstruction,edited);
  assert.match(first.summaryPrompt,/人工补充/);
  const next = await orch.run({sessionId:derived.sessionId,cwd,backend:'codex',ownerKey:'workbench',permission:'read-only',prompt:legitimate});
  const row = await finish(next);
  const pkg = await summary(next);
  assert.equal(pkg.goal.original,edited);
  assert.equal(pkg.goal.currentInstruction,legitimate);
  assert.equal(pkg.blindGoal.original,'build');
  assert.equal(pkg.blindGoal.currentInstruction,legitimate);
  const draft = buildCrossReviewDraft({session:await db.call('getSession',derived),run:row,pkg,targetBackend:'claude'});
  assert.ok(draft.prompt.includes(legitimate));
  assert.doesNotMatch(draft.prompt,/ORIGINAL_VERDICT|人工补充：/);
});

for (const br of ['\n','\r\n','\r','\u2028','\u2029']) {
  test('quoted answer to completed follow-up to blind review, line break '+br.codePointAt(0)+' length '+br.length,async t => {
    const answer = ['VERDICT_FIRST','VERDICT_SECOND','VERDICT_FINAL'].join(br);
    const { orch,db,run,finish } = await fixture(t, () => ({finalText:answer}));
    const first = await run(undefined,{ prompt:'核查此次交接提示词和此前已完成轮次' });
    const response = await finish(first);
    const follow = '保留追问第一行\n并核对第二行';
    const quoted = quoteForFollowUp(response.finalText);
    assert.equal(quoted,'> VERDICT_FIRST\n> VERDICT_SECOND\n> VERDICT_FINAL');
    const legacy = response.finalText.split('\n').map(line => '> '+line).join('\n');
    assert.equal(userInstruction(legacy+'\n\n'+follow),follow);
    const second = await run(undefined,{sessionId:first.sessionId,prompt:quoted+'\n\n'+follow});
    const row = await finish(second);
    const session = await db.call('getSession',second);
    const pkg = await orch.buildQuotaHandoffSummary({sessionId:second.sessionId,runId:second.runId,mode:'handoff'});
    assert.equal(pkg.goal.original,'核查此次交接提示词和此前已完成轮次');
    assert.equal(pkg.goal.currentInstruction,quoted+'\n\n'+follow);
    assert.equal(pkg.blindGoal.currentInstruction,follow);
    const draft = buildCrossReviewDraft({session,run:row,pkg,targetBackend:'codex'});
    assert.ok(draft.prompt.includes(follow));
    assert.doesNotMatch(draft.prompt,/VERDICT_/);
  });
}

test('AGY settings change while the source loads cannot override a verified review model', async t => {
  const { orch,settings,db,request,git,rpc,finish } = await setup(t);
  let executed=0,reading=0;
  orch.registerBackend('agy',{async execute() { executed++; return {status:'completed',finalText:'ok'}; }});
  Object.assign(settings.platforms.agy,{enabled:true,defaultModel:'default'});
  const before = git('worktree','list','--porcelain');
  const call = db.call.bind(db);
  const original = orch.run.bind(orch);
  t.mock.method(orch,'run',params => {
    const tag = Object.getOwnPropertyDescriptor(params,REVIEW_MODEL);
    assert.equal(tag.enumerable,false);
    assert.deepEqual(tag.value,{expectedModel:'gemini-4-neon',sourceFamily:'anthropic'});
    return original(params);
  });
  const review = { ...request, backend:'agy', model:'gemini-4-neon' };
  let override;
  t.mock.method(db,'call',async (op,p) => {
    const result = await call(op,p);
    if (override && op === 'readHandoff' && p.runId === request.worktreeFromRunId) {
      reading++;
      settings.platforms.agy.defaultModel = override;
      settings.global.allowCallerModelOverride = false;
    }
    return result;
  });
  for (override of ['claude-sonnet','gemini-other','default']) {
    settings.global.allowCallerModelOverride = true;
    settings.platforms.agy.defaultModel = 'default';
    const denied = await rpc('runs.start',review);
    assert.equal(denied.code,'invalid-params',JSON.stringify(denied));
    assert.match(denied.error,/重新确认/);
    assert.equal(git('worktree','list','--porcelain'),before);
    assert.equal(executed,0);
  }
  assert.equal(reading,3);
  override = null;
  settings.global.allowCallerModelOverride = true;
  const accepted = await rpc('runs.start',{ ...review, prompt:'重新确认后复核' });
  assert.ok(accepted.runId,JSON.stringify(accepted));
  assert.equal((await finish(accepted)).status,'completed');
  assert.equal(executed,1);
});

test('shared project review through router detects real Git branch, working tree and index drift', async t => {
  const { cwd,orch,run,finish,settings,adapter } = await fixture(t);
  orch.registerBackend('codex',adapter);
  settings.platforms.codex.enabled = true;
  const router = new UiRpcRouter({orchestrator:orch,settingsStore:orch.settingsStore,eventBus:orch.eventBus});
  const rpc = (method,params) => router.invoke({method,params},{hostKind:'workbench'});
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const file = join(cwd,'tracked');
  const start = async () => {
    const ref = await run(undefined,{ownerKey:'workbench'});
    await finish(ref);
    return {sessionId:ref.sessionId,reviewProject:true};
  };
  const plain = await start();
  assert.equal((await rpc('worktree.inspect',plain)).projectScope,'non-git');
  git('init','-qb','main');
  writeFileSync(file,'base');
  git('add','tracked');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
  const params = await start();
  const {session,runs} = await rpc('sessions.detail',{sessionId:params.sessionId});
  const wtInfo = await rpc('worktree.inspect',params);
  assert.equal(wtInfo.targetRef,'refs/heads/main');
  assert.equal(wtInfo.targetHead,git('rev-parse','HEAD'));
  assert.equal(wtInfo.projectTree,git('write-tree'));
  assert.equal(wtInfo.projectIndex,wtInfo.projectTree);

  git('switch','-qc','other');
  assert.notEqual((await rpc('worktree.inspect',params)).targetRef,wtInfo.targetRef);
  git('switch','-q','main');
  writeFileSync(file,'edit');
  assert.notEqual((await rpc('worktree.inspect',params)).projectTree,wtInfo.projectTree);
  git('add','tracked');
  writeFileSync(file,'base');
  assert.notEqual((await rpc('worktree.inspect',params)).projectIndex,wtInfo.projectIndex);
});
