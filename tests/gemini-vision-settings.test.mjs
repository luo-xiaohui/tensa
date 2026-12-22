import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SettingsStore, createDefaultSettings, validateSettings} from '../src/shared/profiles.mjs';
import {panelPreferences} from '../src/core/host-scope.mjs';
import {chooseVisionRoute} from '../src/backends/gemini-desktop/vision-folder.mjs';

function sandbox(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'vision-route-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('legacy settings load without migration, paths remain private to the workbench', t=>{
  const root=sandbox(t), file=join(root,'settings.json');
  const old=createDefaultSettings(), p=old.platforms['gemini-desktop'];
  delete p.visionFolders;
  delete p.visionAutoConnect;
  writeFileSync(file,JSON.stringify(old));
  const store=new SettingsStore(file);
  assert.deepEqual(store.get().platforms['gemini-desktop'].visionFolders,[]);
  const next=store.update({platforms:{'gemini-desktop':{visionFolders:[root],visionAutoConnect:false}}},store.get().version);
  assert.deepEqual(new SettingsStore(file).get(),next);
  assert.equal(next.platforms['gemini-desktop'].visionAutoConnect,false);
  assert.deepEqual(next.platforms['gemini-desktop'].visionFolders,[root]);
  assert.ok(!JSON.stringify(panelPreferences(next,'codex')).includes(root));
  for(const bad of [null,'abc',['/'],['/tmp/../a'],['folder'],['/a','/a'],['/a\nb'],['/a\x00'],Array.from({length:13},(_,i)=>'/'+i)]){
    p.visionFolders=bad;
    assert.equal(validateSettings(old).ok,false,JSON.stringify(bad));
  }
});

test('native visibility and read-only snapshots stay separate',t=>{
  const cwd=sandbox(t), dir=join(cwd,'shots');
  mkdirSync(dir);
  writeFileSync(join(dir,'x.png'),'fixture');
  writeFileSync(join(dir,'y.png'),'fixture');
  const opts={cwd,settings:{visionFolders:[dir]},permission:'workspace-write',prompt:'查看截图的配色'};
  const route=patch=>chooseVisionRoute({...opts,...patch});
  assert.deepEqual(route({}),{folder:dir});
  assert.deepEqual(route({prompt:'不要看图，仅修复代码'}),{});
  assert.deepEqual(route({permission:'read-only'}),{});
  assert.deepEqual(route({permission:'read-only',prompt:'查看 shots/y.png'}),{snapshots:['shots/y.png']});
  assert.deepEqual(route({permission:'read-only',prompt:'查看所有截图'}),{snapshots:['shots/x.png','shots/y.png']});
  symlinkSync(join(dir,'x.png'),join(dir,'link.png'));
  assert.deepEqual(route({}),{});
  rmSync(join(dir,'link.png'));
  writeFileSync(join(dir,'.env'),'fixture');
  assert.deepEqual(route({}),{});
});

test('unrelated named files do not select a collection or attach a suffix match',t=>{
  const cwd=sandbox(t);
  writeFileSync(join(cwd,'a.png'),'test');
  const route=prompt=>chooseVisionRoute({cwd,settings:{visionFolders:[cwd]},permission:'read-only',prompt});
  for(const p of ['查看 data.png','查看 other/a.png','查看不存在的 b.PNG']) assert.deepEqual(route(p),{});
  assert.deepEqual(route("查看 'a.png'"),{snapshots:['a.png']});
});

test('relay settings are opt-in, private, distinct from project folders and limited to two',t=>{
  const root=sandbox(t), file=join(root,'settings.json');
  const initial=createDefaultSettings(), p=initial.platforms['gemini-desktop'];
  delete p.relayFolders;
  writeFileSync(file, JSON.stringify(initial));
  const store=new SettingsStore(file);
  assert.deepEqual(store.get().platforms['gemini-desktop'].relayFolders,[]);
  const a=join(root,'A'), b=join(root,'B');
  mkdirSync(a); mkdirSync(b);
  const occupied=join(root,'occupied');
  mkdirSync(occupied); writeFileSync(join(occupied,'note'),'mine');
  const change=dirs=>store.update({platforms:{'gemini-desktop':{relayFolders:dirs}}},store.get().version);
  assert.throws(()=>change([occupied]),/空目录/);
  assert.throws(()=>change([join(root,'missing')]),/空目录/);
  p.visionFolders=[join(root,'project')];
  p.relayFolders=[a,b];
  const saved=store.update({platforms:{'gemini-desktop':p}},store.get().version);
  assert.deepEqual(new SettingsStore(file).get(),saved);
  assert.ok(!JSON.stringify(panelPreferences(saved,'claude')).includes(root));
  writeFileSync(join(a,'in-use'),'still running');
  change([a]);
  change([]);
  for(const bad of [null,{},['/'],['a'],[a,b,join(root,'C')],[a,a],[a,a+'/child'],
    [a,root+'/other/a'],[root+'/Project/sub'],[root+'/.hidden'],[root+'/b\nxxx']]) {
    p.relayFolders=bad;
    assert.equal(validateSettings(initial).ok,false,JSON.stringify(bad));
  }
});
