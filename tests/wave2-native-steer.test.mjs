import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { EventBus } from '../src/core/event-bus.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { DbClient } from '../src/db/client.mjs';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '../src/db/schema.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { buildRunSegments } from '../src/ui/native/shared.mjs';

async function until(check) {
  for (let n=0; n<600; n++) {
    const value = await check();
    if (value) return value;
    await delay(5);
  }
  assert.fail('timeout waiting for state');
}
const accepted = { kind: 'accepted', turnId: 'U' };

async function setup(t, steer = async () => accepted, experimentalAppServer = true, isolateMemory) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'w2-native-')));
  const paths = getDataPaths(join(cwd,'data'));
  const db = new DbClient({dbPath:paths.stateDb,backupsDir:paths.backupsDir});
  await db.start();
  const sql = new DatabaseSync(paths.stateDb);
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({platforms:{codex:{experimentalAppServer}}}, settingsStore.get().version);
  const wake = new WakeupManager({paths,db,env:{},retryDelaysMs:[]});
  const sends=[], pushes=[], runs=[], aborts=[];
  wake.courier = {available:()=>true, async dispatch(batch) { pushes.push([...batch.runIds]); }};
  const eventBus = new EventBus(db);
  const backend = { async execute(ctx) {
    const gate = Promise.withResolvers();
    ctx.registerAbortHandler(async () => {
      aborts.push(ctx.runId);
      gate.resolve({status:'interrupted'});
      return {status:'interrupted'};
    });
    if (!ctx.isResume) await ctx.onBackendSessionId('T');
    const unregister=ctx.settings.platforms.codex.experimentalAppServer && ctx.registerSteerHandler({transport:'codex-app-server',turnId:'U',steer: async req => {
      sends.push(req);
      return steer(req);
    }});
    runs.push({...ctx,finish() { if (unregister) unregister(); gate.resolve({status:'completed',finalText:'final'}); }});
    return gate.promise;
  }};
  const orch = new Orchestrator({db,paths,settingsStore,eventBus,wakeupManager:wake,backends:{codex:backend}});
  t.after(async () => {
    wake.suppressAllForShutdown();
    await orch.shutdown();
    sql.close();
    await db.close();
    rmSync(cwd,{recursive:true,force:true});
  });
  const { sessionId,runId } = await orch.run({cwd,isolateMemory,backend:'codex',prompt:'initial',permission:'read-only',waitMs:0});
  await until(()=>runs[0]);
  const arm = () => wake.armBatch({runIds:[runId],owner:{verified:true,conversationId:'parent'},autoSingle:true});
  const finish = async (i=0) => {
    const r = await until(()=>runs[i]);
    const p = orch.runPromises.get(r.runId);
    r.finish();
    await p;
  };
  const query = (s,...args) => sql.prepare(s).all(...args);
  return { orch,db,sql,paths,sessionId,runId,runs,sends,pushes,aborts,query,finish,arm,settingsStore,
    submit: (params={}) => orch.steer({sessionId,commandId:'cmd',prompt:'change',...params}),
    queue: () => db.call('getQueuedFollowUp',{sessionId}) };
}

test('legacy exec resume queues steer before the App Server registers its handler', async t => {
  const h = await setup(t, undefined, false);
  await h.finish();
  h.settingsStore.update({platforms:{codex:{experimentalAppServer:true}}}, h.settingsStore.get().version);
  const backend = h.orch.backends.codex;
  const execute = backend.execute;
  const starting = Promise.withResolvers(), ready = Promise.withResolvers();
  backend.execute = async ctx => {
    starting.resolve(ctx);
    await ready.promise;
    return execute(ctx);
  };
  try {
    await h.orch.run({ sessionId:h.sessionId, prompt:'resume', waitMs:0 });
    const ctx = await starting.promise;
    assert.equal(ctx.startFingerprint.transport, 'exec');
    assert.equal(ctx.isResume, true);
    assert.equal((await h.submit()).mode, 'queued');
    assert.deepEqual(h.aborts, []);
    assert.equal(ctx.signal.aborted, false);
    assert.equal((await h.queue()).queuedFollowUp.text, 'change');
  } finally {
    ready.resolve();
  }
  await until(() => h.runs[1]);
});

test('additive v8 ledger migration, same-run steer, idempotency, redaction and no extra wake', async t => {
  const h=await setup(t);
  runMigrations(h.sql);
  runMigrations(h.sql);
  assert.equal(CURRENT_SCHEMA_VERSION,8);
  assert.equal(h.query('PRAGMA user_version')[0].user_version,8);
  assert.equal(h.runs[0].startFingerprint.transport,'app-server');
  await h.arm();
  const prompt='token sk-'+'A'.repeat(38);
  const [a,b]=await Promise.all([h.submit({prompt}),h.submit({prompt})]);
  assert.equal(a.mode,'native');
  assert.equal(b.deduplicated,true);
  await assert.rejects(h.submit(),{code:'idempotency-conflict'});
  assert.equal(h.sends.length,1);
  assert.equal(h.sends[0].prompt,prompt);
  assert.equal(h.sends[0].expectedTurnId,'U');
  assert.equal(h.query('select prompt_redacted from steer_deliveries')[0].prompt_redacted,'token <redacted-api-key>');
  assert.deepEqual(h.aborts,[]);
  assert.deepEqual(h.pushes,[]);
  for(const table of ['run_links','session_wake_holds','queued_follow_up_items']) assert.deepEqual(h.query('select * from '+table),[]);
  await h.finish();
  await until(()=>h.pushes.length);
  assert.deepEqual(h.pushes,[[h.runId]]);
  assert.equal((await h.submit({prompt})).deduplicated,true);
  const events=h.query("select payload_json from events where type='user_steer'");
  assert.equal(events.length,1);
  assert.equal(JSON.parse(events[0].payload_json).delivery,'accepted');
  assert.ok(!events[0].payload_json.includes(prompt));
});

test('promote B locks exactly B, preserves A, transfers only the remaining queue and freezes transport', async t => {
  const gate=Promise.withResolvers();
  const h=await setup(t,()=>gate.promise);
  const sessionId=h.sessionId;
  await h.arm();
  await h.orch.enqueue({sessionId,prompt:'A'});
  const {itemId,revision}= (await h.orch.enqueue({sessionId,prompt:'B'})).queued.item;
  const target={sessionId,itemId,expectedRevision:revision};
  const sent=h.submit({...target,prompt:''});
  await until(()=>h.sends.length);
  try {
    assert.equal((await h.queue()).queuedFollowUps[1].dispatching,true);
    await assert.rejects(h.orch.cancelQueuedFollowUp(target),{code:'steer-sending'});
    await assert.rejects(h.orch.updateQueuedFollowUp({...target,prompt:'bad'}),{code:'steer-sending'});
    assert.equal(h.sends[0].prompt,'B');
  } finally { gate.resolve(accepted); }
  await sent;
  assert.deepEqual((await h.queue()).queuedFollowUps.map(x=>x.text),['A']);
  h.settingsStore.update({platforms:{codex:{experimentalAppServer:false}}},h.settingsStore.get().version);
  await h.finish();
  const r=await until(()=>h.runs[1]);
  assert.equal(r.startFingerprint.transport,'app-server');
  assert.equal(r.prompt,'A');
  assert.equal(h.query('select kind from run_links')[0].kind,'queued');
  assert.deepEqual(h.pushes,[]);
  await h.finish(1);
  await until(()=>h.pushes.length);
  assert.deepEqual(h.pushes,[[r.runId]]);
});

test('stale revisions and invalid queued permission are rejected before send', async t=>{
  const h=await setup(t);
  const row=(await h.orch.enqueue({sessionId:h.sessionId,prompt:'x',permission:'full-access'})).queued.item;
  await assert.rejects(h.submit({prompt:'',itemId:row.itemId,permission:'read-only'}),{code:'permission-transition-requires-new-session'});
  await h.orch.cancelQueuedFollowUp({sessionId:h.sessionId,itemId:row.itemId,expectedRevision:row.revision});
  const item=(await h.orch.enqueue({sessionId:h.sessionId,prompt:'y'})).queued.item;
  await assert.rejects(h.submit({prompt:'',itemId:item.itemId,expectedRevision:'old'}),{code:'queue-revision-mismatch'});
  assert.equal(h.sends.length,0);
});

test('turn completion waits for steer receipt before waiter or wake', async t=>{
  const gate=Promise.withResolvers();
  const h=await setup(t,()=>gate.promise);
  await h.arm();
  const task=h.submit();
  await until(()=>h.sends.length);
  let waited=false;
  const wait=h.orch.wait({runIds:[h.runId],waitMs:3000}).then(r=>{waited=true;return r;});
  h.runs[0].finish();
  await delay(25);
  assert.deepEqual(h.pushes,[]);
  assert.equal(waited,false);
  gate.resolve(accepted);
  assert.equal((await task).mode,'native');
  assert.equal((await wait).results[0].output,'final');
  assert.equal(h.runs.length,1);
});

for (const reason of ['not-steerable','turn-mismatch','no-active-turn','unsupported']) test('safe fallback '+reason,async t=>{
  const h=await setup(t,async()=>({kind:'rejected',reason,safeToRedispatch:true}));
  await h.arm();
  const result=await h.submit();
  assert.equal(result.mode,reason==='unsupported'?'interrupt-redispatch':'queued');
  assert.equal(h.aborts.length,reason==='unsupported'?1:0);
  if(reason!=='unsupported') await h.finish();
  const r=await until(()=>h.runs[1]);
  assert.equal(r.prompt,'change');
  assert.equal(h.query('select kind from run_links')[0].kind,'steer');
  assert.deepEqual(h.pushes,[]);
  await h.finish(1);
  await until(()=>h.pushes.length);
  assert.deepEqual(h.pushes,[[r.runId]]);
});

for (const reason of ['timeout','transport-lost','policy-denied']) test('no automatic replay on '+reason,async t=>{
  const h=await setup(t,async()=>{
    if(reason==='transport-lost') throw Error('closed');
    return {kind:reason==='timeout'?'unknown':'rejected',reason,safeToRedispatch:false};
  });
  const result=await h.submit();
  assert.equal(result.mode,reason==='policy-denied'?'rejected':'delivery-unknown');
  assert.equal((await h.submit()).deduplicated,true);
  await h.finish();
  assert.deepEqual(await h.db.call('listReadyFollowUps'),[]);
  assert.equal(h.runs.length,1);
  assert.equal(h.sends.length,1);
  if(reason!=='policy-denied') {
    const item=(await h.queue()).queuedFollowUp;
    assert.equal(item.error.code,'delivery-unknown');
    await assert.rejects(h.orch.retryQueuedFollowUp({sessionId:h.sessionId,itemId:item.itemId,expectedRevision:item.revision}),
      {code:'delivery-unknown'});
  }
});

test('worker restart in sending phase preserves unknown and blocks automatic dispatch',async t=>{
  const h=await setup(t);
  const key={sessionId:h.sessionId,runId:h.runId,commandId:'restart'};
  await h.db.call('prepareNativeSteer',{...key,turnId:'U',digest:'test',prompt:'keep',permission:'read-only'});
  await h.db.call('markNativeSteerSending',key);
  await h.db.close();
  await h.db.start();
  await h.finish();
  assert.equal((await h.db.call('getSteerDelivery',key)).state,'unknown');
  assert.deepEqual(await h.db.call('listReadyFollowUps'),[]);
});

test('user steer segments separate assistant messages and activity traces',()=>{
  const segments=buildRunSegments([{type:'text_done',payload:{text:'before'}},
    {type:'user_steer',itemId:'steer:a',payload:{text:'instruction',delivery:'accepted'}},
    {type:'text_done',payload:{text:'after'}}]);
  assert.deepEqual(segments.map(x=>x.type),['text','user_steer','text']);
  assert.equal(segments[1].delivery,'accepted');
});

test('unknown is resolved only by evidence for the same turn and command', async t => {
  const h = await setup(t, async () => ({kind:'unknown',reason:'timeout'}));
  await h.submit();
  await h.finish();
  const key = {sessionId:h.sessionId,commandId:'cmd'};
  assert.equal(await h.db.call('confirmSteerEvidence',{...key,turnId:'wrong'}),false);
  assert.equal((await h.db.call('listUnknownSteers',key)).length,1);
  assert.ok(await h.db.call('confirmSteerEvidence',{...key,turnId:'U'}));
  assert.equal((await h.queue()).queuedFollowUp,null);
  const result = await h.submit();
  assert.equal(result.mode,'native');
  assert.equal(result.deduplicated,true);
  const [ev] = (await h.orch.getRunEvents({runId:h.runId})).filter(e=>e.type==='user_steer');
  assert.equal(ev.payload.delivery,'accepted');
  assert.equal(h.sends.length,1);
});

test('a redacted fallback cannot dispatch placeholder text across worker restart', async t => {
  const h = await setup(t, async () => ({kind:'rejected',reason:'not-steerable',safeToRedispatch:true}));
  const prompt = 'secret sk-'+'x'.repeat(32);
  await h.submit({prompt});
  await h.db.close();
  await h.db.start();
  await h.finish();
  assert.equal((await h.queue()).queuedFollowUp.error.code,'prompt-unavailable');
  assert.equal(h.runs.length,1);
});

test('stale handle cannot submit to a replacement turn', async t => {
  const h = await setup(t);
  const run = h.runs[0];
  const gate = Promise.withResolvers();
  const original = h.db.call.bind(h.db);
  const entered = Promise.withResolvers();
  t.mock.method(h.db,'call', async (method,params) => {
    if (method === 'prepareNativeSteer') { entered.resolve(); await gate.promise; }
    return original(method,params);
  });
  const pending = h.submit();
  await entered.promise;
  run.registerSteerHandler({turnId:'V',steer:()=>assert.fail('stale handle')});
  gate.resolve();
  assert.equal((await pending).mode,'queued');
  assert.equal(h.sends.length,0);
});

test('workspace retains draft and commandId after ambiguous receipt and locks sending item', async () => {
  const React = await import('react');
  const {createUiKit} = await import('../src/ui/native/bindings.mjs');
  const {createWorkspaceView} = await import('../src/ui/native/components/workspace.mjs');
  const {createSharedWidgets} = await import('../src/ui/native/shared.mjs');
  const hooks = [];
  let cursor;
  const UI = createUiKit({React:{...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], v => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }];
    },
    useRef:value=>hooks[cursor++] ??= {current:value}, useEffect(){}, useLayoutEffect(){},
    useMemo:fn=>fn(), useCallback:fn=>fn, useSyncExternalStore:(_,snapshot)=>snapshot()
  }});
  const session = {sessionId:'s',backendSessionId:'T',backend:'codex',status:'running',permission:'read-only',latestRunId:'r'};
  const queuedFollowUps = [{itemId:'item',revision:'rev',dispatching:true,text:'locked'}];
  const details = new Map([['s',{session,runs:[{runId:'r',status:'running'}],queuedFollowUps}]]);
  const sent = [];
  const store = {state:{sessions:[session],details,queuedBySession:new Map(),runEvents:new Map(),settings:{global:{},platforms:{}}},
    subscribe:()=>()=>{},getSliceVersion:()=>1,getRevision:()=>1,canEnqueueFollowUp:()=>true,supportsMethod:()=>true,
    async updateQueuedFollowUp() {}, async steerFollowUp(x) { sent.push(x); return {mode:'delivery-unknown'}; }};
  const {SubagentWorkspaceView} = createWorkspaceView({UI, Widgets:createSharedWidgets(UI),store,adapter:{currentConversationId:()=>""}});
  function find(match) {
    cursor=0;
    const nodes=[];
    function visit(n) {
      if(Array.isArray(n)) return n.forEach(visit);
      if(!n?.props) return;
      if(match(n)) nodes.push(n.props);
      visit(n.props.children);
    }
    visit(SubagentWorkspaceView({mode:'docked',initialSessionId:'s'}));
    return nodes[0];
  }
  const input=()=>find(n=>n.type==='textarea');
  assert.equal(find(n=>n.props['data-testid']==='agysub-queue-edit').disabled,true);
  input().onChange({target:{value:'wait for confirmation',style:{},scrollHeight:30}});
  for (let i=0;i<2;i++) {
    input().onKeyDown({key:'Enter',metaKey:true,preventDefault(){}});
    await delay(0);
    assert.equal(input().value,'wait for confirmation');
  }
  assert.equal(sent.length,2);
  assert.ok(sent[0].commandId);
  assert.equal(sent[0].commandId,sent[1].commandId);
});

test('settings card hides App Server switch for old daemons and shows it for current settings', async () => {
  const React = await import('react');
  const {renderToStaticMarkup}=await import('react-dom/server');
  const {createUiKit}=await import('../src/ui/native/bindings.mjs');
  const {createSettingsView}=await import('../src/ui/native/components/settings-view.mjs');
  const {createDefaultSettings}=await import('../src/shared/profiles.mjs');
  const UI=createUiKit({React:{...React,useSyncExternalStore:(_,snapshot)=>snapshot()}});
  const settings=createDefaultSettings();
  const store={state:{settings,probes:{}},subscribe:()=>()=>{},getSliceVersion:()=>1,getRevision:()=>1};
  settingsPage.open('backends');
  const {SettingsView}=createSettingsView({UI,store});
  const render=()=>renderToStaticMarkup(React.createElement(SettingsView)).replace(/<dialog[\s\S]*?<\/dialog>/g,'');
  assert.match(render(),/用 App Server 连接 Codex/);
  delete settings.platforms.codex.experimentalAppServer;
  assert.doesNotMatch(render(),/用 App Server 连接 Codex/);
});

test('failed durable claim never sends and releases the queue lock', async t => {
  const h = await setup(t);
  const call = h.db.call.bind(h.db);
  t.mock.method(h.db, 'call', async (method, args) => {
    if (method === 'markNativeSteerSending') throw new Error('simulated transaction failure');
    return call(method, args);
  });
  const result = await h.submit();
  assert.equal(result.mode, 'rejected');
  assert.equal(h.sends.length, 0);
  assert.equal((await h.queue()).queuedFollowUp, null);
  await h.finish();
  assert.equal(h.runs.length, 1);
});

test('a consumed steer command cannot be replayed through ordinary enqueue', async t => {
  const h = await setup(t);
  assert.equal((await h.submit()).mode, 'native');
  await assert.rejects(h.orch.enqueue({sessionId:h.sessionId,commandId:'cmd',prompt:'change'}),
    {code:'idempotency-conflict'});
  assert.equal((await h.queue()).queuedFollowUp, null);
  await h.finish();
});

test('steerPending clears after completion so later cancel_unconfirmed persists even if execute hangs', async t => {
  const h = await setup(t);
  const run = h.runs[0];
  run.registerAbortHandler(async () => ({ status: 'cancel_unconfirmed', error: 'still alive' }));
  assert.equal((await h.submit()).mode, 'native');
  const entry = h.orch.activeRuns.get(h.runId);
  assert.equal(entry.steerPending, null);
  const abortRes = await h.orch.abort({ runId: h.runId });
  assert.equal(abortRes.status, 'cancel_unconfirmed');
  const [row] = h.query(`SELECT status, error_code FROM runs WHERE run_id='${h.runId}'`);
  assert.equal(row.status, 'cancel_unconfirmed');
  assert.equal(row.error_code, 'cancel-unconfirmed');
  await h.finish();
});

test('prepared redacted steer recovers as prompt-unavailable without tainting run as delivery-unknown', async t => {
  const h = await setup(t);
  const key = { sessionId: h.sessionId, runId: h.runId, commandId: 'prep-secret' };
  await h.db.call('prepareNativeSteer', {
    ...key, turnId: 'U', digest: 'd1', prompt: 'secret sk-' + 'a'.repeat(32), permission: 'read-only'
  });
  await h.db.close();
  await h.db.start();
  await h.finish();
  const [runRow] = h.query(`SELECT status, error_code FROM runs WHERE run_id='${h.runId}'`);
  assert.equal(runRow.error_code, null);
  const delivery = await h.db.call('getSteerDelivery', key);
  assert.equal(delivery.state, 'rejected');
  assert.equal(delivery.reason, 'prompt-unavailable');
  assert.equal((await h.queue()).queuedFollowUp.error.code, 'prompt-unavailable');
});

test('confirmSteerEvidence on active run uses EventBus without colliding last_seq', async t => {
  const h = await setup(t, async () => ({ kind: 'unknown', reason: 'timeout' }));
  await h.submit({ commandId: 'live-ev' });
  const run = h.runs[0];
  await run.onSteerEvidence({ commandId: 'live-ev', turnId: 'U' });
  h.orch.eventBus.emit(h.runId, { itemId: 'after-ev', type: 'text_done', status: 'done', payload: { text: 'ok' } });
  await h.orch.eventBus.flush({ strict: true });
  const evs = await h.orch.getRunEvents({ runId: h.runId });
  const steerEv = evs.find(e => e.itemId === 'steer:live-ev');
  assert.equal(steerEv?.payload?.delivery, 'accepted');
  const seqs = evs.map(e => e.seq);
  assert.equal(new Set(seqs).size, seqs.length);
  await h.finish();
});

test('queued concurrent steers pick up updated steerHandle and reject post-finish with steer-not-ready', async t => {
  const gate = Promise.withResolvers();
  const seenTurns = [];
  const h = await setup(t, async req => {
    seenTurns.push(req.expectedTurnId);
    if (seenTurns.length === 1) await gate.promise;
    return { kind: 'accepted', turnId: req.expectedTurnId, clientMessageId: req.commandId };
  });
  const run = h.runs[0];
  const p1 = h.submit({ commandId: 'c1', prompt: 'first' });
  const p2 = h.submit({ commandId: 'c2', prompt: 'second' });
  // The first message must have left with the old turn before the handler changes, however slow the machine is.
  for (let i = 0; i < 500 && !seenTurns.length; i++) await delay(10);
  run.registerSteerHandler({
    turnId: 'V',
    steer: async req => {
      seenTurns.push(req.expectedTurnId);
      return { kind: 'accepted', turnId: 'V', clientMessageId: req.commandId };
    }
  });
  gate.resolve();
  assert.equal((await p1).turnId, 'U');
  assert.equal((await p2).turnId, 'V');
  assert.deepEqual(seenTurns, ['U', 'V']);
  await h.finish();
});

test('workspace drops cached commandId after rejected steer and rotates on wake toggle', async () => {
  const React = await import('react');
  const { createUiKit } = await import('../src/ui/native/bindings.mjs');
  const { createWorkspaceView } = await import('../src/ui/native/components/workspace.mjs');
  const { createSharedWidgets } = await import('../src/ui/native/shared.mjs');
  const hooks = [];
  let cursor;
  const UI = createUiKit({ React: { ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], v => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }];
    },
    useRef: value => hooks[cursor++] ??= { current: value }, useEffect() {}, useLayoutEffect() {},
    useMemo: fn => fn(), useCallback: fn => fn, useSyncExternalStore: (_, snapshot) => snapshot()
  } });
  const session = { sessionId: 's', backendSessionId: 'T', conversationId: 'conv-1', backend: 'codex', status: 'running', permission: 'read-only', latestRunId: 'r' };
  const details = new Map([['s', { session, runs: [{ runId: 'r', status: 'running' }], queuedFollowUps: [] }]]);
  const sent = [];
  const modes = ['rejected', 'delivery-unknown', 'native'];
  const store = { state: { sessions: [session], details, queuedBySession: new Map(), runEvents: new Map(),
    status: { wakeupCapability: { nativePushAvailable: true } }, settings: { global: {}, platforms: {} } },
    subscribe: () => () => {}, getSliceVersion: () => 1, getRevision: () => 1, canEnqueueFollowUp: () => true, supportsMethod: () => true,
    async updateQueuedFollowUp() {}, async steerFollowUp(x) { sent.push(x); return { mode: modes.shift() || 'native' }; } };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: createSharedWidgets(UI), store, adapter: { currentConversationId: () => 'conv-1' } });
  function find(match) {
    cursor = 0;
    const nodes = [];
    function visit(n) {
      if (Array.isArray(n)) return n.forEach(visit);
      if (!n?.props) return;
      if (match(n)) nodes.push(n.props);
      visit(n.props.children);
    }
    visit(SubagentWorkspaceView({ mode: 'docked', initialSessionId: 's' }));
    return nodes[0];
  }
  const input = () => find(n => n.type === 'textarea');
  input().onChange({ target: { value: 'retry me', style: {}, scrollHeight: 30 } });
  input().onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
  await delay(0);
  assert.equal(input().value, 'retry me');
  input().onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
  await delay(0);
  assert.notEqual(sent[0].commandId, sent[1].commandId);
  const wakeToggle = find(n => n.props['data-testid'] === 'agysub-wake-parent-toggle');
  assert.ok(wakeToggle);
  wakeToggle.onClick();
  input().onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
  await delay(0);
  assert.notEqual(sent[1].commandId, sent[2].commandId);
});

test('in-flight steerPending chains cancel_unconfirmed persistence once steer settles even if execute hangs', async t => {
  const gate = Promise.withResolvers(), arrived = Promise.withResolvers();
  const h = await setup(t, async req => {
    arrived.resolve();
    await gate.promise;
    return { kind: 'accepted', turnId: req.expectedTurnId, clientMessageId: req.commandId };
  });
  const run = h.runs[0];
  run.registerAbortHandler(async () => ({ status: 'cancel_unconfirmed', error: 'hung child' }));
  const steerPromise = h.submit({ commandId: 'inflight-c' });
  await arrived.promise;
  const abortRes = await h.orch.abort({ runId: h.runId });
  assert.equal(abortRes.status, 'cancel_unconfirmed');
  gate.resolve();
  await steerPromise;
  await delay(25);
  const [row] = h.query(`SELECT status, error_code FROM runs WHERE run_id='${h.runId}'`);
  assert.equal(row.status, 'cancel_unconfirmed');
  assert.equal(row.error_code, 'cancel-unconfirmed');
  await h.finish();
});

test('quota-guard parses Codex month-day-year reset timestamps cleanly', async () => {
  const { parseQuotaError } = await import('../src/core/quota-guard.mjs');
  const nowMs = Date.UTC(2026, 11, 18, 13, 52, 0);
  const res = parseQuotaError('codex',
    ['You’ve hit your usage limit. Upgrade to Pro or try again at Dec 19th, 2026 1:56 AM.'],
    { nowMs, localTimeZone: 'Asia/Shanghai' });
  assert.equal(res.isQuota, true);
  assert.equal(res.estimated, false);
  assert.equal(res.resetLabel, '明天 01:56');
});

test('native steer validates isolation before send, fallback and command replay', async t => {
  const h = await setup(t, undefined, true, true);
  assert.equal((await h.submit()).mode, 'native');
  for (const commandId of ['cmd', 'different']) {
    await assert.rejects(h.submit({ commandId, isolateMemory: false, fallback: 'queue' }),
      { code: 'memory-isolation-downgrade' });
  }
  assert.equal(h.sends.length, 1);
  assert.ok(!(await h.queue())?.item);
  await h.finish();
});
