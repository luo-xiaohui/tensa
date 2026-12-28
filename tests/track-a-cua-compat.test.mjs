import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { runInNewContext } from 'node:vm';
import {
  TOOL_SAMPLES, CONTRACT_TOOLS, HEALTH_INCLUDE, SMOKE_SCRIPT, buildRunScriptArgs, classifyCliFailure,
  identifyCuaBinary, invalidateCuaContract, normalizeWindows, parseDescription, probeCuaContract,
  probeCuaRuntime, validateSample
} from '../src/backends/gemini-desktop/cua-compat.mjs';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { findVisionItem, prepareVision } from '../src/backends/gemini-desktop/vision-ui.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { formatResult, geminiIdle, scriptSizes, verifyCua } from '../scripts/verify-cua-compat.mjs';
import { makeHarness, makeTop } from './gemini-paste-harness.mjs';

const fixtures = new URL('./fixtures/cua/0.77.0/', import.meta.url);
const read = file => readFileSync(new URL(file, fixtures), 'utf8');
const describe = tool => read('describe-' + tool + '.txt');
const health = () => JSON.parse(read('health_report.json'));
const smoke = () => ({ driver_calls: 0, value: { ok: true, hasGetApp: true, hasCall: true, hasSleep: true } });
const window = { app_name: 'Gemini', pid: 123, window_id: 456, title: 'PRIVATE', layer: 0,
  is_on_screen: true, bounds: { width: 900, height: 700 } };
const tree = () => ({
  snapshot_id: 'snap', tree_markdown: makeTop({ title: 'PRIVATE', extra: ['- [4] AXButton (PRIVATE) [id=sidebar.conversation.c]'] }),
  elements: ['title', 'name', 'label'].map((k, i) => ({ [k]: 'PRIVATE', element_index: i, element_token: 'snap:' + i }))
});
const sourceDir = new URL('../src/backends/gemini-desktop/', import.meta.url);
const source = file => readFileSync(new URL(file, sourceDir), 'utf8');
let id = 0;
function fixture() {
  const binaryKey = 'fixture-' + ++id;
  const calls = [], commands = [];
  const f = {
    calls, commands, report: health(), smoke: smoke(), snapshot: tree(), status: read('status.txt'),
    identify: () => ({ binaryKey }), idle: async () => true, pids: async () => [123],
    describe,
    async exec(_bin, args, options) {
      commands.push(args.join(' '));
      assert.ok(options.timeout <= 1500);
      if (args[0] === '--version') return read('version.txt');
      if (args[0] === 'describe') return f.describe(args[1]);
      if (args[0] === 'status') return f.status;
      throw Error('Unexpected command');
    },
    async callCua(tool, args, options) {
      calls.push({ tool, args });
      assert.ok(options.timeoutMs <= 1500);
      if (tool === 'health_report') return f.report;
      if (tool === 'check_permissions') return { accessibility: true, screen_recording: false };
      if (tool === 'list_windows') return { windows: [window] };
      if (tool === 'get_window_state') return f.snapshot;
      if (tool === 'run_script') return args.script === SMOKE_SCRIPT ? f.smoke : { value: true };
      throw Error('Unexpected call');
    }
  };
  return f;
}
const contractFor = f => probeCuaContract('fixture', f);
const probe = async f => probeCuaRuntime('fixture', f.callCua, await contractFor(f), f);
const mutate = (tool, change) => name => {
  const raw = describe(name);
  if (name !== tool) return raw;
  const { schema } = parseDescription(raw);
  change(schema);
  return 'name: ' + name + '\ninput_schema:\n' + JSON.stringify(schema) + '\noutput_schema:\n{}';
};

test('11 sanitized 0.77.0 fixtures and every sample agree in both directions', async () => {
  const files = readdirSync(fixtures);
  assert.equal(files.length, 11);
  for (const file of files) {
    assert.ok(!read(file).includes('/Users/' + userInfo().username + '/'));
    if (!file.startsWith('describe-')) continue;
    const name = file.slice(9, -4);
    const { schema } = parseDescription(read(file));
    assert.ok(TOOL_SAMPLES[name]?.length, name);
    for (const sample of TOOL_SAMPLES[name]) assert.deepEqual(validateSample(schema, sample), [], name);
  }
  const f = fixture(), c = await contractFor(f);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.deprecatedTools, []); // only the unused capture_mode property is deprecated
  assert.equal(c.version, '0.77.0');
  assert.deepEqual(c.limits, { scriptMaxLength: 65536, maxCallsCap: 500, timeoutMsMax: 120000 });
  assert.equal(CONTRACT_TOOLS.length, 6);
  assert.deepEqual(f.commands, ['--version', ...CONTRACT_TOOLS.map(name => 'describe ' + name)]);
  assert.throws(() => parseDescription('{"type":"object"}'));
  assert.deepEqual(validateSample({ type: 'object', required: ['missing'] }, {}), ['$ required']);
});

test('destructive schema changes fail precisely, additive changes and deprecation remain usable', async () => {
  for (const [name, change, reason] of [
    ['get_window_state', s => delete s.properties.include_screenshot, 'additionalProperties'],
    ['run_script', s => { s.properties.timeout_ms.maximum = 94000; }, 'maximum'],
    ['run_script', s => { s.properties.max_calls.minimum = 2; }, 'minimum'],
    ['hotkey', s => { s.properties.keys.minItems = 3; }, 'minItems'],
    ['hotkey', s => { s.properties.delivery_mode.enum = ['background']; }, 'enum'],
    ['hotkey', s => { s.properties.keys.items.type = 'number'; }, 'type'],
    ['list_windows', s => { s.required = ['pid']; }, 'required']
  ]) {
    const f = fixture();
    f.describe = mutate(name, change);
    const result = await probe(f);
    assert.equal(result.state, 'incompatible');
    assert.ok(result.errors.some(e => e.includes(reason)), result.errors);
    assert.equal(result.smoke, 'skipped');
  }
  const f = fixture();
  const extra = mutate('run_script', s => {
    s.properties.future = { type: 'boolean' };
    delete s.properties.script.maxLength;
    delete s.properties.timeout_ms.maximum;
    delete s.properties.max_calls.maximum;
  });
  f.describe = name => name === 'hotkey' ? 'description: DEPRECATED\n' + describe(name) : extra(name);
  f.report.checks.push({ name: 'future', status: 'fail' });
  f.report.checks.find(c => c.name === 'tcc_screen_recording').status = 'fail';
  const c = await contractFor(f);
  assert.deepEqual(c.limits, { scriptMaxLength: 65536, maxCallsCap: 500, timeoutMsMax: 120000 });
  c.schemas.future = {};
  const result = await probe(f);
  assert.equal(result.ok, true);
  assert.deepEqual(result.deprecatedTools, ['hotkey']);
  assert.match(result.warnings.join(), /DEPRECATED/);
});

test('binary identity follows symlinks, replacements and explicit invalidation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'a1-cua-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'driver'), link = join(dir, 'link');
  writeFileSync(path, 'old');
  symlinkSync(path, link);
  const first = await identifyCuaBinary(path);
  assert.deepEqual(first, await identifyCuaBinary(link));
  for (const k of ['realpath', 'dev', 'ino', 'size', 'mtimeMs']) assert.ok(Object.hasOwn(first, k));
  const { exec, commands } = fixture();
  const c = await probeCuaContract(link, { exec });
  assert.equal(c, await probeCuaContract(path, { exec }));
  writeFileSync(path, 'updated');
  const next = await probeCuaContract(path, { exec });
  assert.notEqual(next.binaryKey, c.binaryKey);
  invalidateCuaContract(next);
  assert.notEqual(await probeCuaContract(link, { exec }), next);
  assert.equal(commands.length, 21);
});

test('status is always first, offline is zero calls, smoke is scoped to pid, hash and daemon version', async () => {
  const f = fixture();
  f.status = { rc: 1, stdout: read('status.txt') };
  const offline = await probe(f);
  assert.equal(offline.daemon, 'offline');
  assert.equal(offline.state, 'unavailable');
  assert.deepEqual(f.calls, []);
  f.status = read('status.txt').replace('tool calls: open', 'tool calls: closed');
  const ok = await probe(f);
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(ok).sort(), ('schemaVersion ok state version daemonVersion versionMismatch daemon accessibility ' +
    'axCapability windowServer smoke deprecatedTools capabilities errors warnings checkedAt').split(' ').sort());
  assert.deepEqual(ok.capabilities, { read: true, textNew: true, textReply: true, images: true, launch: true, cursor: true });
  assert.deepEqual(f.calls[0], { tool: 'health_report', args: { include: [
    'binary_version', 'session_active', 'bundle_identity', 'tcc_accessibility', 'ax_capability', 'windowserver_connection'
  ] } });
  assert.ok(!HEALTH_INCLUDE.includes('tcc_screen_recording'));
  assert.deepEqual(await Function('cua', f.calls[1].args.script)({ getApp() {}, call() {}, sleep() {} }), smoke().value);
  await probe(f);
  f.status = f.status.replace('34378', '34379');
  await probe(f);
  f.report.build.exe_sha256 = 'changed';
  await probe(f);
  f.report.driver_version = '0.80.0';
  f.report.schema_version = '2';
  const changed = await probe(f);
  assert.equal(changed.versionMismatch, true);
  assert.equal(changed.ok, true);
  assert.match(changed.warnings.join(), /Restart/);
  assert.match(changed.warnings.join(), /schema/);
  assert.equal(f.calls.filter(c => c.tool === 'run_script').length, 4);
  assert.equal(f.commands.filter(c => c === 'status').length, 6);
});

test('AX, WindowServer and smoke failures fail closed and a failed smoke is never cached', async () => {
  for (const name of ['tcc_accessibility', 'ax_capability', 'windowserver_connection']) {
    const f = fixture();
    f.report.checks.find(c => c.name === name).status = 'fail';
    const r = await probe(f);
    assert.equal(r.state, 'unavailable');
    assert.equal(r.capabilities.textNew, false);
    assert.match(r.errors.join(), new RegExp(name));
  }
  for (const field of ['driver_calls', 'ok', 'hasCall', 'hasSleep', 'hasGetApp']) {
    const f = fixture();
    if (field === 'driver_calls') f.smoke.driver_calls = 1;
    else f.smoke.value[field] = false;
    const r = await probe(f);
    assert.equal(r.smoke, 'fail');
    assert.equal(r.state, 'incompatible');
    f.smoke = smoke();
    assert.equal((await probe(f)).ok, true);
  }
});

test('include retries once only for invalid_arguments, other errors never trigger permission calls', async () => {
  for (const code of ['invalid_arguments', 'authorization_required', 'cua-incompatible']) {
    const f = fixture();
    const call = f.callCua, seen = [];
    f.callCua = async (tool, args, options) => {
      seen.push([tool, args]);
      if (seen.length === 1) throw Object.assign(Error('transport error'), { code });
      return call(tool, args, options);
    };
    const r = await probe(f);
    assert.equal(r.ok, code === 'invalid_arguments');
    assert.equal(seen.length, r.ok ? 3 : 1);
    if (r.ok) assert.deepEqual(seen[1], ['health_report', {}]);
    assert.ok(!f.commands.includes('describe check_permissions'));
  }
  const f = fixture();
  f.report = JSON.parse(read('refused-invalid-args.json'));
  assert.equal((await probe(f)).ok, false);
  assert.deepEqual(f.calls.map(c => c.tool), ['health_report', 'health_report']);
});

test('only explicit Unknown tool permits the legacy non-prompting permission check', async () => {
  for (const variant of ['current', 'legacy', 'missing', 'wrong-type', 'requires-prompt']) {
    const f = fixture();
    f.describe = mutate('check_permissions', s => {
      if (variant !== 'current') delete s.properties.probe_direct_capture;
      if (variant === 'missing') delete s.properties.prompt;
      if (variant === 'wrong-type') s.properties.prompt.type = 'string';
      if (variant === 'requires-prompt') s.properties.prompt.enum = [true];
    });
    const call = f.callCua;
    f.callCua = async (...args) => {
      if (args[0] === 'health_report') throw classifyCliFailure({
        tool: args[0], err: { code: 64 }, stderr: 'Unknown tool: health_report'
      });
      return call(...args);
    };
    const r = await probe(f);
    assert.equal(f.commands.at(-1), 'describe check_permissions');
    assert.equal(r.ok, ['current', 'legacy'].includes(variant));
    if (r.ok) assert.deepEqual(f.calls[0], { tool: 'check_permissions', args: variant === 'current'
      ? { prompt: false, probe_direct_capture: false } : { prompt: false } });
    else assert.deepEqual(f.calls, []);
  }
});

test('static drift guard checks tool names, literal arguments, state options, hotkey chords and every builder', () => {
  const src = new URL('../src/', import.meta.url);
  const files = readdirSync(src, { recursive: true }).filter(n => n.endsWith('.mjs')).map(n => new URL(n, src));
  files.push(new URL('../scripts/verify-cua-compat.mjs', import.meta.url));
  const tools = new Set(), builders = new Set();
  const target = { pid: 123, window_id: 456 };
  function registered(tool, args) {
    tools.add(tool);
    const shape = obj => JSON.stringify(obj, Object.keys(obj).sort());
    assert.ok(TOOL_SAMPLES[tool].some(sample => shape(sample) === shape(args)), tool + ' ' + shape(args));
  }
  for (const file of files) {
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(/\b(?:callCua|cua\.call)\s*\(\s*['"`]([\w-]+)['"`]\s*(?:,\s*|\))/g)) {
      const tool = m[1];
      assert.ok(TOOL_SAMPLES[tool], tool);
      tools.add(tool);
      const literal = code.slice(m.index + m[0].length).match(/^\{(?:[^{}]|\{[^{}]*\})*\}/)?.[0];
      if (!literal) continue; // dynamic args are exercised by the executable probes
      for (const useForeground of [false, true]) {
        const args = runInNewContext('(' + literal + ')', {
          ...target, useForeground, sessionName: 'agy-cua-check', session: 'agy-cua-check',
          driver: { sessionName: 'agy-cua-check' }, w: target, launcherAppPath: 'Custom Gemini.app',
          windowId: 456, targetComp: { snapshotId: 's00000001', index: 2 }
        });
        registered(tool, args);
      }
    }
    for (const m of code.matchAll(/\b(app\.hotkey|app\.getState|readTree)\s*\(\s*(\[[^\]]*\]|\{[^}]*\})/g)) {
      const v = runInNewContext('(' + m[2] + ')', { options: {}, taskTag: 'tag', query: 'text', label: 'item', wantModel: 'model' });
      if (m[1] === 'app.hotkey') registered('hotkey', { ...target, keys: v });
      else {
        if (v.query) v.query = 'AXButton';
        const base = m[1] === 'readTree' ? { timeout_ms: 12000, include_screenshot: false } : {};
        registered('get_window_state', { ...target, ...base, ...v });
      }
    }
    if (file.href.startsWith(sourceDir.href)) {
      for (const m of code.matchAll(/export function (build\w+Script)\(/g)) builders.add(m[1]);
    }
  }
  // B2a replaced callCua('launch_app') with native /usr/bin/open -g -a while keeping launch_app in TOOL_SAMPLES for probe parity.
  const expectedTools = new Set(Object.keys(TOOL_SAMPLES).filter(t => t !== 'launch_app'));
  assert.deepEqual(tools, expectedTools);
  const sizes = scriptSizes();
  assert.ok(builders.size >= 8);
  for (const name of builders) assert.ok(sizes[name] > 0 && sizes[name] < 65536, name);
  for (const bytes of Object.values(sizes)) assert.ok(bytes < 65536);
  assert.equal(source('cua-scripts.mjs').match(/app\.pressKey\("escape"\)/g).length, 2);
});

test('clamp both limits and reject UTF-8 overflow including the generated header before executing', async () => {
  const caps = { limits: { scriptMaxLength: 4, timeoutMsMax: 5000, maxCallsCap: 3 } };
  assert.deepEqual(buildRunScriptArgs({ session: 's', script: '😀', timeoutMs: 0, maxCalls: 999 }, caps),
    { session: 's', script: '😀', timeout_ms: 100, max_calls: 3 });
  assert.deepEqual(buildRunScriptArgs({ script: 'x', timeoutMs: 9999, maxCalls: -1 }, caps),
    { script: 'x', timeout_ms: 5000, max_calls: 1 });
  assert.throws(() => buildRunScriptArgs({ script: '中文' }, caps), { code: 'cua-script-too-large', beforeScript: true });
  const d = new CuaGeminiDriver({ cuaContract: caps });
  d.cursorDisabled = true;
  d.cachedWindow = { pid: 1, windowId: 2 };
  let calls = 0;
  d.callCua = async () => { calls++; };
  await assert.rejects(d._execScriptUnlocked('x', { submitsPrompt: true }), e =>
    e.code === 'cua-script-too-large' && e.beforeScript && !e.submissionUnconfirmed);
  assert.equal(calls, 0);
});

test('CLI pre-script refusals never become uncertain submissions. A script op is never replayed', async t => {
  let stdout, stderr, rc, calls = 0, invalidations = 0;
  const mock = t.mock.method(childProcess, 'execFile', (_bin, args, _opts, done) => {
    calls++;
    assert.deepEqual(args, ['call', 'run_script']);
    done(rc ? Object.assign(Error('failure'), { code: rc }) : null, stdout, stderr);
    return {};
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const d = new CuaGeminiDriver({ cuaBin: process.execPath, onCuaInvalidated: () => invalidations++ });
  const win = { pid: 1, windowId: 2 };
  const run = () => d._execScriptUnlocked('return true', { submitsPrompt: true, pinnedWindow: win });
  d.cursorDisabled = true;
  for (const code of ['security_prompt_protected', 'authorization_required', 'session_owned_by_other_transport']) {
    stdout = JSON.stringify({ status: 'refused', driver_calls: 0, refusal: { code } });
    rc = 0;
    await assert.rejects(run(), e => e.code === code && e.beforeScript === true && !e.submissionUnconfirmed);
  }
  stdout = JSON.stringify({ ...JSON.parse(read('refused-invalid-args.json')), driver_calls: 0 });
  rc = 1;
  d.cachedWindow = win;
  await assert.rejects(run(), e => e.code === 'cua-incompatible' && e.beforeScript === true && !e.submissionUnconfirmed);
  assert.equal(d.cachedWindow, null);
  assert.equal(d.cursorDisabled, false);
  d.findMainWindow = async () => null;
  for (const input of [[1, read('refused-invalid-args.json'), ''], [64, '', 'Unknown tool: run_script']]) {
    [rc, stdout, stderr] = input;
    d.cachedWindow = win;
    d.cursorDisabled = true;
    await assert.rejects(run(), e => !e.beforeScript && e.submissionUnconfirmed === true);
    assert.equal(d.cachedWindow, null);
    assert.equal(d.cursorDisabled, true);
  }
  assert.equal(invalidations, 1);
  d.cursorDisabled = true;
  rc = 1;
  stderr = 'daemon is not running';
  for (const op of ['press_key', 'list_windows', 'verify_state']) {
    for (const stale of ['stale_element_token', 'stale_bare_row']) {
      stdout = JSON.stringify({ error: { op, message: 'PRIVATE ' + stale }, status: 'refused', driver_calls: 0 });
      await assert.rejects(run(), e => !e.beforeScript && e.submissionUnconfirmed === true && e.op === op &&
        e.stale === stale && !e.message.includes('PRIVATE'));
    }
  }
  stdout = JSON.stringify({ status: 'refused', driver_calls: 1, refusal: { code: 'invalid_arguments' } });
  await assert.rejects(run(), e => !e.beforeScript && e.submissionUnconfirmed === true);
  assert.equal(calls, 13);
});

test('vision uses one both-format state and accepts title, name or label only with an exact current token', () => {
  const folder = { path: '/path/f', label: 'f' };
  const script = prepareVision(folder, 'taskInput');
  assert.match(script, /getState\(\{tree_format:'both'.*timeout_ms:8000/);
  assert.match(script, /app\.pressKey\('escape'\)/);
  assert.equal(script.match(/app\.getState/g).length, 2);
  for (const field of ['name', 'label', 'title']) {
    const item = { role: 'AXMenuItem', [field]: 'f', element_index: 23, parent_index: 1, element_token: 's1:23',
      value: folder.path, actions: ['AXPress'] };
    const state = { snapshot_id: 's1', elements: [{ role: 'AXMenu', element_index: 1 }, item] };
    assert.equal(findVisionItem(state, folder), 's1:23');
    for (const override of [{ snapshot_id: 's2' }, { truncated: true }, { degraded_reason: 'screen_locked' }]) {
      assert.equal(findVisionItem({ ...state, ...override }, folder), null);
    }
  }
});

test('paste checks the menu first, renews an invalidated snapshot and refuses a changed row', async () => {
  for (const mode of ['ordinary', 'stale', 'changed']) {
    const h = makeHarness({ onPaste: s => { s.attached = 1; } });
    const call = h.driver.callCua;
    let checked = false;
    h.driver.callCua = async (tool, args) => {
      let script = args.script;
      if (script.includes('const rawPaste =')) {
        checked = true;
        assert.ok(script.indexOf('query: "Paste"') < script.indexOf('let comp = await readComposer(pickInput)'));
        // Make every getState issue a unique snapshot. Simulate an intervening read.
        script = script.replace('const first = await pasteOnce(comp, false);', `
          const get = app.getState.bind(app);
          app.getState = async opts => {
            const st = await get(opts);
            if (${mode === 'changed'}) st.tree_markdown = st.tree_markdown.replace('Assign a task','Assign a task, changed');
            return {...st,snapshot_id:opts.query ? 'intervening' : 'renewed'};
          };
          ${mode === 'ordinary' ? '' : 'await readTree({query:"invalidate"});'}
          const first = await pasteOnce(comp, false);`);
      }
      return call(tool, { script });
    };
    const r = await h.run();
    assert.ok(checked);
    if (mode === 'changed') {
      assert.equal(r.code, 'selection-drifted');
      assert.equal(h.s.hotkeys.length, 0);
    } else {
      assert.equal(r.ok, true, r.message);
      assert.deepEqual(h.s.hotkeys.map(k => k.element_token), [mode === 'stale' ? 'renewed:2' : 'snap-1:2']);
    }
  }
});

test('window recovery excludes sharing indicators even as thumbnails and stops on degraded states', async () => {
  const windows = [window, { ...window, window_id: 22, kind: 'window_sharing_indicator' },
    { ...window, window_id: 23, title: '', bounds: { width: 80, height: 100 }, kind: 'window_sharing_indicator' }];
  assert.deepEqual(normalizeWindows(windows), [window]);
  for (const degraded_reason of ['screen_locked', 'app_unresponsive', null]) {
    const d = new CuaGeminiDriver();
    const reads = [];
    d.callCua = async (tool, args) => {
      if (tool === 'list_windows') return { windows };
      reads.push([tool, args.session, args.window_id]);
      return { degraded_reason, tree_markdown: '' };
    };
    if (degraded_reason) await assert.rejects(d.findMainWindow({ launchIfMissing: true }), { code: degraded_reason });
    else assert.equal(await d.findMainWindow(), null);
    assert.deepEqual(reads, [['get_window_state', d.sessionName, 456]]);
  }
});

test('backend shares the report, resets window/cursor after daemon change and respects both injection hooks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'a1-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture();
  const d = new CuaGeminiDriver({ cuaBin: process.execPath });
  d.callCua = f.callCua;
  const create = hooks => createGeminiDesktopBackend({
    driver: d, paths: getDataPaths(root), adminClient: { health: async () => ({ ok: true }) },
    isScreenLocked: async () => false,
    probeServices: {
      desktopVersion: async () => '1', verifyHelper: () => ({ ok: false, reason: 'fixture' }),
      guardOptions: { launcherAppPath: root, aiTzFile: join(root, 'tz'), exec: async () => '' },
      cuaExec: f.exec, ...hooks
    }
  });
  const backend = create();
  const refresh = () => backend.probe({ desktopDriver: 'cua' }, { forceRefresh: true });
  const first = await refresh();
  assert.equal(first.available, true);
  assert.equal(first.checks.cuaCompat.state, 'ok');
  assert.deepEqual(first.checks.cuaDaemon, { ok: true });
  d.cachedWindow = { pid: 1, windowId: 2 };
  d.cursorDisabled = true;
  f.report.driver_version = '0.81.0';
  const second = await refresh();
  assert.ok(second.warnings.some(w => w.includes('Restart')));
  assert.equal(d.cachedWindow, null);
  assert.equal(d.cursorDisabled, false);
  f.report.checks.find(c => c.name === 'tcc_accessibility').status = 'fail';
  const third = await refresh();
  assert.equal(third.available, false);
  assert.equal(third.checks.cuaCompat.accessibility, 'fail');
  assert.equal(third.checks.cuaDaemon.ok, false);
  let oldCalls = 0;
  const probeCuaDaemon = async () => { oldCalls++; return { windows: [] }; };
  assert.equal((await create({ probeCuaDaemon }).probe()).available, true);
  const both = create({ probeCuaDaemon, probeCuaCompat: async () => third.checks.cuaCompat });
  assert.equal((await both.probe()).available, false);
  assert.equal(oldCalls, 1);
  invalidateCuaContract(d.cuaContract);
});

test('verify T0/T1 are serial, strict upgrades warnings, no live access by default, unknown arguments exit 64', async () => {
  const f = fixture();
  let gates = 0;
  f.idle = async () => { gates++; return true; };
  const result = await verifyCua(['--json'], f);
  assert.equal(result.exitCode, 0);
  assert.equal(result.t2, null);
  assert.deepEqual(f.commands, ['--version', ...CONTRACT_TOOLS.map(n => 'describe ' + n), 'status']);
  assert.deepEqual(f.calls.map(c => c.tool), ['health_report', 'run_script']);
  f.report.driver_version = '0.76.0';
  assert.equal((await verifyCua([], f)).exitCode, 0);
  assert.equal((await verifyCua(['--strict'], f)).exitCode, 1);
  f.status = { rc: 2 };
  const before = f.calls.length;
  assert.equal((await verifyCua(['--live'], f)).exitCode, 2);
  assert.equal(f.calls.length, before);
  assert.equal(gates, 0);
  const bad = fixture();
  assert.equal((await verifyCua(['--launch'], bad)).exitCode, 64);
  assert.deepEqual(bad.commands, []);
  bad.describe = mutate('run_script', s => { s.properties.script.maxLength = 40000; });
  assert.equal((await verifyCua([], bad)).exitCode, 1);
});

test('live verification fails closed on a busy or unreadable queue and checks the running PID before reading', async () => {
  for (const mode of ['busy', 'unknown', 'unreadable', 'not-running', 'unrelated', 'indicator']) {
    const f = fixture();
    let checkedPids = false;
    f.idle = async () => {
      if (mode === 'unreadable') throw Error('PRIVATE');
      return mode === 'unknown' ? undefined : mode !== 'busy';
    };
    f.pids = async () => { checkedPids = true; return mode === 'not-running' ? [] : [mode === 'unrelated' ? 999 : 123]; };
    if (mode === 'indicator') {
      const call = f.callCua;
      f.callCua = async (...args) => args[0] === 'list_windows'
        ? { windows: [{ ...window, kind: 'window_sharing_indicator' }] } : call(...args);
    }
    const result = await verifyCua(['--live'], f);
    assert.equal(result.exitCode, 2);
    assert.ok(!JSON.stringify(result).includes('PRIVATE'));
    assert.equal(checkedPids, ['not-running', 'unrelated', 'indicator'].includes(mode));
    assert.ok(!f.calls.some(c => ['get_window_state', 'launch_app'].includes(c.tool)));
  }
  assert.equal(await geminiIdle(async (_, args) => {
    assert.ok(args.includes('-readonly'));
    assert.match(args.at(-1), /'queued'.*'running'/);
    assert.match(args.at(-1), /queued_follow_up_items/);
    return { stdout: '0\n' };
  }, 'fixture'), false);
});

test('T2 reads one tree only, verifies token round trips, parsers and app methods without exposing data', async () => {
  for (const mode of ['ok', 'stale', 'missing', 'truncated', 'other-page', 'methods']) {
    const f = fixture();
    if (mode === 'stale') f.snapshot.elements[1].element_token = 'old:1';
    if (mode === 'missing') delete f.snapshot.snapshot_id;
    if (mode === 'truncated') f.snapshot.truncated = true;
    if (mode === 'other-page') f.snapshot.tree_markdown = 'PRIVATE';
    f.report.checks[0].message = 'PRIVATE';
    const call = f.callCua;
    f.callCua = async (...args) => {
      const result = await call(...args);
      if (args[0] !== 'run_script' || args[1].script === SMOKE_SCRIPT) return result;
      const app = { getState() {}, hotkey() {}, pressKey() {}, click() {}, setValue() {} };
      if (mode === 'methods') delete app.pressKey;
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      return { value: await new AsyncFunction('cua', args[1].script)({ getApp: async () => app }) };
    };
    const result = await verifyCua(['--live', '--json'], f);
    const reads = f.calls.filter(c => c.tool === 'get_window_state');
    assert.equal(reads.length, 1);
    assert.equal(reads[0].args.tree_format, 'both');
    assert.equal(reads[0].args.include_screenshot, false);
    assert.ok(!f.calls.some(c => c.tool === 'launch_app'));
    assert.equal(result.exitCode, mode === 'ok' ? 0 : ['truncated', 'other-page'].includes(mode) ? 2 : 1);
    if (mode === 'ok') {
      assert.deepEqual(result.t2.labels, { title: 1, name: 1, label: 1 });
      assert.equal(result.t2.sidebarCount, 1);
      assert.equal(result.t2.tokens, 3);
      assert.equal(result.t2.appMethods, true);
    }
    assert.doesNotMatch(JSON.stringify(result) + formatResult(result), /PRIVATE|tree_markdown|snapshot_id|snap:|cua\.getApp|\/Users\/|exe_sha256/);
  }
});

test('verification enforces a shared five second deadline and caps every individual command at 1500 ms', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const f = fixture(), timeouts = [];
  const exec = f.exec;
  f.exec = async (...params) => {
    timeouts.push(params[2].timeout);
    now += Math.min(1100, params[2].timeout);
    return exec(...params);
  };
  const result = await verifyCua(['--live'], f);
  assert.equal(result.exitCode, 2);
  assert.equal(result.elapsedMs, 5000);
  assert.deepEqual(timeouts, [1500, 1500, 1500, 1500, 600]);
  assert.deepEqual(f.calls, []);
});

test('unknown health errors cannot silently become permissions checks or expose details', async () => {
  const f = fixture();
  f.callCua = async () => { throw Error('PRIVATE Unknown tool: unrelated'); };
  const result = await verifyCua(['--json'], f);
  assert.equal(result.exitCode, 2);
  assert.equal(result.t1.daemon, 'unhealthy');
  assert.equal(f.commands.at(-1), 'status');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  const offline = classifyCliFailure({ tool: 'run_script', err: { possibleSend: true }, stderr: 'daemon is not running' });
  assert.ok(!offline.beforeScript);
});
