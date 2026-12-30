import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dispatchJournal,measure,unresolved} from '../src/backends/gemini-desktop/dispatch-journal.mjs';

test('restart distinguishes lost Send receipt from preflight and settlement',t=>{
  const root=mkdtempSync(join(tmpdir(),'journal-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'session','turn-1-abcdef');
  mkdirSync(dir,{recursive:true});
  const j=dispatchJournal(dir,{sessionId:'session',runId:'r'},Date.now());
  for(const phase of ['prepared','sending','submitted','bound','running','unknown','completed','cancel_unconfirmed']){
    j.mark(phase);
    assert.equal(unresolved(root,'session','r'),!['prepared','completed','cancel_unconfirmed'].includes(phase));
    assert.equal(unresolved(root,'session','old'),false);
  }
  assert.equal(JSON.parse(readFileSync(join(dir,'dispatch.json'))).history.length,9);
});
test('concurrent lock and attachment metrics remain independent',async t=>{
  const run=async key=>{
    const dir=mkdtempSync(join(tmpdir(),'journal-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const j=dispatchJournal(dir,{},Date.now());
    await j.run(async()=>{await Promise.resolve();measure(key,Date.now()-10)});
    return j.metrics;
  };
  const [a,b]=await Promise.all([run('lockMs'),run('attachmentMs')]);
  assert.ok(a.lockMs>=10 && b.attachmentMs>=10 && !a.attachmentMs && !b.lockMs);
});
test('image followups never replace time to first submission',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'first-send-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const j=dispatchJournal(dir,{},Date.now());
  j.mark('submitted');
  const first=j.metrics.startupMs;
  await new Promise(resolve=>setTimeout(resolve,12));
  j.mark('sending');
  j.mark('submitted');
  assert.equal(j.metrics.startupMs,first);
});

test('account for busy backoff only on a new attempt, separate from lock waiting', async t => {
  t.mock.timers.enable({apis:['Date'], now:1000});
  const dir=mkdtempSync(join(tmpdir(),'busy-retry-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const j=dispatchJournal(dir,{},Date.now());
  await j.run(async()=>({ok:false,code:'conversation-busy'}));
  assert.equal(j.metrics.busyRetries,0);
  t.mock.timers.tick(750);
  await j.run(async()=>{
    measure('lockMs',Date.now()-80);
    return {ok:true,submitted:true};
  });
  j.mark('submitted');
  t.mock.timers.tick(7000);
  await j.run(async()=>({ok:true,submitted:true}));
  assert.equal(j.metrics.busyRetries,1);
  assert.equal(j.metrics.busyWaitMs,750);
  assert.equal(j.metrics.lockMs,80);
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'dispatch.json'))).metrics,j.metrics);
});

test('failed attachment keeps only its category in the durable record',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'image-issue-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const j=dispatchJournal(dir,{},Date.now());
  const error=Object.assign(new Error('private-example.png'),{reason:'no-effect',diag:{route:'private-value'}});
  await assert.rejects(j.run(async()=>{throw error}), e=>e===error);
  j.mark('failed');
  const data=readFileSync(join(dir,'dispatch.json'),'utf8');
  assert.doesNotMatch(data,/private-/);
  assert.equal(JSON.parse(data).metrics.attachmentIssue,'no-effect');
});

test('failed paste records real elapsed time and keeps diagnostic text out of the journal', async t => {
  const {createNativeDriver} = await import('../src/backends/gemini-desktop/native-driver.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const j = dispatchJournal(dir, { sessionId: 's', runId: 'r' }, Date.now());
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const runtime = new DesktopRuntime({checkPreflight:async()=>({ok:true,checkedAt:clock}),pasteboard: {
    async withImageOnPasteboard() {
      clock += 8123;
      throw Object.assign(new Error('private-attachment'), { reason: 'no-effect' });
    }
  } });
  runtime.cachedWindow={pid:1,windowId:2};
  const driver = createNativeDriver(runtime, {runHelper:async cmd => {
    assert.equal(cmd,'prepare');
    return {ok:true,baselineAttachments:0};
  }});
  await assert.rejects(j.run(() => driver.dispatchNewTask({text:'private prompt',images:[{}]})), /private-attachment/);
  j.mark('failed');
  const data = readFileSync(join(dir,'dispatch.json'),'utf8');
  assert.equal(JSON.parse(data).metrics.attachmentMs, 8123);
  assert.doesNotMatch(data, /private-attachment/);
});

test('input backoff persists only its own totals, including the final refusal', async t => {
  const { submitWithInputBackoff } = await import('../src/backends/gemini-desktop/busy-wait.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'input-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = dispatchJournal(dir, {}, Date.now());
  let clock = 0;
  await submitWithInputBackoff({
    metrics: journal.metrics, now: () => clock, sleep: async ms => { clock += ms; },
    attempt: () => journal.run(async () => ({
      ok: false, code: 'input-busy', stage: 'prepare', phase: 'before-send', uiMutated: false,
      readComplete: true, menuClosed: true, attachmentCount: 0, stillUploading: false,
      pasteAttempted: false, folderSelectionAttempted: false, folderMutationAttempted: false,
      error: 'private-example.png'
    }))
  });
  journal.mark('failed');
  const raw = readFileSync(join(dir, 'dispatch.json'), 'utf8');
  assert.doesNotMatch(raw, /private-example/);
  const { metrics } = JSON.parse(raw);
  assert.equal(metrics.inputBusyWaitMs, 60_000);
  assert.equal(metrics.inputBusyRetries, 8);
  assert.equal(metrics.inputBusyRefusals, 9);
  assert.equal(metrics.inputBusyExhausted, true);
  assert.equal(metrics.busyWaitMs, 0);
  assert.equal(metrics.busyRetries, 0);
});
