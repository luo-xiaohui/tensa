import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { formatCliError } from '../src/cli/errors.mjs';
import { adopt, assertOwnedInstall, createStore, deploy, recover, rollback, runningAppVersion } from '../scripts/deploy-local.mjs';
import {
  acceptInstalled, cleanHostEnv, createChallenge, digitsPng, installedStateDb, judge, runReader, waitForAcceptance
} from '../scripts/live-acceptance.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');

async function harness(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-deploy-'));
  const storeDir = mkdtempSync(join(tmpdir(), 'tensa-deploy-store-'));
  t.after(() => [dir, storeDir].forEach(path => rmSync(path, { recursive: true, force: true })));
  const world = { build: 'old', next: 'new', schema: 8, commit: 'c0', dirty: false, owned: true, installs: [], tested: 0, clock: 0, epoch: 1, logs: [] };
  const names = {};
  const make = build => {
    const file = join(dir, `${build}.pkg`), sha256 = digest(`archive ${build}`);
    writeFileSync(file, `archive ${build}`);
    names[sha256] = build;
    return { file, sha256, buildId: build, version: '1.0.1', schema: world.schema };
  };
  const deps = {
    store: createStore(storeDir), log: text => world.logs.push(text), now: () => 'now', geminiVersion: () => '1',
    clock: () => world.clock, sleep: async ms => { world.clock += ms; },
    assertOwned() { if (!world.owned) throw Object.assign(Error('elsewhere'), { code: 'plugin-not-linked' }); },
    source: () => ({ commit: world.commit, dirty: world.dirty }),
    package: () => make(world.next), packaged: () => make('old'), test: () => { world.tested++; },
    settleInstaller: () => false,
    install(path) { world.build = names[digest(readFileSync(path))]; world.installs.push(world.build); world.epoch++; },
    live: () => ({ sha256: digest(`archive ${world.build}`), buildId: world.build, epoch: world.epoch }),
    accept: () => ({ ok: true, steps: [{ name: 'new', state: 'passed' }] })
  };
  await adopt(deps);
  world.commit = 'c1';
  return { deps: Object.assign(deps, overrides), world };
}

test('a build goes live only after tests and real tasks pass, and rollback returns to the previous one', async t => {
  const { deps, world } = await harness(t);
  assert.equal((await deploy(deps)).buildId, 'new');
  assert.deepEqual([world.tested, world.build, world.installs], [1, 'new', ['new']]);
  const state = deps.store.read();
  assert.deepEqual([state.current.buildId, state.current.commit, state.pending], ['new', 'c1', null]);
  assert.equal((await deploy(deps)).unchanged, true);
  assert.equal(world.tested, 1);
  await rollback(deps);
  assert.equal(world.build, 'old');
  await assert.rejects(rollback(deps), { code: 'no-rollback-archive' });
});

test('nothing is installed when a precondition or the test suite fails', async t => {
  const cases = [
    [{}, { dirty: true }, 'dirty-worktree'],
    [{}, { schema: 9 }, 'schema-change'],
    [{ test() { throw Object.assign(Error('red'), { code: 'command-failed' }); } }, {}, 'command-failed']
  ];
  for (const [overrides, change, code] of cases) {
    const { deps, world } = await harness(t, overrides);
    Object.assign(world, change);
    await assert.rejects(deploy(deps), { code });
    assert.deepEqual(world.installs, [], code);
    assert.ok(!deps.store.read().pending, code);
  }
  const { deps, world } = await harness(t);
  deps.test = () => { world.commit = 'c2'; };
  await assert.rejects(deploy(deps), { code: 'source-changed' });
  assert.deepEqual(world.installs, []);
});

test('no command touches an installation this checkout does not manage', async t => {
  const { deps, world } = await harness(t);
  const state = deps.store.read();
  deps.store.write({ ...state, pending: { ...state.current, buildId: 'new' } });
  world.owned = false;
  for (const action of [deploy, recover, rollback, adopt]) {
    await assert.rejects(action(deps), { code: 'plugin-not-linked' });
  }
  assert.deepEqual(world.installs, []);
});

test('an unchanged commit is only reported when the accepted archive is really running', async t => {
  const { deps, world } = await harness(t);
  await deploy(deps);
  for (const build of ['other', '']) {
    world.build = build;
    const before = world.installs.length;
    await assert.rejects(deploy(deps), { code: 'live-drifted' });
    assert.equal(world.installs.length, before);
    assert.ok(!deps.store.read().pending);
  }
  await rollback(deps);
  assert.equal(world.build, 'new');
});

test('adopting requires the exact archive that is installed', async t => {
  const { deps, world } = await harness(t);
  deps.store.write({});
  // Same build ID, different bytes.
  deps.live = () => ({ sha256: digest('rebuilt'), buildId: 'old' });
  await assert.rejects(adopt(deps), { code: 'wrong-build' });
  assert.equal(deps.store.read().current, undefined);
  assert.deepEqual(world.installs, []);
});

test('an unproven build is always replaced by the accepted one', async t => {
  const failures = {
    'acceptance-failed': { accept: () => ({ ok: false, steps: [{ name: 'image', state: 'failed' }] }) },
    'call-failed': { accept() { throw Object.assign(Error('no service'), { code: 'call-failed' }); } }
  };
  for (const [code, overrides] of Object.entries(failures)) {
    const { deps, world } = await harness(t, overrides);
    await assert.rejects(deploy(deps), err => err.code === code && err.rolledBack === true);
    assert.deepEqual(world.installs, ['new', 'old']);
    const state = deps.store.read();
    assert.deepEqual([state.current.buildId, state.pending, state.lastFailure.code], ['old', null, code]);
  }
  // The installer reports success but an older process is still answering.
  const { deps, world } = await harness(t);
  const install = deps.install;
  deps.install = path => { install(path); if (world.build === 'new') world.build = 'stale'; };
  await assert.rejects(deploy(deps), err => err.code === 'wrong-build' && err.rolledBack === true);
  assert.equal(world.build, 'old');
});

test('another upgrade during acceptance invalidates the result', async t => {
  const { deps, world } = await harness(t);
  deps.accept = () => { world.build = 'third'; return { ok: true, steps: [] }; };
  await assert.rejects(deploy(deps), err => err.code === 'live-changed' && err.rolledBack === true);
  assert.equal(world.build, 'old');
  assert.equal(deps.store.read().current.buildId, 'old');

  // A detour that ends on the same build still means other code may have answered.
  const detour = await harness(t);
  detour.deps.accept = () => { detour.world.epoch += 2; return { ok: true, steps: [] }; };
  await assert.rejects(deploy(detour.deps), { code: 'live-changed' });
});

test('a busy service is waited for, both going forward and on the way back', async t => {
  const { deps, world } = await harness(t, { accept: () => ({ ok: false, timedOut: true, steps: [] }) });
  const install = deps.install;
  let refusals = 0;
  deps.install = path => {
    if (refusals++ % 4 !== 3) throw Error(refusals % 2 ? 'Running owner busy. Drain timed out. Retry when idle.' : 'Cannot acquire owner.lock.db exclusive lock');
    install(path);
  };
  await assert.rejects(deploy(deps), err => err.code === 'acceptance-failed' && err.rolledBack === true);
  assert.deepEqual(world.installs, ['new', 'old']);

  // It never becomes idle: nothing was switched, so nothing has to be put back.
  const stuck = await harness(t, { install() { throw Error('Owner busy.'); } });
  await assert.rejects(deploy(stuck.deps), err => /busy/.test(err.message) && err.rolledBack === true);
  assert.equal(stuck.world.build, 'old');
  assert.ok(!stuck.deps.store.read().pending);
});

test('the translated messages of the installer are understood too', async t => {
  const said = code => Error(`node tensa.mjs 失败（退出码 1）。\n错误：${formatCliError({ code })}\n回滚结果：{"status":"rolled-back","restored":true}`);
  const { deps, world } = await harness(t, { accept: () => ({ ok: false, timedOut: true, steps: [] }) });
  const install = deps.install;
  const refusals = [said('service-busy'), null, said('service-busy'), said('file-conflict'), null];
  const forced = [];
  deps.install = (path, { force } = {}) => {
    const refusal = refusals.shift();
    if (refusal) throw refusal;
    forced.push(force);
    install(path);
  };
  await assert.rejects(deploy(deps), err => err.code === 'acceptance-failed' && err.rolledBack === true);
  assert.deepEqual(world.installs, ['new', 'old']);
  assert.deepEqual(forced, [false, true]);
});

test('an interrupted or failed way back is finished by the next run', async t => {
  const { deps, world } = await harness(t, { accept: () => ({ ok: false, steps: [] }) });
  const install = deps.install;
  let broken = true;
  deps.install = path => {
    if (broken && world.installs.length === 1) throw Error('disk full');
    install(path);
  };
  await assert.rejects(deploy(deps), { code: 'rollback-failed' });
  assert.equal(world.build, 'new');
  assert.equal(deps.store.read().pending.buildId, 'new');
  broken = false;
  assert.equal(await recover(deps), true);
  assert.equal(world.build, 'old');
  assert.equal(deps.store.read().pending, null);
  assert.equal(await recover(deps), false);
});

test('recovery waits for a surviving installer and repairs files it left half written', async t => {
  const { deps, world } = await harness(t);
  const state = deps.store.read();
  deps.store.write({ ...state, pending: { ...state.current, buildId: 'new' } });
  // The old build still answers when recovery starts, but the orphaned installer is not done yet.
  deps.settleInstaller = () => { world.build = 'new'; return true; };
  const install = deps.install, forced = [];
  deps.install = (path, { force }) => {
    forced.push(force);
    if (!force) throw Error('File conflict /x/bridge.mjs');
    install(path);
  };
  assert.equal(await recover(deps), true);
  assert.deepEqual([world.build, forced, deps.store.read().pending], ['old', [false, true], null]);

  // Going forward, a conflict belongs to the user and stops the deployment.
  const forward = await harness(t);
  const seen = [];
  forward.deps.install = (path, { force }) => { seen.push(force); throw Error('File conflict /x/SKILL.md'); };
  await assert.rejects(deploy(forward.deps), /File conflict/);
  assert.deepEqual(seen, [false]);
});

test('an interrupted return from a foreign upgrade is resumed', async t => {
  const { deps, world } = await harness(t);
  world.build = 'other';
  const install = deps.install;
  deps.install = () => { throw Error('killed'); };
  await assert.rejects(rollback(deps), /killed/);
  assert.equal(deps.store.read().pending.buildId, 'old');
  deps.install = install;
  await deploy(deps);
  assert.deepEqual(world.installs, ['old', 'new']);
});

test('a failed final record never leaves the running build and the record apart', async t => {
  const lost = await harness(t);
  const write = lost.deps.store.write.bind(lost.deps.store);
  lost.deps.store.write = state => { if (state.current?.buildId === 'new') throw Error('ENOSPC'); write(state); };
  await assert.rejects(deploy(lost.deps), err => err.rolledBack === true);
  assert.deepEqual([lost.world.build, lost.deps.store.read().current.buildId, lost.deps.store.read().pending], ['old', 'old', null]);

  // A test-only commit produces the same archive, so the digest alone cannot tell what was saved.
  const same = await harness(t);
  same.world.next = 'old';
  const keep = same.deps.store.write.bind(same.deps.store);
  same.deps.store.write = state => { if (state.current?.commit === 'c1') throw Error('ENOSPC'); keep(state); };
  await assert.rejects(deploy(same.deps), /ENOSPC/);
  assert.equal(same.deps.store.read().current.commit, null);

  // The rename succeeded and only the directory sync failed.
  const saved = await harness(t);
  const save = saved.deps.store.write.bind(saved.deps.store);
  saved.deps.store.write = state => { save(state); if (state.current?.buildId === 'new') throw Error('fsync'); };
  saved.deps.store.prune = () => { throw Error('locked file'); };
  assert.equal((await deploy(saved.deps)).ok, true);
  assert.deepEqual([saved.world.build, saved.deps.store.read().current.buildId], ['new', 'new']);
});

test('a damaged fallback archive blocks deployment and old archives are pruned', async t => {
  const { deps, world } = await harness(t);
  for (const build of ['b1', 'b2', 'b3', 'b4']) {
    world.next = world.commit = build;
    await deploy(deps);
  }
  assert.equal(readdirSync(deps.store.dir).filter(n => n.endsWith('.tar.gz')).length, 3);
  writeFileSync(deps.store.archive(deps.store.read().current), 'damaged');
  world.next = world.commit = 'b5';
  const before = world.installs.length;
  await assert.rejects(deploy(deps), { code: 'no-rollback-archive' });
  assert.equal(world.installs.length, before);
});

test('the recorded Gemini version is the one of the running process', () => {
  const info = '"Gemini" ASN:0x0-0x1:\n    bundleID="com.google.GeminiMacOS"\n    pid = 49304 type="Foreground" flavor=3 Version="1.159.5.1849" fileType="APPL"';
  assert.equal(runningAppVersion(info), '1.159.5.1849');
  assert.equal(runningAppVersion(info.replace('49304', '0')), null);
  assert.equal(runningAppVersion(''), null);
});

test('only the managed plugin link and service count as this installation', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-owned-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const tensaHome = join(home, '.local/share/tensa'), plugin = join(home, '.gemini/config/plugins/tensa');
  const agents = join(home, 'Library/LaunchAgents'), plist = join(agents, 'io.tensa.daemon.plist');
  for (const path of [join(home, '.gemini/config/plugins'), agents, tensaHome, plugin]) mkdirSync(path, { recursive: true });
  const check = () => assertOwnedInstall({ home, tensaHome });
  const register = root => writeFileSync(plist, `<string>${root}/sidecars/core/main.mjs</string>`);
  register(join(tensaHome, 'current'));
  assert.throws(check, { code: 'plugin-not-linked' });
  rmSync(plugin, { recursive: true });
  symlinkSync('/somewhere/else', plugin);
  assert.throws(check, { code: 'plugin-not-linked' });
  rmSync(plugin);
  symlinkSync(join(tensaHome, 'current'), plugin);
  check();
  register('/old/checkout');
  assert.throws(check, { code: 'service-not-managed' });
});

test('acceptance judges recorded runs and never puts an answer in a prompt', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'tensa-accept-'));
  const pictures = mkdtempSync(join(tmpdir(), 'tensa-accept-'));
  const connected = mkdtempSync(join(tmpdir(), 'tensa-accept-'));
  t.after(() => { for (const dir of [workspace, pictures, connected]) rmSync(dir, { recursive: true, force: true }); });
  const { expected, tasks } = createChallenge(workspace, pictures, connected);
  assert.deepEqual([tasks.new.cwd, tasks.image.cwd, existsSync(join(pictures, 'digits.png'))], [workspace, pictures, true]);
  assert.deepEqual([tasks.blind.cwd, tasks.blind.isolateMemory, tasks.blind.images, existsSync(join(pictures, 'blind.png'))], [pictures, true, ['blind.png'], true]);
  assert.equal(readFileSync(join(workspace, 'note.txt'), 'utf8').trim(), expected.new);
  assert.deepEqual([tasks.folder.cwd, tasks.folder.permission], [connected, 'workspace-write']);
  assert.equal(readFileSync(join(connected, 'note.txt'), 'utf8').trim(), expected.folder);
  assert.ok(!/\d{6}/.test(JSON.stringify(Object.values(tasks).map(x => x.prompt))));

  const run = (session_id, turn, has_images, status, final_text = '', error_code = null) =>
    ({ run_id: `${session_id}${turn}`, permission: 'read-only', session_id, turn, has_images, status, final_text, error_code, created_at: 0, ended_at: 1000 });
  const first = run('A', 1, 0, 'completed', expected.new), resume = run('A', 2, 0, 'completed', `${expected.resume}\n`);
  const image = run('B', 1, 1, 'completed', expected.image), 
    folder = { ...run('F', 1, 0, 'completed', expected.folder), permission: 'workspace-write', cwd: '/h/me/dev/x', folder_access: '{"mode":"connected","folder":"/h/me"}' },
    blind = { ...run('G', 1, 1, 'completed', expected.blind), isolated: 1, vision_mode: 'temp-view', folder_access: '{"mode":"host","reason":"disabled"}' },
    good = [first, resume, image, folder, blind];
  const states = rows => judge(rows, expected).map(s => s.state);
  assert.deepEqual(states([]), ['pending', 'pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(states([run('A', 1, 0, 'running')]), ['pending', 'pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(states(good), ['passed', 'passed', 'passed', 'passed', 'passed']);
  // The right answer without the connection came through Tensa's own host.
  for (const folder_access of [null, '{"mode":"host"}', '{"mode":"connected","folder":"/h/me/other"}']) {
    assert.equal(judge([first, resume, image, { ...folder, folder_access }], expected)[3].errorCode, 'folder-not-connected');
  }
  assert.deepEqual(states([folder]), ['pending', 'pending', 'pending', 'passed', 'pending']);
  // A resume of another session proves nothing, and a corrected answer is not an answer.
  assert.deepEqual(states([first, image, run('B', 2, 0, 'completed', expected.resume)]), ['passed', 'pending', 'passed', 'pending', 'pending']);
  for (const wrong of [{ vision_mode: null }, { vision_mode: 'attachments' }, { vision_mode: 'in-place', folder_access: folder.folder_access },
    { folder_access: folder.folder_access }, { folder_access: null }]) {
    assert.equal(judge([first, resume, image, folder, { ...blind, ...wrong }], expected)[4].errorCode, 'not-private-copy');
  }
  // One run never counts for two tasks, not even one sent with the wrong permission.
  for (const permission of ['workspace-write', 'workspace-exec', 'full-access']) for (const run of [blind, image]) {
    assert.deepEqual(states([{ ...run, permission }]), Array(5).fill('pending'));
  }
  for (const permission of ['workspace-exec', 'full-access']) assert.deepEqual(states([{ ...first, permission }]), Array(5).fill('pending'));
  // Neither picture task may stand in for the other.
  assert.deepEqual(states([first, blind]), ['passed', 'pending', 'pending', 'pending', 'passed']);
  assert.equal(judge([first, run('A', 2, 0, 'completed', `${expected.resume}，改正为 222222`)], expected)[1].errorCode, 'wrong-answer');
  assert.equal(judge([first, resume, run('B', 1, 1, 'completed', '看不到')], expected)[2].errorCode, 'wrong-answer');
  assert.equal(judge([run('A', 1, 0, 'failed', '', 'new-chat-failed')], expected)[0].errorCode, 'new-chat-failed');
  assert.equal(judge([run('A', 1, 0, 'paused_quota')], expected)[0].state, 'failed');
  // A later success must not hide the first failure.
  assert.equal(judge([run('A', 1, 0, 'failed', '', 'x'), run('C', 1, 0, 'completed', expected.new)], expected)[0].state, 'failed');

  let clock = 0, polls = 0;
  const timing = { now: () => clock, sleep: async ms => { clock += ms; }, limitMs: 10_000, expected };
  assert.equal((await waitForAcceptance({ ...timing, rows: () => good.slice(0, polls++) })).ok, true);
  assert.equal((await waitForAcceptance({ ...timing, rows: () => good.slice(0, 1) })).timedOut, true);
  assert.equal((await waitForAcceptance({ ...timing, rows: () => [run('A', 1, 0, 'failed')] })).ok, false);
});

test('acceptance reads the installed database, survives a lock and keeps the files of a running task', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-accept-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.TENSA_DATA_DIR;
  process.env.TENSA_DATA_DIR = '/tmp/tensa-wrong-dir';
  try { assert.equal(installedStateDb('/Users/x').startsWith('/Users/x/'), true); }
  finally { if (previous === undefined) delete process.env.TENSA_DATA_DIR; else process.env.TENSA_DATA_DIR = previous; }

  const stateDb = join(dir, 'state.db');
  const db = new DatabaseSync(stateDb);
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions (session_id TEXT, cwd TEXT, backend TEXT, start_fingerprint_json TEXT);
    CREATE TABLE runs (run_id TEXT, session_id TEXT, turn INTEGER, status TEXT, error_code TEXT, final_text TEXT, has_images INTEGER, created_at INTEGER, ended_at INTEGER, permission TEXT);
    CREATE TABLE events (run_id TEXT, updated_seq INTEGER, payload_json TEXT)`);
  const said = [];
  let workspace, pictures, connected;
  const result = await acceptInstalled({ stateDb, parent: dir, limitMs: 0, announce(text) {
    said.push(text);
    [workspace, pictures, connected] = workspace ? [workspace, pictures, connected] : text.split('\n').flatMap(line => /"cwd":"([^"]+)"/.exec(line)?.[1] ?? []);
    if (said.length === 1) {
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run('A', workspace, 'gemini-desktop', '{"memoryIsolated":true}');
      db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?)').run('run_A', 'A', 1, 'running', null, '', 0, 1, null, 'read-only');
      for (const [seq, payload] of ['{"folderAccess":{"mode":"host"},"visionMode":"temp-view"}', '{"folderAccess":{"mode":"connected","folder":"/h"}}', '{}'].entries()) {
        db.prepare('INSERT INTO events VALUES (?,?,?)').run('run_A', seq, payload);
      }
    }
  } });
  t.after(() => { for (const dir of [workspace, pictures]) rmSync(dir, { recursive: true, force: true }); });
  assert.ok(existsSync(join(connected, 'note.txt')));
  // Folders Gemini may open on its own would turn the picture task into a file read.
  assert.match(pictures, /^\/Users\/Shared\//);
  assert.equal(result.timedOut, true);
  assert.ok(existsSync(join(workspace, 'note.txt')));
  assert.match(said[1], /subagent_abort.*run_A/);

  const read = runReader(stateDb, [workspace, pictures], { timeout: 0 });
  assert.equal(read().length, 1);
  assert.deepEqual([read()[0].isolated, read()[0].vision_mode], [1, 'temp-view']);
  assert.deepEqual([read()[0].cwd, JSON.parse(read()[0].folder_access)], [workspace, { mode: 'connected', folder: '/h' }]);
  db.exec('BEGIN EXCLUSIVE');
  assert.equal(read().length, 1);
  db.exec('ROLLBACK');
  assert.throws(runReader(join(dir, 'missing.db'), [workspace]));
});

test('the test image is a valid PNG and the host environment is not inherited', () => {
  const png = digitsPng('2468');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const size = png.readUInt32BE(33);
  const raw = inflateSync(png.subarray(41, 41 + size));
  assert.equal(raw.length, (width + 1) * height);
  assert.ok(raw.includes(0xff) && raw.subarray(1).includes(0));
  assert.deepEqual(cleanHostEnv({ PATH: 'p', HTTPS_PROXY: 'x', no_proxy: 'y', TENSA_DATA_DIR: 'z', CLAUDE_CODE_SESSION_ID: 'a', ANTIGRAVITY_X: 'b' }), { PATH: 'p' });
});
