import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { createVersionCheck, readVersionCheck } from '../src/backends/gemini-desktop/version-check.mjs';
import { formatDoctorResult } from '../src/cli/format.mjs';
import { parseVersionCheck, versionCheckText } from '../src/shared/gemini-version.mjs';
import { buildGeminiDiagnostics } from '../src/ui/native/components/settings-view.mjs';

const whole = { composer: true, model: true, newChat: true };
const view = (over = {}, rest = {}) => ({ ok: true, complete: true, chatPage: true, controls: { ...whole, ...over }, ...rest });

test('injected drivers isolate version checks and use explicit readers for failure evidence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'version-injected-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let looks = 0;
  const driver = { async checkInterface() { looks++; return view(); } };
  const backendFor = readers => createGeminiDesktopBackend({
    driver, paths: { stateDir: dir, geminiDir: dir },
    adminClient: { health: async () => ({ ok: true }) },
    probeServices: {
      appInstalled: () => false, verifyHelper: () => ({ ok: true }),
      runProbe: async () => ({ ok: true, axTrusted: true }), ...readers
    }
  });
  async function fail(backend) {
    const events = [];
    backend.executeTurn = async () => { throw Object.assign(Error('blocked'), { code: 'draft-present' }); };
    await assert.rejects(backend.execute({ onEvent: e => events.push(e), onStatusLine() {} }), { code: 'draft-present' });
    assert.equal(events.length, 1);
    return events[0].payload;
  }

  const isolated = backendFor({});
  const first = await isolated.probe({}, { forceRefresh: true });
  assert.equal(first.version, 'built-in');
  assert.equal(first.versionCheck, undefined);
  assert.equal((await fail(isolated)).geminiVersion, undefined);
  assert.equal(looks, 0);

  const explicit = backendFor({ desktopVersion: async () => '2.0.0', runningVersion: async () => '1.2.3' });
  const second = await explicit.probe({}, { forceRefresh: true });
  assert.equal(second.pendingVersion, '2.0.0');
  assert.equal(second.versionCheck.result, 'passed');
  assert.equal((await fail(explicit)).geminiVersion, '1.2.3');
  assert.equal(looks, 1);
});

function fixture(t, { version = '1.2.3', looks = [view()], file } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = { version, looks: [...looks], seen: 0, problems: [], clock: 1000, file: file ?? join(dir, 'state', 'check.json') };
  world.open = () => createVersionCheck({
    file: world.file, readVersion: async () => { if (world.version instanceof Error) throw world.version; return world.version; },
    look: async () => { world.seen++; const next = world.looks.length > 1 ? world.looks.shift() : world.looks[0]; if (next instanceof Error) throw next; return next; },
    onProblem: s => world.problems.push(s.missing), sleep: async () => {}, now: () => world.clock
  });
  return world;
}

test('a new version is looked at once, also after a restart, and an unchanged one never', async t => {
  const w = fixture(t);
  const started = [];
  const check = w.open();
  assert.equal((await check.run({ onStart: v => started.push(v) })).result, 'passed');
  await check.run({ onStart: v => started.push(v) });
  await w.open().run();
  assert.deepEqual([w.seen, started], [1, ['1.2.3']]);
  await check.record('1.2.3', ['new', 'image']);
  w.version = '1.2.4';
  const next = await check.run();
  assert.deepEqual([next.version, next.result, next.tasks, w.seen], ['1.2.4', 'passed', {}, 2], 'what worked before the update proves nothing now');
});

test('a restart into another version during the look or during a task leaves no verdict', async t => {
  const w = fixture(t, { looks: [view({ composer: false })] });
  const check = w.open();
  const look = check.run();
  w.version = '1.2.4';
  await look;
  assert.equal(readVersionCheck(w.file).result, '');
  assert.deepEqual(w.problems, []);
  await check.record('1.2.3', ['new']);
  assert.deepEqual(readVersionCheck(w.file).tasks, {}, 'the task began on the old version');
  assert.equal(check.status('1.2.4'), null, 'nothing is known about the new one yet');
});

test('the same missing control is announced once, also when others come and go', async t => {
  const both = view({ composer: false, model: false }), one = view({ composer: false });
  const w = fixture(t, { looks: [both, both, one, one, both, both] });
  const check = w.open();
  for (let i = 0; i < 3; i++) { await check.run(); w.clock += 61_000; }
  await w.open().run();
  assert.equal(w.problems.length, 1);
  assert.deepEqual(readVersionCheck(w.file).missing, ['composer', 'model']);
});

test('asking again by hand does not wait for the next minute', async t => {
  const w = fixture(t, { looks: [view({ composer: false }), view({ composer: false }), view()] });
  const check = w.open();
  assert.equal((await check.run()).result, 'problem');
  assert.equal((await check.run({ force: true })).result, 'passed');
});

test('many callers share one look', async t => {
  const w = fixture(t);
  const check = w.open();
  await Promise.all([check.run(), check.run(), check.run()]);
  assert.equal(w.seen, 1);
});

test('only a control that is missing twice is a problem, and it is reported once per look', async t => {
  const loading = fixture(t, { looks: [view({ composer: false }), view()] });
  assert.equal((await loading.open().run()).result, 'passed');
  assert.deepEqual(loading.problems, []);

  const broken = fixture(t, { looks: [view({ composer: false, model: false }), view({ composer: false })] });
  const check = broken.open();
  const state = await check.run();
  assert.deepEqual([state.result, state.missing, broken.problems], ['problem', ['composer'], [['composer']]]);
  await check.run();
  assert.equal(broken.seen, 2, 'not again at once');
  broken.clock += 61_000;
  await check.run();
  assert.deepEqual([broken.seen, broken.problems.length], [4, 1], 'looked at again, but the user is told once');
  broken.clock += 61_000;
  broken.looks = [view()];
  assert.equal((await check.run()).result, 'passed', 'a problem clears itself when the window is fine again');
});

test('a view that proves nothing is no verdict', async t => {
  for (const look of [new Error('no window'), { ok: false }, view({}, { complete: false }), view({ composer: false }, { chatPage: false }), { ok: true }]) {
    const w = fixture(t, { looks: [look] });
    const check = w.open();
    assert.equal((await check.run()).result, '', JSON.stringify(look));
    assert.deepEqual(w.problems, []);
    w.looks = [view()];
    await check.run();
    assert.equal(w.seen, 1, 'and it is not repeated at every call');
    w.clock += 61_000;
    assert.equal((await check.run()).result, 'passed');
  }
  for (const version of ['', 'x; rm -rf', new Error('not running')]) {
    const w = fixture(t, { version });
    const check = w.open();
    assert.equal(await check.run(), null);
    await check.record(version, ['new']);
    assert.deepEqual([w.seen, readVersionCheck(w.file)], [0, null]);
  }
});

test('real tasks are remembered per version, whichever comes first', async t => {
  const w = fixture(t);
  const check = w.open();
  await check.record('1.2.3', ['new']);
  await check.run();
  await check.record('1.2.3', ['reply', 'image', 'made-up']);
  await check.record('1.2.2', ['new']);
  await check.record('', ['new']);
  const saved = readVersionCheck(w.file);
  assert.deepEqual([saved.result, Object.keys(saved.tasks)], ['passed', ['new', 'reply', 'image']]);
  assert.equal(versionCheckText(saved), 'Gemini 1.2.3：界面检查通过；真实成功过新任务、续聊任务、贴图。');
});

test('damaged notes are ignored, and nothing from them reaches the screen', t => {
  const w = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'version-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const text of ['', '{', '[]', '{"version":"<b>"}']) { writeFileSync(join(dir, 'x'), text); assert.equal(readVersionCheck(join(dir, 'x')), null); }
  const odd = parseVersionCheck(JSON.stringify({ version: '1.2.3', result: 'hacked', missing: ['composer', 'evil'], tasks: { new: 'x', reply: 5 } }));
  assert.deepEqual([odd.result, odd.missing, odd.tasks], ['', [], { reply: 5 }]);
  const empty = parseVersionCheck('{"version":"1.2.3","result":"problem","missing":["bad"]}');
  assert.equal(empty.result, '', 'a problem without a name would read as half a sentence');
  assert.equal(versionCheckText(null), '');
  assert.ok(w);
});

test('settings and doctor say what was checked and what was not', () => {
  const problem = { version: '1.2.3', result: 'problem', missing: ['composer', 'model'], tasks: {} };
  assert.equal(versionCheckText({ ...problem, tasks: { new: 1 } }), 'Gemini 1.2.3：界面里认不出输入框、模型按钮，派任务可能失败。不过这个版本上真实成功过新任务。');
  const bad = buildGeminiDiagnostics({ policy: {}, probe: { available: true, versionCheck: problem } });
  assert.equal(bad.versionProblem, 'Gemini 1.2.3：界面里认不出输入框、模型按钮，派任务可能失败。');
  const good = buildGeminiDiagnostics({ policy: {}, probe: { available: true, pendingVersion: '1.2.4', versionCheck: { ...problem, result: 'passed', missing: [] } } });
  assert.equal(good.versionProblem, '');
  assert.match(good.versionLine, /界面检查通过.*1\.2\.4 已下载，重启 Gemini 后生效/);
  assert.equal(buildGeminiDiagnostics({ policy: {}, probe: { available: true } }).versionLine, '');
  assert.match(formatDoctorResult({ geminiVersion: versionCheckText(problem), platform: 'darwin' }, { color: false }), /认不出输入框/);
});

test('the look finds the window anew, only reads, and stays silent about windows that cannot be judged', async () => {
  const main = { pid: 43, windowId: 8, main: true, hasComposer: true, hasSidebar: true, subrole: 'AXStandardWindow', width: 900, height: 800, minimized: false };
  const look = async candidates => {
    const calls = [];
    // The remembered window belongs to the Gemini that was running before the update.
    const runtime = { autoLaunch: true, cachedWindow: { pid: 42, windowId: 7 }, withGuiLock: fn => fn(), ensureIpPreflight: async () => assert.fail('no preflight'),
      dispatchNewTask: () => assert.fail('no fallback'), launchGemini: () => assert.fail('no launch') };
    const driver = createNativeDriver(runtime, { sleep: async () => {}, runHelper: async (cmd, args) => { calls.push([cmd, args.windowId, args.allowFocus]);
      return cmd === 'discover' ? { ok: true, candidates, discoveryComplete: true } : { ok: true, md: '', complete: true, chatPage: true, controls: whole }; } });
    return { seen: await driver.checkInterface(), calls };
  };
  const good = await look([main]);
  assert.deepEqual([good.seen.ok, good.seen.controls, good.calls], [true, whole, [['discover', undefined, undefined], ['snapshot', 8, undefined]]]);
  for (const candidates of [[], [{ ...main, minimized: true }], [{ ...main, authSeen: true, hasComposer: false, hasSidebar: false }], [{ ...main, connectorPageSeen: true, hasComposer: false }]]) {
    const { seen, calls } = await look(candidates);
    assert.deepEqual([seen.ok, calls.length], [false, 1], JSON.stringify(candidates));
  }
});
