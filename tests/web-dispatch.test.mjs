import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createNativeSubmission } from '../src/ui/native/index.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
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

test('only an identical pending submission shares the receipt and draft changes notify subscribers', async () => {
  const calls = [], changes = [];
  const reply = Promise.withResolvers();
  const submit = createSubmission({ request(_, data) {
    calls.push(data.prompt);
    return calls.length === 1 ? reply.promise : { sessionId: 's', runId: 'r' };
  } });
  const unsubscribe = submit.subscribe(() => changes.push(submit.unconfirmed()));
  const a = { prompt: 'A', cwd: '/a' };
  const pending = submit(a);
  assert.equal(submit({ cwd: '/a', prompt: 'A' }), pending);
  await assert.rejects(submit({ ...a, prompt: 'B' }), { code: 'submission-in-progress' });
  reply.reject(new Error('disconnected'));
  await assert.rejects(pending, /disconnected/);
  assert.deepEqual(calls, ['A']);
  assert.deepEqual(changes, [[a]]);
  await submit(a);
  assert.deepEqual(changes, [[a], []]);
  unsubscribe();
});

for (const [label, linked, returnConvId, rebind] of [
  ['在 A 恢复关联 A 的任务', true, 'A'],
  ['在 A 恢复主动取消关联的任务', false, 'A'],
  ['在 B 恢复关联 A 的任务', true, 'B'],
  ['没有当前对话仍恢复原始关联', true, ''],
  ['主动从 A 改绑到 B 创建新请求', true, 'B', true]
]) test(label, async t => {
  const requests = [];
  const store = {
    state: { settings: createDefaultSettings() },
    async request(method, params) {
      if (method === 'workspaces.recent') return { workspaces: [] };
      assert.equal(method, 'runs.start');
      requests.push(params);
      if (requests.length === 1) throw Object.assign(Error('lost'), { code: 'outcome-unknown' });
      return { sessionId: 's', runId: 'r' };
    }
  };
  const submission = createNativeSubmission(store, () => {});
  function dialog(draft, returnConvId) {
    const { R, expand, unmount } = createMiniReact();
    t.after(unmount);
    const Dialog = createNewRunDialog({ React: R });
    const render = () => expand(R.createElement(Dialog, { store, draft, submission, surface: 'native', returnConvId }));
    return {
      render,
      checkbox: () => findAll(render(), n => n.props.name === 'linkConversation')[0],
      async send() {
        findByTestId(render(), 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
        await tick();
      }
    };
  }
  const first = dialog({ hostKind: 'antigravity', backend: 'codex', cwd: '/repo', prompt: 'test' }, 'A');
  if (!linked) first.checkbox().props.onChange({ target: { checked: false } });
  await first.send();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].conversationId, linked ? 'A' : undefined);
  assert.equal(Object.hasOwn(requests[0], 'linkConversation'), false);
  const [saved] = submission.unconfirmed();
  assert.equal(saved.linkConversation, linked);
  assert.equal(saved.conversationId, requests[0].conversationId);
  const retry = dialog(saved, returnConvId);
  assert.equal(retry.checkbox().props.checked, linked);
  if (returnConvId === 'B') {
    assert.match(textOf(retry.render()), /仍归属原对话.*派发新任务/);
    if (rebind) {
      findAll(retry.render(), n => n.type === 'button' && textOf(n) === '改为关联当前对话')[0].props.onClick();
      assert.doesNotMatch(textOf(retry.render()), /仍归属原对话/);
    }
  }
  await retry.send();
  assert.equal(requests.length, 2);
  assert.ok(requests[0].idempotencyKey);
  if (rebind) {
    assert.equal(requests[1].conversationId, 'B');
    assert.notEqual(requests[1].idempotencyKey, requests[0].idempotencyKey);
    assert.deepEqual(submission.unconfirmed(), [saved]);
  } else {
    assert.deepEqual(requests[1], requests[0]);
    assert.deepEqual(submission.unconfirmed(), []);
  }
});
