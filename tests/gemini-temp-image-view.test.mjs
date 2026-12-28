import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { snapshotImagesForUpload } from '../src/backends/gemini-desktop/native-attach.mjs';
import { createTempImageView, gcExpiredTempImageViews } from '../src/backends/gemini-desktop/temp-image-view.mjs';

function fixture(t) {
  const turnDir = realpathSync(mkdtempSync(join(tmpdir(), 'gd-image-')));
  t.after(() => rmSync(turnDir, { recursive: true, force: true }));
  const registryDir = join(turnDir, '.temp-image-views');
  const options = { runId: 'run', sessionId: 'session', turn: 1, turnDir, registryDir };
  const absPath = join(turnDir, 'a.jpg');
  const png = Buffer.from('89504e470d0a1a0a00000000','hex');
  writeFileSync(absPath, png);
  const images = snapshotImagesForUpload([{ absPath, relPath: 'a.jpg' }], join(turnDir,'stage'));
  unlinkSync(absPath);
  const view = createTempImageView(options);
  const batch = view.prepare(images, { round: 0 });
  const file = batch.paths[0], dir = dirname(file), root = dirname(dir);
  const registry = join(registryDir, readdirSync(registryDir)[0]);
  return { view, options, file, dir, root, registry, images, png, batch };
}

test('independent registered snapshots, exact permissions and bigint identity', t => {
  const { view, file, dir, root, registry, images, png, batch, options } = fixture(t);
  assert.match(file, /^\/private\/tmp\/tensa-view-[a-f0-9]{32}\/[a-f0-9]{32}\/[a-f0-9]{32}\.png$/);
  assert.deepEqual(readFileSync(file), png);
  for (const path of [dir, root, file, registry]) assert.equal(lstatSync(path).mode & 0o777, [dir,root].includes(path) ? 0o700 : 0o600);
  const record = JSON.parse(readFileSync(registry));
  assert.equal(record.ino, String(lstatSync(root,{bigint:true}).ino));
  assert.equal(record.batches[0].files[0].dev, String(lstatSync(file,{bigint:true}).dev));
  const next = view.prepare(images, { round: 1 });
  assert.notEqual(dirname(next.paths[0]), dir);
  const resume = createTempImageView({...options, turn:2});
  assert.notEqual(dirname(dirname(resume.prepare(images,{round:0}).paths[0])), root);
  resume.close();
  batch.verify();
  batch.close();
  assert.ok(!existsSync(dir));
  next.verify();
  view.close();
  assert.ok(!existsSync(root) && !existsSync(registry));
});

for (const attack of ['hash','hardlink','symlink','unknown','mode','directory','registry']) {
  test('verify fails closed and cleanup preserves evidence: '+attack, t => {
    const { batch, file, dir, root, registry, view, png } = fixture(t);
    const other = join(dir,'foreign');
    let restore;
    if (attack === 'hash') { writeFileSync(file,Buffer.alloc(png.length)); restore = () => writeFileSync(file,png); }
    if (attack === 'hardlink') { linkSync(file,other); restore = () => unlinkSync(other); }
    if (attack === 'unknown') { writeFileSync(other,'keep'); restore = () => unlinkSync(other); }
    if (attack === 'mode') { chmodSync(root,0o755); restore = () => chmodSync(root,0o700); }
    if (['directory','symlink','registry'].includes(attack)) {
      const path = attack === 'directory' ? dir : attack === 'registry' ? registry : file;
      renameSync(path,path+'.old');
      symlinkSync(path+'.old',path);
      restore = () => { unlinkSync(path); renameSync(path+'.old',path); };
    }
    assert.throws(()=>batch.verify(),{ok:false,code:'image-temp-tampered',phase:'before-send',submitted:false,fallbackSafe:false});
    view.close();
    assert.ok(existsSync(file) && existsSync(registry));
    restore();
    view.close();
    assert.ok(!existsSync(root));
  });
}

test('GC honours protection, expiry and persisted isolation deadline', t => {
  const { view, root, registry, options } = fixture(t);
  const now = Date.now()+7200000;
  const gc = extra => gcExpiredTempImageViews({registryDir: options.registryDir, now, ...extra});
  gc({now:Date.now()});
  gc({protectedRunIds:new Set(['run'])});
  gc({protectedSessionIds:new Set(['session'])});
  assert.ok(existsSync(root));
  view.deferClose({notBefore:now+5000});
  assert.equal(JSON.parse(readFileSync(registry)).notBefore,now+5000);
  gc();
  assert.ok(existsSync(root));
  gc({now:now+5001});
  assert.ok(!existsSync(root) && !existsSync(registry));
});

test('GC refuses a forged inventory or replacement inode, including identical bytes', t => {
  const { root, registry, file, options, png, batch } = fixture(t);
  const original = readFileSync(registry,'utf8');
  const gc = () => gcExpiredTempImageViews({registryDir:options.registryDir,maxAgeMs:0});
  for (const mutate of [
    r => { r.basename = '../elsewhere'; },
    r => { r.ino = '0'; },
    r => { r.batches[0].files[0].name = '../other.png'; },
    r => { r.batches[0].uid++; },
    r => { r.batches[0].files[0].dev = '0'; }
  ]) {
    const forged = JSON.parse(original);
    mutate(forged);
    writeFileSync(registry,JSON.stringify(forged));
    assert.equal(gc(),0);
    assert.ok(existsSync(file));
  }
  writeFileSync(registry,original);
  const saved = join(options.turnDir,'original.png');
  renameSync(file,saved);
  writeFileSync(file,png,{mode:0o600});
  assert.throws(()=>batch.verify(),{code:'image-temp-tampered'});
  assert.equal(gc(),0);
  assert.ok(existsSync(file));
  unlinkSync(file);
  renameSync(saved,file);
  assert.equal(gc(),1);
  assert.ok(!existsSync(root));
});

test('failed staging never changes the registered batch', t => {
  const { images, view, batch, registry } = fixture(t);
  const before = readFileSync(registry);
  writeFileSync(images[0].stagedPath,Buffer.alloc(images[0].bytes));
  assert.throws(()=>view.prepare(images,{round:1}),{code:'image-snapshot-tampered'});
  assert.deepEqual(readFileSync(registry),before);
  batch.verify();
  assert.ok(view.close());
});


function inject(t, method, fail) {
  const original = fs[method];
  const mock = t.mock.method(fs,method,(...args)=>{
    if (fail(...args)) throw Object.assign(Error('out of space'),{code:'ENOSPC'});
    return original(...args);
  });
  syncBuiltinESMExports();
  const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

for (const fault of ['open','write1','write2','write8','reserve','register','commit','fsync']) {
  test('failed preparation rolls back only the new batch: '+fault,t=>{
    const {batch,images,registry,options,view,root,dir}=fixture(t);
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const before=readFileSync(registry,'utf8');
    let n=0;
    const restore = fault==='open' ? inject(t,'openSync',path=>path.startsWith(root+'/') && path.endsWith('.png') && ++n===2)
      : fault.startsWith('write') ? inject(t,'writeFileSync',(_,data)=>Buffer.isBuffer(data) && ++n===Number(fault.slice(-1)))
      : fault==='fsync' ? inject(t,'fsyncSync',()=>++n===1)
      : inject(t,'renameSync',(_,path)=>path===registry && ++n===({reserve:1,register:2,commit:3})[fault]);
    assert.throws(()=>view.prepare(Array(8).fill(images[0]),{round:1}),{code:'image-temp-tampered'});
    restore();
    assert.deepEqual(readdirSync(root),[dir.split('/').at(-1)]);
    assert.equal(readdirSync(options.registryDir).length,1);
    assert.equal(readFileSync(registry,'utf8'),before);
    batch.verify();
    assert.ok(view.close());
  });
}

for (const attack of ['none','soft','hard','replacement','unknown']) {
  test('GC interrupted preparing batch: '+attack,t=>{
    const {registry,root,file,options,dir}=fixture(t);
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const record=JSON.parse(readFileSync(registry));
    assert.equal(record.batches[0].state,'ready');
    record.batches[0].state='preparing';
    writeFileSync(registry,JSON.stringify(record));
    writeFileSync(file,Buffer.alloc(2));
    const other=join(options.turnDir,'saved');
    if (attack==='soft') { renameSync(file,other); symlinkSync(other,file); }
    if (attack==='hard') linkSync(file,other);
    if (attack==='replacement') { renameSync(file,other); writeFileSync(file,'x',{mode:0o600}); }
    if (attack==='unknown') writeFileSync(join(dir,'unknown'),'keep');
    assert.equal(gcExpiredTempImageViews({registryDir:options.registryDir,maxAgeMs:0}),attack==='none'?1:0);
    assert.equal(existsSync(file),attack!=='none');
  });
}

test('failed close registration leaves a consistent, retryable inventory',t=>{
  const {view,batch,images,registry,root}=fixture(t);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const next=view.prepare(images,{round:1});
  const restore=inject(t,'renameSync',(_,path)=>path===registry);
  assert.equal(batch.close(),false);
  restore();
  next.verify();
  assert.ok(batch.close());
  assert.deepEqual(JSON.parse(readFileSync(registry)).batches.map(b=>b.round),[1]);
  assert.ok(view.close());
});

test('persistent registry failure after preparing leaves no new pixels and GC can finish', t => {
  const { view, batch, images, registry, root, dir, options } = fixture(t);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let commits = 0;
  const restore = inject(t, 'renameSync', (_, path) => path === registry && ++commits >= 3);
  assert.throws(() => view.prepare(images, { round: 1 }), { code: 'image-temp-tampered' });
  restore();
  assert.deepEqual(readdirSync(root), [dir.split('/').at(-1)]);
  assert.equal(readdirSync(options.registryDir).length, 1);
  batch.verify();
  assert.equal(gcExpiredTempImageViews({ registryDir: options.registryDir, maxAgeMs: 0 }), 1);
  assert.ok(!existsSync(root));
});

test('GC resumes after old batch removal and failed final registry rename', t => {
  const { view, batch, images, registry, root, file, options } = fixture(t);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const next = view.prepare(images, { round: 1 });
  let commits = 0;
  const restore = inject(t, 'renameSync', (_, path) => path === registry && ++commits === 2);
  assert.equal(batch.close(), false);
  restore();
  assert.ok(!existsSync(file));
  next.verify();
  assert.equal(gcExpiredTempImageViews({ registryDir: options.registryDir, maxAgeMs: 0 }), 1);
  assert.ok(!existsSync(root));
});

test('reservation failure with no spare image descriptors rolls back empty files', t => {
  const { view, batch, images, registry, root, dir } = fixture(t);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let opens = 0;
  const restore = inject(t, 'openSync', path => path.startsWith(root + '/') && ++opens >= 2);
  const before = readFileSync(registry);
  assert.throws(() => view.prepare([...images, ...images], { round: 1 }), { code: 'image-temp-tampered' });
  restore();
  assert.deepEqual(readdirSync(root), [dir.split('/').at(-1)]);
  assert.deepEqual(readFileSync(registry), before);
  batch.verify();
  assert.ok(view.close());
});

// Exit between syscalls, before the normal prepare() catch/finally can roll back.
function crashReservation(t, count) {
  const turnDir = realpathSync(mkdtempSync(join(tmpdir(), 'gd-crash-')));
  const registryDir = join(turnDir, 'registry');
  t.after(() => rmSync(turnDir, {recursive:true,force:true}));
  const absPath = join(turnDir,'image.png');
  writeFileSync(absPath,Buffer.from('89504e470d0a1a0a00000000','hex'));
  const [image] = snapshotImagesForUpload([{absPath,relPath:'image.png'}],join(turnDir,'stage'));
  const child = spawnSync(process.execPath, ['--input-type=module','-e',`
    import fs from 'node:fs';
    import {dirname} from 'node:path';
    import {syncBuiltinESMExports} from 'node:module';
    import {createTempImageView} from './src/backends/gemini-desktop/temp-image-view.mjs';
    const {registryDir,image,count} = JSON.parse(process.argv[1]);
    const view = createTempImageView({runId:'run',sessionId:'session',turn:1,registryDir});
    const first = view.prepare([image],{round:0}).paths[0];
    const root = dirname(dirname(first));
    const {mkdirSync, openSync} = fs;
    let n = 0;
    fs.mkdirSync = (dir,options) => {
      const result = mkdirSync(dir,options);
      if (dirname(dir) === root && count === 0) process.exit(73);
      return result;
    };
    fs.openSync = (path,flags,mode) => {
      const fd = openSync(path,flags,mode);
      if (path.startsWith(root+'/') && (flags & fs.constants.O_CREAT) && ++n === count) process.exit(73);
      return fd;
    };
    syncBuiltinESMExports();
    view.prepare([image,image,image],{round:1});
  `,JSON.stringify({registryDir,image,count})], {encoding:'utf8',timeout:5000});
  assert.equal(child.status,73,child.stderr);
  const registry=join(registryDir,readdirSync(registryDir).find(name=>name.endsWith('.json')));
  const record=JSON.parse(readFileSync(registry));
  assert.match(record.basename,/^tensa-view-[0-9a-f]{32}$/);
  const root=join('/private/tmp',record.basename);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,readdirSync(root).find(name=>name!==record.batches[0].name));
  assert.equal(readdirSync(dir).length,count);
  return {root,dir,registry,record,turnDir,gc:()=>gcExpiredTempImageViews({registryDir,maxAgeMs:0})};
}

for (const count of [0,1,3]) test('reserving GC after crash with '+count+' empty files',t=>{
  const {root,registry,record,gc}=crashReservation(t,count);
  assert.equal(gc(),1);
  assert.equal(record.batches[1].state,'reserving');
  assert.equal(record.batches[1].files.length,3);
  assert.ok(!existsSync(root) && !existsSync(registry));
});

for (const attack of ['unknown','soft','hard','content','file-mode','dir-mode','identity']) {
  test('reserving GC preserves both batches on '+attack,t=>{
    const {root,dir,registry,record,turnDir,gc}=crashReservation(t,1);
    const file=join(dir,readdirSync(dir)[0]);
    const other=join(turnDir,'other');
    if (attack==='unknown') writeFileSync(join(dir,'unlisted'),'');
    if (attack==='soft') {renameSync(file,other);symlinkSync(other,file);}
    if (attack==='hard') linkSync(file,other);
    if (attack==='content') writeFileSync(file,'x');
    if (attack==='file-mode') chmodSync(file,0o644);
    if (attack==='dir-mode') chmodSync(dir,0o755);
    if (attack==='identity') {
      record.batches[1].ino='0';
      writeFileSync(registry,JSON.stringify(record));
    }
    assert.equal(gc(),0);
    assert.ok(existsSync(file) && existsSync(registry));
    assert.ok(existsSync(join(root,record.batches[0].name,record.batches[0].files[0].name)));
  });
}
