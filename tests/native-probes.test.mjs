import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  const old = globalThis.__agysubNativeHost;
  const store = createRpcStore({actionNonce:'first'});
  const calls = [];
  globalThis.__agysubNativeHost = raw => {
    const msg = JSON.parse(raw);
    if (msg.method === 'probes.get') calls.push(msg);
    else store.receive(msg.id, msg.method === 'status.get' ? {pid:msg.nonce} : {sessions:[]});
  };
  t.after(() => {
    store.dispose();
    if (old === undefined) delete globalThis.__agysubNativeHost;
    else globalThis.__agysubNativeHost = old;
  });
  return {store, calls, reply: (i, available) => store.receive(calls[i].id,{probes:{agy:{available}}})};
}

test('a cold probe failure is retried once without the cached result', async t => {
  const {store,calls,reply}=fixture(t);
  const initial=store.loadProbes();
  reply(0,false);
  await initial;
  t.mock.timers.tick(2500);
  assert.deepEqual(calls.map(c=>c.params.force),[false,true]);
  reply(1,false);
  await Promise.resolve();
  t.mock.timers.tick(90000);
  assert.equal(calls.length,2);
});

test('native reconnect refetches prior diagnostics and drops the old response', async t=>{
  const {store,calls,reply}=fixture(t);
  await store.loadStatus();
  const old=store.loadProbes();
  store.reconnect('second');
  await assert.rejects(old,{code:'cdp-reconnected'});
  assert.equal(calls[1].nonce,'second');
  reply(1,true);
  reply(0,false);
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(calls.length,2);
  assert.equal(store.state.probeError,'');
  assert.equal(store.state.probes.agy.available,true);
  assert.equal(store.state.status.pid,'second');
});

test('manual probe and disposal cancel delayed automatic probes',async t=>{
  const {store,calls,reply}=fixture(t);
  for(const force of [false,true,false]){
    const task=store.loadProbes(force);
    reply(calls.length-1,false);
    await task;
    if(force)t.mock.timers.tick(5000);
  }
  store.dispose();
  t.mock.timers.tick(6000);
  assert.equal(calls.length,3);
});
