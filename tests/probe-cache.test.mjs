import test from 'node:test';
import assert from 'node:assert/strict';
import {Orchestrator} from '../src/core/orchestrator.mjs';

function fixture(probe) {
  return Object.assign(Object.create(Orchestrator.prototype), {
    probeCache: {ts:0, value:null},
    settingsStore: {get:()=>({})},
    backends: {agy:{probe}}
  });
}

test('panels share active probes, retry failed checks early and retain healthy results',async()=>{
  let calls=0;
  const host=fixture(async()=>({available:++calls>1}));
  const [a,b]=await Promise.all([host.probeBackends(),host.probeBackends({force:true})]);
  assert.equal(a,b);
  assert.equal(a.agy.available,false);
  assert.equal(await host.probeBackends(),a);
  host.probeCache.ts-=11_000;
  assert.equal((await host.probeBackends()).agy.available,true);
  host.probeCache.ts-=11_000;
  await host.probeBackends();
  assert.equal(calls,2);
  await host.probeBackends({force:true});
  assert.equal(calls,3);
});

test('a late probe cannot overwrite a new settings generation',async()=>{
  let finish;
  const host=fixture(()=>new Promise(resolve=>{finish=resolve;}));
  const old=host.probeBackends();
  host.probeCache={ts:0,value:null};
  host.backends.agy.probe=async()=>({available:true});
  await host.probeBackends();
  finish({available:false});
  assert.equal((await old).agy.available,false);
  assert.equal((await host.probeBackends()).agy.available,true);
});
