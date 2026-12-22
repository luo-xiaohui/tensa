import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { manage } from '../scripts/universal.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { parse } from 'smol-toml';

function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'agy-install-'));
  const paths=getDataPaths(join(home,'data'));
  const cfg=join(home,'.codex/config.toml'), cli=join(home,'.claude.json');
  mkdirSync(join(home,'.codex'));
  const orig='# keep\n[mcp_servers.existing]\ncommand="other"\n';
  writeFileSync(cfg,orig);
  writeFileSync(cli,'{"permissions":["keep"]}');
  let loaded=false;
  const opt={home,paths,ctl(action){
    if(action==='print'&&!loaded)throw Error('not registered');
    if(action==='bootstrap')loaded=true;
    if(action==='bootout')loaded=false;
  }};
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return {opt,cli,cfg,orig,paths,run:(...args)=>manage(args,opt)};
}
test('installation uses a restricted manifest, preserves edits on upgrade and removes only owned keys',async t=>{
  const {run,cfg,cli,orig,paths}=setup(t);
  const flags=['--codex','--claude','--claude-desktop'];
  await run('--dry-run',...flags);assert.equal(existsSync(paths.stateDir),false);
  await run('--install',...flags);
  assert.equal((await run('--install')).changes.length,0);
  assert.equal(parse(readFileSync(cfg,'utf8')).mcp_servers['tensa'].tool_timeout_sec,300);
  assert.deepEqual((await run('--doctor')).modified,[]);
  await run('--upgrade');
  writeFileSync(paths.stateDb,'preserve');
  const doc=JSON.parse(readFileSync(cli)); doc.recent='keep';writeFileSync(cli,JSON.stringify(doc));
  await run('--upgrade');
  await run('--uninstall');
  assert.equal(readFileSync(cfg,'utf8'),orig);
  assert.deepEqual(JSON.parse(readFileSync(cli)),{recent:'keep',permissions:['keep']});
  assert.equal(readFileSync(paths.stateDb,'utf8'),'preserve');
  assert.equal((await run('--uninstall')).installed,false);
});
test('installer rolls back registration failure and refuses unmanaged keys',async t=>{
  const {opt,run,cfg,cli,orig}=setup(t);
  opt.ctl=()=>{throw Error('bootstrap failed');};
  await assert.rejects(run('--install','--codex','--claude'),/bootstrap failed/);
  assert.equal(readFileSync(cfg,'utf8'),orig);
  assert.equal(readFileSync(cli,'utf8'),'{"permissions":["keep"]}');
  writeFileSync(cfg,orig+'[mcp_servers.tensa]\ncommand="user"');
  await assert.rejects(run('--install','--codex'),/Unmanaged/);
});

test('host metadata changes leave doctor clean, never rewrite settings, and detect actual MCP drift', async t => {
  const {run,cli,cfg}=setup(t);
  await run('--install','--claude','--codex');
  const obj=JSON.parse(readFileSync(cli));
  obj.remoteControlChosenLinks=['example'];
  const live=JSON.stringify(obj,null,4)+'\n';
  const toml=readFileSync(cfg,'utf8')+'\n# unrelated\n';
  writeFileSync(cli,live);
  writeFileSync(cfg,toml);
  assert.deepEqual((await run('--doctor')).modified,[]);
  assert.deepEqual((await run('--dry-run')).changes,[]);
  await run('--upgrade');
  assert.equal(readFileSync(cli,'utf8'),live);
  assert.equal(readFileSync(cfg,'utf8'),toml);
  obj.mcpServers['tensa'].command='different';
  writeFileSync(cli,JSON.stringify(obj));
  writeFileSync(cfg,toml.replace('300','310'));
  assert.deepEqual(new Set((await run('--doctor')).modified),new Set([cfg,cli]));
  await assert.rejects(run('--upgrade'),/modified/i);
  writeFileSync(cli,live);
  writeFileSync(cfg,toml);
  await run('--uninstall');
  assert.deepEqual(JSON.parse(readFileSync(cli)).remoteControlChosenLinks,['example']);
  assert.match(readFileSync(cfg,'utf8'),/# unrelated/);
});

test('single Tensa launcher owns an icon and settings route and uninstalls precisely',async t=>{
  const {opt,run}=setup(t);
  const app=join(opt.home,'Applications','Tensa.app');
  const exe=join(app,'Contents/MacOS/Tensa');
  const logo=join(app,'Contents/Resources/Tensa.icns');
  const {statSync}=await import('node:fs');
  await run('--install','--service-only');
  assert.equal(existsSync(app),false);
  assert.ok((await run('--dry-run','--codex')).changes.includes(exe));
  assert.equal(existsSync(app),false);
  await run('--install','--codex');
  assert.equal(statSync(exe).mode&0o777,0o700);
  const plist=readFileSync(join(app,'Contents/Info.plist'),'utf8');
  assert.match(plist,/Tensa.icns/);
  assert.match(plist,/<string>tensa<\/string>/);
  assert.equal(readFileSync(logo).toString('ascii',0,4),'icns');
  assert.deepEqual((await run('--upgrade')).changes,[]);
  const saved=readFileSync(logo);
  writeFileSync(logo,'edited');
  assert.deepEqual((await run('--doctor')).modified,[logo]);
  await assert.rejects(run('--uninstall'),/File conflict/);
  writeFileSync(logo,saved);
  await run('--uninstall');
  assert.equal(existsSync(app),false);
  mkdirSync(app);
  await assert.rejects(run('--install','--claude-desktop'),/Unmanaged launcher/);
  assert.ok(existsSync(app));
});

test('upgrade removes only the verified older launcher pair and preserves unrelated files',async t=>{
  const {opt,run,paths}=setup(t);
  const {createHash}=await import('node:crypto');
  await run('--install','--service-only');
  const manifest=join(paths.stateDir,'universal-install.json');
  const record=JSON.parse(readFileSync(manifest));
  const apps=join(opt.home,'Applications');
  for(const [name,id] of [['子智能体工作台','workbench'],['子智能体设置','settings']]){
    const base=join(apps,name+'.app/Contents');
    mkdirSync(join(base,'MacOS'),{recursive:true});
    for(const f of ['MacOS/'+id,'Info.plist']){
      const path=join(base,f);
      writeFileSync(path,id);
      record.files[path]={digest:createHash('sha256').update(id).digest('hex'),original:null};
    }
  }
  writeFileSync(manifest,JSON.stringify(record));
  const keep=join(apps,'子智能体工作台.app/keep');
  writeFileSync(keep,'unrelated');
  const old=join(apps,'子智能体设置.app/Contents/MacOS/settings');
  writeFileSync(old,'modified');
  await assert.rejects(run('--upgrade','--codex'),/File conflict/);
  assert.equal(existsSync(join(apps,'Tensa.app')),false);
  writeFileSync(old,'settings');
  await run('--upgrade','--codex');
  assert.equal(existsSync(join(apps,'子智能体设置.app')),false);
  assert.ok(existsSync(join(apps,'Tensa.app/Contents/MacOS/Tensa')));
  assert.equal(readFileSync(keep,'utf8'),'unrelated');
  assert.deepEqual((await run('--dry-run')).changes,[]);
});

test('macOS launcher reports the current release in Finder',async t=>{
  const {run,opt}=setup(t);
  await run('--install','--codex');
  const {PLUGIN_VERSION}=await import('../src/shared/release.mjs');
  const xml=readFileSync(join(opt.home,'Applications/Tensa.app/Contents/Info.plist'),'utf8');
  for (const key of ['CFBundleVersion','CFBundleShortVersionString'])
    assert.ok(xml.includes(`<key>${key}</key><string>${PLUGIN_VERSION}</string>`));
  assert.deepEqual((await run('--dry-run')).changes,[]);
});

test('universal skill install, doctor outdated vs modified detection, conflict protection, and missing-source refusal', async t => {
  const { opt, run, paths } = setup(t);
  const { createHash } = await import('node:crypto');
  const codexSkill = join(opt.home, '.agents/skills/tensa/SKILL.md');
  const claudeSkill = join(opt.home, '.claude/skills/tensa/SKILL.md');
  const repoSkill = readFileSync(join(process.cwd(), 'skills/universal.md'), 'utf8');

  // 1) Claude Desktop alone creates NO local skill files
  await run('--install', '--claude-desktop');
  assert.equal(existsSync(codexSkill), false);
  assert.equal(existsSync(claudeSkill), false);
  await run('--uninstall');

  // 2) Full install writes byte-identical universal.md to both Codex & Claude skill paths
  await run('--install', '--codex', '--claude');
  assert.equal(readFileSync(codexSkill, 'utf8'), repoSkill);
  assert.equal(readFileSync(claudeSkill, 'utf8'), repoSkill);
  const docClean = await run('--doctor');
  assert.deepEqual(docClean.outdated, []);
  assert.deepEqual(docClean.modified, []);
  assert.deepEqual(docClean.missing, []);

  // 3) Simulate previously installed older managed skill (matches manifest digest, differs from repo) -> doctor reports outdated, upgrade refreshes cleanly
  const manifestPath = join(paths.stateDir, 'universal-install.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const oldContent = '---\nname: agy-subagents\n---\nold-version\n';
  const oldDigest = createHash('sha256').update(oldContent).digest('hex');
  writeFileSync(codexSkill, oldContent);
  writeFileSync(claudeSkill, oldContent);
  manifest.files[codexSkill].digest = oldDigest;
  manifest.files[claudeSkill].digest = oldDigest;
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const docOutdated = await run('--doctor');
  assert.deepEqual(new Set(docOutdated.outdated), new Set([codexSkill, claudeSkill]));
  assert.deepEqual(docOutdated.modified, []);
  await run('--upgrade');
  assert.equal(readFileSync(codexSkill, 'utf8'), repoSkill);
  assert.equal(readFileSync(claudeSkill, 'utf8'), repoSkill);
  assert.deepEqual((await run('--doctor')).outdated, []);
  assert.deepEqual((await run('--upgrade')).changes, []);

  // 4) Single-client manual edit -> doctor reports modified (NOT outdated), upgrade refuses atomically leaving Codex untouched
  writeFileSync(claudeSkill, repoSkill + '\n# user custom edit\n');
  const docMod = await run('--doctor');
  assert.deepEqual(docMod.modified, [claudeSkill]);
  assert.deepEqual(docMod.outdated, []);
  await assert.rejects(run('--upgrade'), /File conflict/);
  assert.equal(readFileSync(codexSkill, 'utf8'), repoSkill);
  writeFileSync(claudeSkill, repoSkill);

  // 5) Deleting a managed skill is reported in doctor.missing
  rmSync(codexSkill);
  const docMissing = await run('--doctor');
  assert.deepEqual(docMissing.missing, [codexSkill]);
  writeFileSync(codexSkill, repoSkill);

  // 6) Uninstall removes managed skills cleanly, then an unmanaged pre-existing skill refuses takeover
  await run('--uninstall');
  assert.equal(existsSync(codexSkill), false);
  mkdirSync(join(opt.home, '.agents/skills/tensa'), { recursive: true });
  writeFileSync(codexSkill, '# unmanaged user skill\n');
  await assert.rejects(run('--install', '--codex'), /File conflict/);
  rmSync(codexSkill);

  // 7) Missing or empty skill source fails explicitly before staging
  const missingSource = join(opt.home, 'does-not-exist.md');
  await assert.rejects(
    manage(['--install', '--codex'], { ...opt, skillSource: missingSource }),
    /Missing or empty universal skill source/
  );
});
