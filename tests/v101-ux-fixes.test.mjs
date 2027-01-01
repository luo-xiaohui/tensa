import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'smol-toml';
import { formatDoctorResult, formatUninstallResult, formatUpgradeResult } from '../src/cli/format.mjs';
import { manage } from '../src/cli/manager.mjs';
import { pruneSupersededReleases } from '../src/cli/updater.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { checkCommand } from '../src/mac-agent-host/command-guard.mjs';
import { PLUGIN_VERSION, getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore, createDefaultSettings } from '../src/shared/profiles.mjs';
import { groupHistory } from '../src/ui/native/components/workspace-sidebar.mjs';
import { hasOpenDialog } from '../src/ui/native/components/settings-view.mjs';
import { turnRecoveryKind } from '../src/ui/native/components/workspace-turn.mjs';
import { queueItemState } from '../src/ui/native/components/workspace-composer.mjs';
import { failureHint } from '../src/shared/failure-guide.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'v101ux-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function until(check) {
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await delay(5)) {
    const value = await check();
    if (value) return value;
  }
  assert.fail('condition timed out');
}

// ---- Stop pauses the queue ---------------------------------------------------------------------

async function orchestrator(t) {
  const cwd = temp(t), paths = getDataPaths(join(cwd, 'state'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const prompts = [];
  const backend = { async execute(ctx) {
    prompts.push(ctx.prompt);
    if (!ctx.isResume) await ctx.onBackendSessionId('native_' + ctx.sessionId);
    if (ctx.prompt !== 'first') return { status: 'completed', finalText: 'ok' };
    const gate = Promise.withResolvers();
    ctx.registerAbortHandler(async () => { gate.resolve({ status: 'interrupted' }); return { status: 'interrupted' }; });
    return gate.promise;
  } };
  const orch = new Orchestrator({ db, paths, settingsStore: new SettingsStore(paths.settingsJson), eventBus: new EventBus(db), backends: { claude: backend } });
  t.after(async () => { await orch.shutdown(); await db.close(); });
  const run = await orch.run({ backend: 'claude', prompt: 'first', cwd, permission: 'read-only', waitMs: 0 });
  await until(() => prompts.length === 1);
  for (const prompt of ['second', 'third']) await orch.enqueue({ sessionId: run.sessionId, prompt });
  const items = async () => (await orch.getQueuedFollowUp({ sessionId: run.sessionId })).queuedFollowUps;
  return { orch, run, prompts, items };
}

test('a user stop pauses queued follow-ups, and one resume releases the whole queue in order', async t => {
  const { orch, run, prompts, items } = await orchestrator(t);
  const router = new UiRpcRouter({ orchestrator: orch });
  const stopped = await router.invoke({ method: 'runs.abort', params: { runId: run.runId } });
  assert.equal(stopped.error, undefined);
  await until(async () => (await orch.db.call('getRun', { runId: run.runId })).status === 'interrupted');
  await delay(150);
  assert.deepEqual(prompts, ['first']);
  const paused = await items();
  assert.deepEqual(paused.map(i => [i.text, i.error?.code]), [['second', 'stopped-by-user'], ['third', 'stopped-by-user']]);
  assert.deepEqual(queueItemState(paused[0], 0), { label: '已暂停', failed: true, paused: true, unknown: false, retryLabel: '继续' });
  await orch.retryQueuedFollowUp({ sessionId: run.sessionId, itemId: paused[0].itemId, expectedRevision: paused[0].revision });
  await until(() => prompts.length === 3);
  assert.deepEqual(prompts, ['first', 'second', 'third']);
});

test('agent aborts and interrupting steers still let the queue continue', async t => {
  const { orch, run, prompts } = await orchestrator(t);
  await orch.abort({ runId: run.runId });
  await until(() => prompts.length === 3);
  assert.deepEqual(prompts, ['first', 'second', 'third']);
});

// ---- Session groups, login hint, Escape --------------------------------------------------------

test('recent sessions that need the user are grouped apart from finished ones', () => {
  const now = Date.now(), row = (sessionId, status, age = 0) => ({ sessionId, status, conversationId: 'c', updatedAt: now - age });
  const groups = groupHistory([
    row('auth', 'auth_required'), row('ask', 'input_required'), row('quota', 'paused_quota'),
    row('old', 'auth_required', 25 * 3600_000), row('failed', 'failed'), row('stopped', 'interrupted'), row('done', 'idle')
  ], false);
  assert.deepEqual(groups.attentionSessions.map(s => s.sessionId).sort(), ['ask', 'auth', 'quota']);
  assert.deepEqual(groups.finishedSessions.map(s => s.sessionId).sort(), ['done', 'failed', 'old', 'stopped']);
  assert.equal(groups.clearableCount, 7);
});

test('an expired CLI login explains the fix and offers a retry', () => {
  for (const [code, name] of [['claude-auth-required', 'Claude Code'], ['codex-auth-required', 'Codex']]) {
    assert.match(failureHint(code, 'Not logged in'), new RegExp(name + '.*登录'));
  }
  assert.equal(turnRecoveryKind({ status: 'auth_required', errorCode: 'claude-auth-required', errorMessage: 'Not logged in' }, 'read-only', true), 'retry');
  assert.equal(turnRecoveryKind({ status: 'auth_required', errorCode: 'claude-auth-required' }, 'read-only', false), 'fill');
});

test('settings ignore Escape while a modal dialog is open', () => {
  assert.equal(hasOpenDialog({ querySelector: q => (q === 'dialog[open]' ? {} : null) }), true);
  assert.equal(hasOpenDialog({ querySelector: () => null }), false);
  assert.equal(hasOpenDialog(undefined), false);
});

// ---- Permission ceiling ------------------------------------------------------------------------

test('new installs cap at workspace-exec while existing settings keep their effective ceiling', t => {
  const fresh = createDefaultSettings();
  assert.equal(fresh.global.permissionCeiling, 'workspace-exec');
  for (const b of ['claude', 'codex', 'gemini-desktop', 'agy']) assert.equal(fresh.platforms[b].permissionCeiling, 'workspace-exec');
  assert.equal(fresh.platforms['direct-api'].permissionCeiling, 'read-only');
  const file = join(temp(t), 'settings.json');
  const saved = createDefaultSettings();
  delete saved.global.permissionCeiling;
  delete saved.platforms.claude.permissionCeiling;
  delete saved.platforms.agy;
  saved.platforms.codex.permissionCeiling = 'read-only';
  saved.platforms.codex.defaultPermission = 'read-only';
  writeFileSync(file, JSON.stringify(saved));
  const store = new SettingsStore(file), loaded = store.get();
  assert.equal(store.tamperedAlert, null);
  assert.equal(loaded.global.permissionCeiling, 'full-access');
  assert.equal(loaded.platforms.claude.permissionCeiling, 'full-access');
  assert.equal(loaded.platforms.agy.permissionCeiling, 'full-access');
  assert.equal(loaded.platforms.codex.permissionCeiling, 'read-only');
});

// ---- Command guard -----------------------------------------------------------------------------

test('command guard inspects substitutions and unfiltered find deletions of protected roots', () => {
  const home = '/Users/alice';
  for (const cmd of [
    '`rm -rf ~`', 'echo "$(rm -rf ~)"', 'echo "`rm -rf ~`"', 'x="$(cd /; rm -rf /)"', 'echo "a $(echo "$(rm -rf ~)")"',
    'find ~ -delete', 'find / -delete', 'find -H "$HOME" -type f -delete', 'find ~ -mtime +30 -delete', "find ~ -name '*' -delete",
    'find / -exec rm -rf {} +', 'find ~ /tmp/x -execdir /bin/rm {} \\;', 'sudo find /Users/alice/ -delete', 'find ~ -exec sh -c "rm -rf {}" \\;'
  ]) assert.throws(() => checkCommand(cmd, home), { name: 'ToolError' }, cmd);
  for (const cmd of [
    "find ~ -name '*.tmp' -delete", 'find . -delete', 'find ~/project/build -delete', 'find ~ -name .DS_Store -exec rm {} +', 'find / -name rm',
    "echo '`rm -rf ~`'", 'echo "\\`rm -rf ~\\`"', 'echo "$(date)"', 'git commit -m "remove `foo`"', 'echo "$((1 + 2))"', 'echo "unterminated $("'
  ]) assert.doesNotThrow(() => checkCommand(cmd, home), cmd);
});

// ---- CLI ---------------------------------------------------------------------------------------

test('upgrade output names the Tensa version, never the Node version', () => {
  const plain = { env: { NO_COLOR: '1', TENSA_LANG: 'zh-CN' }, isTTY: false };
  const again = formatUpgradeResult({ action: 'upgrade', version: process.version, registrationRoot: '/x', changes: [] }, plain);
  assert.equal(again.includes(process.version), false);
  assert.match(again, new RegExp(`Tensa v${PLUGIN_VERSION} 已重新注册`));
  assert.match(formatUpgradeResult({ ok: true, version: '9.9.9' }, plain), /升级完成 -> v9\.9\.9/);
});

test('doctor names stale managed files with a repair command, uninstall names what it keeps', () => {
  const plain = { env: { NO_COLOR: '1', TENSA_LANG: 'zh-CN' }, isTTY: false };
  const text = formatDoctorResult({ checks: [], missing: ['/a/missing'], modified: ['/a/missing', '/a/changed'], outdated: ['/a/old'] }, plain);
  assert.match(text, /缺失.*\/a\/missing/); assert.match(text, /内容不符.*\/a\/changed/); assert.match(text, /版本过旧.*\/a\/old/);
  assert.equal(text.match(/\/a\/missing/g).length, 1);
  assert.match(text, /tensa upgrade/);
  assert.doesNotMatch(formatDoctorResult({ checks: [], missing: [], modified: [], outdated: [] }, plain), /tensa upgrade/);
  const gone = formatUninstallResult({ installed: false, changes: ['x'], kept: ['/data', '/versions'] }, plain);
  assert.match(gone, /已卸载/); assert.match(gone, /\/data/); assert.match(gone, /\/versions/);
});

function installer(t) {
  const home = temp(t), paths = getDataPaths(join(home, 'data'));
  let loaded = false;
  const opt = { home, paths, ctl(action) {
    if (action === 'print' && !loaded) throw Error('not registered');
    if (action === 'bootstrap') loaded = true;
    if (action === 'bootout') loaded = false;
  } };
  mkdirSync(join(home, '.codex')); mkdirSync(join(home, 'dot'));
  return { home, run: (...args) => manage(args, opt) };
}

test('installation writes through a symlinked client config and keeps the link', async t => {
  const { home, run } = installer(t);
  const real = join(home, 'dot/config.toml'), link = join(home, '.codex/config.toml'), original = '# mine\nmodel = "x"\n';
  writeFileSync(real, original); symlinkSync(real, link);
  await run('--install', '--codex');
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.ok(parse(readFileSync(real, 'utf8')).mcp_servers.tensa);
  assert.deepEqual((await run('--doctor')).modified, []);
  await run('--uninstall');
  assert.equal(readFileSync(real, 'utf8'), original);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
});

test('a config moved behind a symlink after installation is still recognized', async t => {
  const { home, run } = installer(t);
  const real = join(home, 'dot/config.toml'), link = join(home, '.codex/config.toml');
  writeFileSync(link, 'model = "x"\n');
  await run('--install', '--codex');
  writeFileSync(real, readFileSync(link)); rmSync(link); symlinkSync(real, link);
  assert.deepEqual((await run('--doctor')).modified, []);
  await run('--upgrade');
  await run('--uninstall');
  assert.equal(parse(readFileSync(real, 'utf8')).mcp_servers, undefined);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
});

test('superseded releases are pruned without touching current, previous, new backups or foreign files', t => {
  const home = temp(t), versions = join(home, 'versions'), id = randomUUID();
  const dirs = ['1.0.0', '1.0.1', '1.0.2', `1.0.0.backup-${id}`, `1.0.1.failed-${id}`, `1.0.2.backup-${id}`, 'notes', '.payload-x'];
  for (const name of dirs) mkdirSync(join(versions, name), { recursive: true });
  symlinkSync(join(versions, '1.0.2'), join(home, 'current')); symlinkSync(join(versions, '1.0.1'), join(home, 'previous'));
  symlinkSync(home, join(versions, '0.9.0'));
  const dbs = Array.from({ length: 4 }, (_, i) => `pre-upgrade-${randomUUID()}.db`);
  dbs.forEach((name, i) => { writeFileSync(join(home, name), 'x'); utimesSync(join(home, name), 1000 + i, 1000 + i); });
  writeFileSync(join(home, 'pre-upgrade-mine.db'), 'x');
  const removed = pruneSupersededReleases(home, { keep: [join(versions, `1.0.2.backup-${id}`), join(home, dbs[0])] });
  assert.deepEqual(readdirSync(versions).sort(), ['.payload-x', '0.9.0', '1.0.1', '1.0.2', `1.0.2.backup-${id}`, 'notes'].sort());
  assert.deepEqual(dbs.map(name => existsSync(join(home, name))), [true, false, true, true]);
  assert.equal(existsSync(join(home, 'pre-upgrade-mine.db')), true);
  assert.equal(removed.length, 4);
});
