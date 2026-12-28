import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBackendCapabilities } from '../src/core/orchestrator-queries.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { discoverCodexMcpNames, createCodexBackend, parseCodexModelsCache, validateCodexImages } from '../src/backends/codex/index.mjs';
import { readModelModalities } from '../src/backends/codex/app-server.mjs';
import { normalizeRateLimits } from '../src/core/quota-guard.mjs';
import { summarizeModels } from '../src/core/host-scope.mjs';
import { isolationArgs, modalitiesFor, readCodexCompactLimit, supportsImages } from '../src/backends/codex/config.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-b2-'));
  const bin = join(cwd, 'codex'), image = join(cwd, 'photo.png');
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = cwd;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(image, 'test');
  writeFileSync(join(cwd, 'config.toml'), 'model_auto_compact_token_limit=135000');
  writeFileSync(join(cwd, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6', input_modalities: ['text','image'] }, { slug: 'gpt-5' }
  ] }));
  writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = x => fs.appendFileSync('trace', JSON.stringify(x)+'\n');
const send = x => console.log(JSON.stringify(x));
log(args);
if (args[0] === 'exec') {
  send({ type:'thread.started', thread_id:'T' });
  const item = {id:'e',type:'context_compaction',summary:'private'};
  for (const type of ['item.started','item.completed','item.completed']) send({type,item});
  send({type:'turn.completed',usage:{input_tokens:1,output_tokens:2}});
  process.stdin.resume();
} else {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id,method,params} = JSON.parse(line);
    log(method);
    const reply = result => send({id,result});
    const note = (method,data) => send({method,params:{threadId:'T',turnId:'U',...data}});
    if (method === 'initialize') reply({userAgent:'codex-cli/0.174.0'});
    if (method === 'config/read') reply({config:{web_search:'disabled',features:{memories:false},notify:[],model_auto_compact_token_limit:89000}});
    if (method === 'model/list' && params.cursor && fs.existsSync('timeout')) return;
    if (method === 'model/list') {
      const entry = fs.existsSync('modalities.json')
        ? JSON.parse(fs.readFileSync('modalities.json')) : {input_modalities:['text']};
      reply(params.cursor
        ? {data:[{id:'gpt-6', ...entry}]}
        : {data:[{model:'gpt-5',inputModalities:['text','image']}],nextCursor:'second'});
    }
    if (['thread/start','thread/resume','thread/fork'].includes(method)) reply({thread:{id:'T'},model:params.model || 'local',cwd:params.cwd,
      approvalPolicy:'never',sandbox:{type:'readOnly'}});
    if (method === 'turn/start') {
      reply({turn:{id:'U'}});
      note('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:8,cachedInputTokens:3,outputTokens:2},modelContextWindow:150000}});
      const item = {type:'contextCompaction',id:'c',summary:'private'};
      note('item/started',{item});
      note('item/completed',{item});
      note('turn/completed',{turn:{id:'U',status:'completed',items:[item]}});
    }
  });
}
`, { mode: 0o700 });
  const paths = getDataPaths(join(cwd, 'data'));
  const backend = createCodexBackend({ codexBin: bin, paths });
  const settings = createDefaultSettings();
  settings.platforms.codex.experimentalAppServer = false;
  const events = [], usage = [], phases = [];
  const run = (transport, extra = {}) => backend.execute({
    runId: 'r', prompt: 'test', permission: 'read-only', effectiveCwd: cwd, model: 'gpt-5',
    startFingerprint: { transport }, settings, signal: AbortSignal.timeout(5000),
    modelWindows: new ModelWindowRegistry(paths.modelWindowsJson),
    registerAbortHandler() {}, onProcessLaunched() {}, onBackendSessionId() {},
    onStatusLine: (_, p) => phases.push(p), onEvent: e => events.push(e), onUsage: u => usage.push(u),
    ...extra
  });
  return { run, events, usage, phases, cwd, image, backend,
    trace: () => readFileSync(join(cwd, 'trace'), 'utf8').trim().split('\n').map(JSON.parse) };
}

for (const transport of ['exec','app-server']) {
  for (const [mode, options] of [['ordinary',{}],['oneShot',{oneShot:true}],['ephemeral',{ephemeral:true}]]) {
    test(transport + ' ' + mode + ' isolates memories and notifications, preserves telemetry and replay identity', async t => {
      const f = fixture(t);
      const sessions = [];
      const result = await f.run(transport, { ...options, images:[f.image], onBackendSessionId: id => sessions.push(id) });
      assert.deepEqual(sessions, mode === 'ephemeral' ? [] : ['T']);
      assert.equal(result.status, 'completed', JSON.stringify(result));
      const args = f.trace()[0];
      for (const flag of ['features.memories=false','notify=[]']) {
        assert.equal(args.filter(a => a === flag).length, 1);
        assert.equal(args[args.indexOf(flag)-1], '-c');
      }
      assert.equal(args.includes('history.persistence="none"'), mode === 'ephemeral');
      assert.ok(args.includes('approval_policy="never"'));
      assert.ok(args.includes('web_search="disabled"'));
      assert.equal(f.usage.at(-1).compactWindow, transport === 'exec' ? 135000 : 89000);
      assert.equal(f.events.filter(e => e.type === 'compact_boundary').length, 1);
      assert.doesNotMatch(JSON.stringify(f.events), /private/);
      assert.ok(f.phases.includes('compacting'));
      assert.equal(f.phases[f.phases.indexOf('compacting')+1], 'running');
      if (transport === 'app-server') assert.equal(f.backend.getModels().find(m => m.id === 'gpt-6').supportsImages, false);
    });
  }
}

test('page two text-only overrides cache before dispatch and remains available to exec', async t => {
  const f = fixture(t);
  const opts = { images:[f.image], model:'gpt-6' };
  await assert.rejects(f.run('app-server', opts), { code:'invalid-images' });
  assert.equal(f.trace().filter(x => x === 'model/list').length, 2);
  assert.ok(!f.trace().includes('thread/start'));
  assert.ok(!f.trace().includes('turn/start'));
  const settings = createDefaultSettings();
  const orch = { settingsStore: { get: () => settings }, backends: { codex: f.backend } };
  for (const [model, expected] of [['gpt-6', false], ['gpt-5', true], ['unknown', true]]) {
    settings.platforms.codex.defaultModel = model;
    const capabilities = await getBackendCapabilities(orch, { codex: f.backend.getModels() });
    assert.equal(capabilities.codex.supportsImages, expected);
  }
  await assert.rejects(f.run('exec', opts), { code:'invalid-images' });
  assert.equal(f.trace().filter(Array.isArray).length, 1);
});

test('complete pages with empty, missing or invalid modalities preserve text-only until explicit image support', async t => {
  const f = fixture(t);
  const opts = { images: [f.image], model: 'gpt-6' };
  const file = join(f.cwd, 'modalities.json');
  await assert.rejects(f.run('app-server', opts), { code: 'invalid-images' });
  for (const entry of [{ inputModalities: [] }, {}, { inputModalities: ['image', null] }]) {
    writeFileSync(file, JSON.stringify(entry));
    await assert.rejects(f.run('app-server', opts), { code: 'invalid-images' });
    await assert.rejects(f.run('exec', opts), { code: 'invalid-images' });
  }
  assert.equal(f.trace().filter(x => x === 'model/list').length, 8);
  assert.ok(!f.trace().includes('thread/start'));
  writeFileSync(file, JSON.stringify({ inputModalities: ['text', 'image'] }));
  for (const transport of ['app-server', 'exec']) assert.equal((await f.run(transport, opts)).status, 'completed');
});

test('refreshing other models does not extend an expired text-only observation', async t => {
  const f = fixture(t);
  const opts = { images: [f.image], model: 'gpt-6' };
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  await assert.rejects(f.run('app-server', opts), { code: 'invalid-images' });
  writeFileSync(join(f.cwd, 'modalities.json'), '{}');
  offset = 23 * 3600_000;
  await assert.rejects(f.run('app-server', opts), { code: 'invalid-images' });
  offset = 25 * 3600_000;
  for (const transport of ['exec', 'app-server']) assert.equal((await f.run(transport, opts)).status, 'completed');
});

test('offline, legacy cache, bad modalities, pagination cycles and strict ephemeral flag', async t => {
  const f = fixture(t);
  for (const inputModalities of [null, undefined, [], 'text', ['unknown'], [null], [5], {}, ['image','text']]) {
    assert.equal(supportsImages(inputModalities), true);
    assert.equal(validateCodexImages([f.image], f.cwd, { inputModalities }).length, 1);
  }
  assert.throws(() => validateCodexImages([f.image], f.cwd, { inputModalities:['text'] }), {code:'invalid-images'});
  assert.equal(parseCodexModelsCache({models:[{slug:'x',input_modalities:['text']} ]})[0].supportsImages, false);
  assert.equal(isolationArgs('true').includes('history.persistence="none"'), false);
  assert.equal((await readModelModalities({request() { throw Error('offline'); }})).modalities.size, 0);
  let calls = 0;
  const result = await readModelModalities({ request() {
    calls++;
    return { data:[{id:'x', inputModalities:['text']}, {id:'old'}], next_cursor:'again' };
  } });
  assert.equal(calls, 2);
  assert.equal(result.complete, false);
  assert.deepEqual([...result.modalities], [['x',['text']]]);
});

test('CODEX_HOME bounded compact config and malformed MCP sections', t => {
  const { cwd } = fixture(t);
  const file = join(cwd, 'config.toml');
  assert.equal(readCodexCompactLimit(), 135000);
  rmSync(file);
  assert.equal(readCodexCompactLimit(), null);
  for (const value of ['[', 'false', '"123"', '1.5', '-1', '9007199254740992', '123 #'+ 'a'.repeat(1024 ** 2)]) {
    writeFileSync(file, 'model_auto_compact_token_limit=' + value);
    assert.equal(readCodexCompactLimit(), null);
  }
  for (const value of ['"abc"', '1', '[{}]', '{ bad = false, broken = [] }']) {
    writeFileSync(file, 'mcp_servers=' + value);
    assert.deepEqual([...discoverCodexMcpNames()], []);
  }
});

test('case-insensitive input modalities and host-safe booleans per model', () => {
  assert.deepEqual(modalitiesFor({ inputModalities:[' TEXT ', 'text'] }), ['text']);
  assert.deepEqual(modalitiesFor({ input_modalities:['Text', 'IMAGE'] }), ['text','image']);
  assert.equal(supportsImages(['TEXT']), false);
  assert.equal(supportsImages(['Text','IMAGE']), true);
  for (const bad of [[], [''], ['foo'], [null]]) assert.equal(modalitiesFor({ inputModalities:bad }), undefined);
  const catalog = summarizeModels({ codex: [false, true, 'false'].map((supportsImages, i) =>
    ({ id:'m'+i, supportsImages, secret:'omit' })) });
  assert.deepEqual(catalog.codex, [{id:'m0',efforts:[],supportsImages:false},
    {id:'m1',efforts:[],supportsImages:true}, {id:'m2',efforts:[]}]);
});

test('second-page timeout preserves previous text-only discovery for both transports', async t => {
  const f = fixture(t);
  const opts = { images:[f.image], model:'gpt-6' };
  await assert.rejects(f.run('app-server', opts), { code:'invalid-images' });
  writeFileSync(join(f.cwd,'timeout'), '');
  await assert.rejects(f.run('app-server', opts), { code:'invalid-images' });
  assert.equal(f.trace().filter(x => x === 'model/list').length, 4);
  assert.equal(f.backend.getModels().find(m => m.id === 'gpt-6').supportsImages, false);
  await assert.rejects(f.run('exec', opts), { code:'invalid-images' });
  assert.ok(!f.trace().includes('thread/start'));
});

test('implicit thread model falls back to local text-only cache before turn/start', async t => {
  const f = fixture(t);
  writeFileSync(join(f.cwd,'models_cache.json'), JSON.stringify({ models:[{slug:'local', input_modalities:['TEXT']}] }));
  await assert.rejects(f.run('app-server', { images:[f.image], model:'' }), { code:'invalid-images' });
  assert.ok(f.trace().includes('thread/start'));
  assert.ok(!f.trace().includes('turn/start'));
});

for (const op of ['resume','fork']) {
  test(op + ' keeps isolation flags before the exec subcommand and preserves session identity', async t => {
    const f = fixture(t);
    const opts = op === 'resume' ? { isResume:true, backendSessionId:'T', ephemeral:true }
      : { isFork:true, forkFromBackendSessionId:'parent' };
    for (const transport of ['exec','app-server']) {
      const ids = [];
      const result = await f.run(transport, { ...opts, onBackendSessionId:id => ids.push(id) });
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.deepEqual(ids, ['T']);
      const args = f.trace().filter(Array.isArray).at(-1);
      assert.ok(!args.includes('--ephemeral') && !args.includes('history.persistence="none"'));
      const i = args.indexOf('features.memories=false');
      assert.deepEqual(args.slice(i-1,i+3), isolationArgs(false));
      if (transport === 'exec') {
        assert.ok(i+2 < args.indexOf(op));
        assert.deepEqual(args.slice(-3), [op, op === 'resume' ? 'T' : 'parent', '-']);
      } else assert.ok(f.trace().includes('thread/'+op));
    }
  });
}

test('quota windows preserve minutes and label only exact units', () => {
  for (const [minutes,label] of [[0,''],[null,''],[-1,''],['bad',''],[90,'90m'],[1440,'1d'],[43200,'30d'],[300,'5h']]) {
    const input = { usedPercent:10, windowDurationMins:minutes };
    for (const w of normalizeRateLimits({ primary:input, secondary:input }).windows) {
      assert.equal(w.windowMinutes, label ? minutes : null);
      assert.equal(w.label, label);
    }
  }
});

test('model discovery distinguishes a natural end from an error or the page cap', async () => {
  const empty = await readModelModalities({ request:() => ({data:[], nextCursor:null}) });
  assert.deepEqual(empty, {modalities:new Map(), complete:true});
  let pages = 0;
  const capped = await readModelModalities({ request:() => ({data:[], nextCursor:String(++pages)}) });
  assert.equal(pages, 32);
  assert.equal(capped.complete, false);
  const partial = await readModelModalities({ request:(_, {cursor}) => {
    if (cursor) throw Error('timeout');
    return {data:[{id:'new',inputModalities:['TEXT']}],nextCursor:'2'};
  } });
  assert.deepEqual(partial, {modalities:new Map([['new',['text']]]),complete:false});
});
