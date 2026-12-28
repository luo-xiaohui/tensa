import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runVerification } from '../src/core/verification-runner.mjs';
import { executeVerificationCommand } from '../src/core/verification-executor.mjs';
import { isProcessGroupAlive } from '../src/shared/verification-process.mjs';

const node = (script, ...args) => ({ argv: ['node', '-e', script, ...args] });
const mark = node("require('fs').writeFileSync('pwned','ran')");
const ok = node('console.log(42)');
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'verify-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const opts = { cwd, permission: 'full-access' };
  return { cwd, run: (commands, extra) => runVerification({ ...opts, commands, ...extra }),
    exec: (command, extra) => executeVerificationCommand({ ...opts, command, ...extra }),
    clean: () => assert.ok(!existsSync(join(cwd, 'pwned'))) };
}

test('V01 ordered release, real identity and isolated environment cleanup', async t => {
  const { run } = fixture(t);
  const events = [], ids = [];
  const result = await run([node('console.log(JSON.stringify(process.env))'), ok], {
    authorize: i => events.push('auth' + i),
    onPrepared(i, id) { ids.push(id); events.push('ready' + i); },
    onCommandStarted: i => events.push('start' + i),
    onCommandFinished: i => events.push('end' + i)
  });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.executionMode, 'full-access');
  assert.deepEqual(events, ['auth0', 'ready0', 'start0', 'auth0', 'end0', 'auth1', 'ready1', 'start1', 'auth1', 'end1']);
  for (const id of ids) {
    assert.equal(id.pid, id.pgid);
    assert.ok(!isProcessGroupAlive(id.pgid));
    if (process.platform === 'darwin') assert.ok(id.procStartTimeUs > 0);
  }
  const env = JSON.parse(result.commands[0].output.text);
  assert.equal(env.TENSA_SUBAGENT_DEPTH, '1');
  assert.ok(!existsSync(env.HOME) && !existsSync(env.TMPDIR));
  assert.equal(result.commands[1].output.text, '42\n');
});

test('V02 fail fast preserves exit code and signal', async t => {
  const { run, exec, clean } = fixture(t);
  const result = await run([ok, node('process.exit(7)'), mark]);
  assert.deepEqual(result.commands.map(c => c.status), ['passed', 'failed', 'skipped']);
  assert.equal(result.commands[1].exitCode, 7);
  assert.equal(result.failedIndex, 1);
  assert.equal((await exec(node("process.kill(process.pid,'SIGTERM')"))).exitSignal, 'SIGTERM');
  clean();
});

test('V03 SIGTERM-resistant descendants require SIGKILL and leave no live group', async t => {
  const { exec, cwd } = fixture(t);
  const script = `
    const fs = require('node:fs');
    process.on('SIGTERM',()=>{});
    fs.appendFileSync('pids',process.pid+'\\n');
    if (+process.argv[1]) require('node:child_process').spawn(process.execPath,
      ['-e',process._eval,String(+process.argv[1]-1)],{stdio:'inherit'});
    setInterval(()=>{},1000)`;
  let id;
  const result = await exec(node(script, '2'), { timeoutMs: 1500, onPrepared(i, identity) { id = identity; } });
  assert.equal(result.status, 'timed_out');
  assert.ok(result.escalatedToKill && result.exited && !result.residualUnconfirmed);
  assert.equal(isProcessGroupAlive(id.pgid), false);
  const pids = readFileSync(join(cwd, 'pids'), 'utf8').trim().split('\n');
  assert.equal(pids.length, 3);
  for (const pid of pids) assert.throws(() => process.kill(+pid, 0), { code: 'ESRCH' });
});

test('V04 V05 V07 deny before gate, including missing and invalid sandbox', async t => {
  const { exec, clean } = fixture(t);
  let prepared = 0;
  for (const [permission, sandboxExecBin] of [['read-only'], ['workspace-write'], ['unknown'],
    ['workspace-exec', '/missing'], ['workspace-exec', '/usr/bin/false']]) {
    const result = await exec(mark, { permission, sandboxExecBin, onPrepared: () => prepared++ });
    assert.equal(result.status, 'permission_denied');
    assert.equal(result.errorCode, sandboxExecBin ? 'sandbox-unavailable' : 'verify-permission-denied');
  }
  assert.equal(prepared, 0);
  clean();
});

test('V08 no shell expansion, literal argv and ignored stdin', async t => {
  const { exec, clean } = fixture(t);
  const args = ['$(id)', '; touch pwned', '--eval', '中文 空格'];
  const result = await exec(node("console.log(JSON.stringify(process.argv.slice(1)),require('fs').readFileSync(0).length)",
    '--', ...args));
  assert.equal(result.output.text, JSON.stringify(args) + ' 0\n');
  clean();
});

test('V11 abort, timeout and normal exit cannot overwrite each other', async t => {
  const { exec, cwd } = fixture(t);
  const command = node("process.on('SIGTERM',()=>process.exit(0));require('fs').writeFileSync('live','');setInterval(()=>{},100)");
  const controller = new AbortController();
  const running = exec(command, { signal: controller.signal, timeoutMs: 4000 });
  for (let n = 0; n < 100 && !existsSync(join(cwd, 'live')); n++) await delay(20);
  assert.ok(existsSync(join(cwd, 'live')));
  controller.abort();
  assert.equal((await running).status, 'cancelled');
  assert.equal((await exec(command, { timeoutMs: 1000 })).status, 'timed_out');
  const late = new AbortController();
  const completed = await exec(ok, { signal: late.signal });
  late.abort();
  assert.equal(completed.status, 'passed');
});

test('V12 authorization, preparation, cancellation and persistence errors block release or subsequent work', async t => {
  const { run, clean } = fixture(t);
  const fail = () => { throw new Error('write failed'); };
  const controller = new AbortController();
  for (const [opts, code] of [
    [{ authorize: fail }, 'verify-permission-denied'],
    [{ authorize: () => ({ ok: false, errorCode: 'verify-workspace-mismatch' }) }, 'verify-workspace-mismatch'],
    [{ onPrepared: fail }, 'verify-persistence-failed'],
    [{ onCommandStarted: fail }, 'verify-persistence-failed'],
    [{ signal: controller.signal, onPrepared: () => controller.abort() }, 'verify-cancelled'],
    [{ onPrepared: () => new Promise(() => {}), groupTimeoutMs: 350 }, 'verify-timeout'],
    [{ authorize: () => new Promise(() => {}), groupTimeoutMs: 20 }, 'verify-timeout']
  ]) {
    const r = await run([mark, mark], opts);
    assert.equal(r.errorCode, code);
    assert.equal(r.commands[1].status, 'skipped');
    clean();
  }
  assert.equal((await run([ok, mark], { onCommandFinished: fail })).errorCode, 'verify-persistence-failed');
  clean();
});

test('group deadline caps per-command timeout and prevents subsequent launch', async t => {
  const { run } = fixture(t);
  const timeouts = [];
  const result = await run([ok, mark], { groupTimeoutMs: 100,
    executor: async ({ timeoutMs }) => { timeouts.push(timeoutMs); return { status: 'passed' }; },
    onCommandFinished: () => delay(120) });
  assert.ok(timeouts.length === 1 && timeouts[0] <= 100);
  assert.equal(result.status, 'timed_out');
});

test('V03 leader exit also reaps an inherited pipe holder', async t => {
  const { exec } = fixture(t);
  const command = node(`
    const p = require('child_process').spawn(process.execPath,
      ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'});
    console.log(p.pid);
    p.unref();
  `);
  const result = await exec(command, { timeoutMs: 3000 });
  assert.equal(result.status, 'passed');
  assert.ok(result.exited && !result.residualUnconfirmed);
  const pid = +result.output.text.trim();
  assert.ok(pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('gate descriptors are closed at exec, even when Node reuses the numbers', async t => {
  const { exec } = fixture(t);
  const probe = await exec({ argv: ['python3', '-I', '-S', '-c', `
import errno, os
for fd in (3, 4):
    try: os.fstat(fd)
    except OSError as e: assert e.errno == errno.EBADF
    else: raise AssertionError(fd)
`] });
  assert.equal(probe.status, 'passed', JSON.stringify(probe));
  // libuv may have opened pipes, kqueue or epoll before JavaScript runs.
  const result = await exec(node(`
    const fs = require('node:fs');
    for (const fd of [3, 4]) {
      try {
        if (fs.fstatSync(fd).isSocket()) throw new Error('inherited gate socket');
      } catch (e) { if (e.code !== 'EBADF') throw e; }
    }`));
  assert.equal(result.status, 'passed', JSON.stringify(result));
});

test('silent stdout holder killed after leader exit drains completely', async t => {
  const { exec } = fixture(t);
  const result = await exec(node(`
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.send('ready')"],
      { stdio: ['ignore', 'inherit', 'ignore', 'ipc'] });
    child.once('message', () => process.exit(0));
  `), { timeoutMs: 5000, graceMs: 450 });
  assert.equal(result.status, 'passed');
  assert.equal(result.escalatedToKill, true);
  assert.equal(result.exited, true);
  assert.equal(result.residualUnconfirmed, false);
  assert.equal(result.incomplete, false);
});

test('runner rejects invalid group budgets and forwards execution options', async t => {
  const { run } = fixture(t);
  for (const groupTimeoutMs of [0, -1, 0.5, NaN, Infinity, 1n])
    assert.equal((await run([ok], { groupTimeoutMs })).errorCode, 'verify-invalid-input');
  const options = { trustedPathDirs: ['/bin'], graceMs: 0, killWaitMs: 123 };
  let received;
  await run([ok], { ...options, executor: args => { received = args; return { status: 'passed' }; } });
  for (const [key, value] of Object.entries(options)) assert.deepEqual(received[key], value);
});

test('P1-01 only deliberate truncation can pass, incomplete is downgraded before persistence', async t => {
  const { run } = fixture(t);
  for (const incomplete of [true, false]) {
    const persisted = [];
    const result = await run([ok, ok], {
      executor: async () => ({ status: 'passed', incomplete, output: { truncated: true } }),
      onCommandFinished: (_, row) => persisted.push(row.status)
    });
    assert.deepEqual(persisted, incomplete ? ['failed'] : ['passed', 'passed']);
    assert.equal(result.errorCode, incomplete ? 'verify-failed' : null);
  }
});

test('P1-06 rejection and exceptions after onCommandStarted never release the gate', async t => {
  const { run, clean } = fixture(t);
  for (const [deny, expected] of [
    [() => false, 'verify-permission-denied'],
    [() => ({ ok: false, errorCode: 'verify-workspace-mismatch' }), 'verify-workspace-mismatch'],
    [() => { throw new Error('policy unavailable'); }, 'verify-permission-denied']
  ]) {
    let started = false;
    const result = await run([mark], {
      onCommandStarted() { started = true; },
      authorize: () => started ? deny() : true
    });
    assert.equal(started, true);
    assert.equal(result.status, 'permission_denied');
    assert.equal(result.errorCode, expected);
    clean();
  }
});
