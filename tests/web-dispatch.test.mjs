import test from 'node:test';
import assert from 'node:assert/strict';
import { createSubmission } from '../src/ui/web/dispatch.mjs';

test('web submission deduplicates double click and retains the key across an ambiguous reply', async () => {
  const keys = [];
  const store = { async request(method, params) {
    assert.equal(method, 'runs.start');
    keys.push(params.idempotencyKey);
    if (keys.length === 1) throw Error('disconnected');
    if (keys.length === 2) return {};
    return { sessionId: 's', runId: 'r' };
  }, refreshSessions() { assert.fail('refresh must not be part of acceptance'); } };
  const submit = createSubmission(store);
  const data = {prompt:'first'};
  const first = submit(data);
  assert.equal(submit(data), first);
  await assert.rejects(first, /disconnected/);
  await assert.rejects(submit({...data}), /回执/);
  assert.equal((await submit(data)).runId, 'r');
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  await submit({prompt:'second'});
  assert.notEqual(keys[3], keys[0]);
  await createSubmission(store)(data);
  assert.notEqual(keys[4], keys[0]);
});

test('unconfirmed drafts survive unrelated submissions until a valid receipt, then identical new jobs get fresh keys', async () => {
  const calls=[];
  const submit=createSubmission({async request(_,params){
    calls.push(params);
    if(calls.length===1)throw Object.assign(Error('unknown'),{code:'outcome-unknown'});
    if(calls.length===3)throw Object.assign(Error('limited'),{code:'host-rate-limit'});
    return {sessionId:'s',runId:'r'};
  }});
  const data={prompt:'check',cwd:'/tmp',backend:'agy',model:'a',permission:'read-only'};
  await assert.rejects(submit(data),/unknown/);
  assert.deepEqual(submit.unconfirmed(),[data]);
  await submit({...data,permission:'workspace-write'});
  await assert.rejects(submit({...data}),/limited/);
  assert.equal(submit.needsReceipt(data),true);
  await submit(Object.fromEntries(Object.entries(data).reverse()));
  assert.deepEqual(submit.unconfirmed(),[]);
  await submit(data);
  const keys=calls.map(x=>x.idempotencyKey);
  assert.equal(keys[0],keys[2]);
  assert.equal(keys[0],keys[3]);
  assert.notEqual(keys[0],keys[1]);
  assert.notEqual(keys[0],keys[4]);
});

test('a rejected first submission does not create an unconfirmed draft',async()=>{
  for(const code of ['host-scope-denied','invalid-cwd','queue-full','backend-disabled']){
    const submit=createSubmission({async request(){throw Object.assign(Error('denied'),{code});}});
    await assert.rejects(submit({prompt:'task'}),/denied/);
    assert.deepEqual(submit.unconfirmed(),[]);
  }
});
