import assert from 'node:assert/strict';
import test from 'node:test';
import { SUPPORTED_UI_RPC_METHODS, UiRpcRouter, isMutation } from '../src/core/ui-router.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { send as browserSend } from '../src/ui/web/browser.mjs';

const methods = [
  ['gemini.space.status', 'spaceStatus', false],
  ['gemini.space.isolate', 'isolateSpace', true],
  ['gemini.space.recall', 'recallSpace', true]
];

test('old daemons never implicitly advertise space controls', () => {
  const store = createRpcStore();
  for (const [method] of methods) assert.equal(store.supportsMethod(method), false);
  store.state.status = { supportedMethods: ['gemini.space.status'] };
  for (const [method, , mutation] of methods) assert.equal(store.supportsMethod(method), !mutation);
  store.dispose();
});

for (const [method, operation, mutation] of methods) {
  test(method + ' dispatches exactly one no-argument call and rejects untrusted inputs', async () => {
    assert.equal(SUPPORTED_UI_RPC_METHODS.filter(m => m === method).length, 1);
    assert.equal(isMutation(method), mutation);
    const result = { ok: true, state: 'shared-space', canIsolate: true, canRecall: false, busy: false };
    let calls = 0;
    const backend = { async [operation](...args) {
      calls++;
      assert.deepEqual(args, []);
      return result;
    } };
    const orchestrator = { backends: { 'gemini-desktop': backend } };
    const router = new UiRpcRouter({ orchestrator });
    assert.deepEqual(await router.invoke({ method, params: {} }), result);
    for (const params of [null, 0, [], 'x', { pid: 1 }, { windowId: 1 }, { path: '/' }, { command: 'test' }]) {
      assert.equal((await router.invoke({ method, params })).code, 'invalid-params');
    }
    for (const context of [{ hostKind: 'claude' }, { isConsoleSession: false }]) {
      assert.equal((await router.invoke({ method, params: {} }, context)).code, 'forbidden-method');
    }
    const unsupported = { ok: false, code: 'not-supported', message: '当前环境不支持 Gemini 桌面空间切换。' };
    router.settingsStore = { get: () => ({ platforms: { 'gemini-desktop': { enabled: false } } }) };
    assert.deepEqual(await router.invoke({ method }), unsupported);
    assert.deepEqual(await new UiRpcRouter().invoke({ method }), unsupported);
    assert.equal(calls, 1);
  });
}

test('default store timers wait ten seconds for status and thirty for moves', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const store = createRpcStore({ transport: wire => sent.push(JSON.parse(wire)) });
  t.after(() => store.dispose());
  const timedOut = [];
  const pending = methods.map(([method]) => store.request(method, {}).catch(() => timedOut.push(method)));
  const advance = async ms => { t.mock.timers.tick(ms); await Promise.resolve(); };
  await advance(9_999);
  assert.deepEqual(timedOut, []);
  await advance(1);
  assert.deepEqual(timedOut, ['gemini.space.status']);
  await advance(19_999);
  assert.deepEqual(timedOut, ['gemini.space.status']);
  await advance(1);
  await Promise.all(pending);
  assert.deepEqual(timedOut, sent.map(item => item.method));
});

for (const remote of [false, true]) {
  test('authorized CDP context reaches space methods, remote=' + remote, async () => {
    const calls = [];
    const backend = Object.fromEntries(methods.map(([method, op]) => [op, async () => { calls.push(method); return {ok:true}; }]));
    const router = new UiRpcRouter(remote ? { remote: async (route, body) => {
      assert.equal(route, 'ui.rpc');
      calls.push(body.method);
      return {ok:true};
    } } : { orchestrator: {backends:{'gemini-desktop':backend}} });
    for (const [method] of methods) {
      for (const session of [{}, {isConsoleSession:false}, {hostKind:'claude'}]) {
        let reply;
        await router._handleRpc({ ...session, sendRpcReply(id, value, context) {
          assert.equal(context, 1);
          reply = value;
        } }, {id:'test',method,params:{}}, 1);
        if (Object.keys(session).length) assert.equal(reply.code, 'forbidden-method');
        else assert.equal(reply.ok, true);
      }
    }
    assert.deepEqual(calls, methods.map(([method]) => method));
  });
}

for (const transport of ['http','cdp','remote']) {
  test('late space envelope prevents writes over '+transport, async t => {
    t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
    let writes=0, wire;
    const move = async () => {writes++;return {ok:true};};
    const backend=createGeminiDesktopBackend({driver:{},nativeDriver:{isolateSpace:move,recallSpace:move}});
    const owner=new UiRpcRouter({orchestrator:{backends:{'gemini-desktop':backend}}});
    const store=createRpcStore({transport:json=>{wire=JSON.parse(json);}});
    t.after(()=>store.dispose());
    if (transport==='http') {
      const old=globalThis.window;
      globalThis.window={location:{pathname:'/console'}};
      t.after(()=>{if(old===undefined)delete globalThis.window;else globalThis.window=old;});
      t.mock.method(globalThis,'fetch',async(url,opts)=>{
        assert.equal(url,'/api/rpc');
        return Response.json(await owner.invoke(JSON.parse(opts.body),{isConsoleSession:true}));
      });
    }
    for (const method of ['gemini.space.isolate','gemini.space.recall']) {
      const start=Date.now();
      const pending=store.request(method,{}, {timeoutMs:25000});
      t.mock.timers.tick(25001);
      await assert.rejects(pending,/请求超时/);
      let result;
      if (transport==='http') result=await browserSend(method,wire.params,wire.deadlineMs);
      else {
        const router=transport==='remote'?new UiRpcRouter({remote:(name,body)=>{
          assert.equal(name,'ui.rpc');
          return owner.invoke(body);
        }}):owner;
        await router._handleRpc({sendRpcReply:(_,value)=>{result=value;}},wire,1);
      }
      assert.equal(writes,0);
      assert.equal(result.code,'gemini-space-transition-timeout');
      assert.deepEqual(wire.params,{});
      assert.equal(wire.deadlineMs,start+25000);
      assert.equal((await owner.invoke({method,params:{deadlineMs:start}})).code,'invalid-params');
    }
  });
}
