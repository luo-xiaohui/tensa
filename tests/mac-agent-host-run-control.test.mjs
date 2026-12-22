import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AuditLog } from '../src/mac-agent-host/audit-log.mjs';
import { RunRegistry, isToolError } from '../src/mac-agent-host/run-registry.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const leader = { pid: 210001, pgid: 210001, sid: 210001, startUs: 1001 };
const child = { pid: 210002, pgid: 210002, sid: leader.sid, startUs: 1002 };
const escapee = { pid: 210003, pgid: 210003, sid: 210003, startUs: 1003 };

function setup(t, opts = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'run-control-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stateDir = join(home, 'state', 'mac-agent-host');
  const runs = new RunRegistry({ home, dataDir: home, ...opts });
  return { home, stateDir, runs };
}

function simulation(members = [leader, child]) {
  const alive = new Map(members.map(p => [p.pid, p]));
  const signals = [], sleeps = [], scans = [];
  const hostsys = {
    processInfo: pid => alive.get(pid),
    sessionMembers(sid, startUs) {
      scans.push([sid, startUs]);
      const members = [...alive.values()].filter(p => p.sid === sid && p.startUs >= startUs);
      return { state: members.length ? 'alive' : 'empty', members };
    },
    descendantPids: () => []
  };
  const opts = {
    hostsys, sleep: async ms => { sleeps.push(ms); },
    kill(pid, signal) {
      signals.push([pid, signal]);
      if (signal === 'SIGKILL') {
        for (const p of alive.values()) if (pid === p.pid || pid === -p.pgid) alive.delete(p.pid);
      }
    }
  };
  return { alive, signals, sleeps, scans, opts };
}

test('audit uses 0600, 10 MiB rotation, namespace, hashed sid and a strict field whitelist', t => {
  const { stateDir } = setup(t);
  const path = join(stateDir, 'audit.log');
  const log = new AuditLog(path);
  const entry = { id: 'abc', tool: 'fs_read', status: 'ok', via: 'stdio', sessionKey: 'raw-session', sid: 'raw-session',
    _run_token: 'secret', handoff_nonce: 'hidden', args: { data: 'picture' }, image: 'base64-image', elapsed_ms: 421 };
  const meta = log.append(entry);
  assert.deepEqual(meta, { _meta: { 'tensa/auditId': 'abc' } });
  const text = readFileSync(path, 'utf8');
  const row = JSON.parse(text);
  assert.equal(row.sid, sha(entry.sessionKey).slice(0, 8));
  assert.equal(row.elapsed_sec, 0.421);
  assert.doesNotMatch(text, /secret|raw-session|_run_token|handoff_nonce|hidden|picture|base64/);
  const limit = 10 * 1024 * 1024;
  truncateSync(path, limit - Buffer.byteLength(text));
  log.append(entry);
  assert.equal(statSync(path).size, limit);
  log.append(entry);
  assert.equal(statSync(path + '.1').size, limit);
  for (const p of [path, path + '.1']) assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path)).id, 'abc');
});

test('audit refuses symbolic link destinations even when oversized', t => {
  const { home } = setup(t);
  const target = join(home, 'target'), path = join(home, 'audit.log');
  writeFileSync(target, 'keep');
  symlinkSync(target, path);
  assert.throws(() => new AuditLog(path).append({ tool: 'fs_read' }), { code: 'ELOOP' });
  assert.equal(readFileSync(target, 'utf8'), 'keep');
});

test('validation and capability ceilings apply at both issuance and authentication', t => {
  const { runs } = setup(t);
  for (const opts of [{ ttlSec: 29 }, { ttlSec: 86401 }, { readOnly: 1 }, { depth: 17 },
    { allowedTools: ['not_a_tool'] }, { allowedTools: ['fs_write'], readOnly: true },
    { allowedTools: ['run_shell'], readOnly: true }]) assert.throws(() => runs.issue('bad', opts));
  assert.throws(() => runs.issue('../bad'));
  const ro = runs.issue('ro', { readOnly: true });
  assert.throws(() => runs.authenticateAndEnter(ro.run_token, 'job_start'), /read-only/);
  const allow = runs.issue('allow', { allowedTools: ['fs_read', 'fs_read'] });
  assert.throws(() => runs.authenticateAndEnter(allow.run_token, 'fs_list'), /allowedTools/);
  for (const bad of [null, '', 'short', 'bad token with spaces']) {
    assert.throws(() => runs.authenticateAndEnter(bad, 'host_info'), /Invalid _run_token/);
  }
  assert.throws(() => runs.authenticateAndEnter('A'.repeat(43), 'host_info'), /Unknown _run_token/);
  assert.equal(runs.status('ro').read_only, true);
  assert.equal(runs.status('ro').still_alive, 0);
});

test('lazy expiry, renewal, reissue and terminal revocation never resurrect old tokens', async t => {
  let now = 1000000;
  const { runs, stateDir } = setup(t, { now: () => now });
  const old = runs.issue('r', { ttlSec: 30 });
  assert.throws(() => runs.issue('r'), /active/);
  now += 30000;
  assert.throws(() => runs.authenticateAndEnter(old.run_token, 'fs_read'), /expired/);
  assert.equal(runs.status('r').status, 'expired');
  runs.renew('r', { ttlSec: 30 });
  const actor = runs.authenticateAndEnter(old.run_token, 'fs_read');
  runs.leave(actor.runId);
  now += 30001;
  const fresh = runs.issue('r');
  assert.ok(!runs.byHash.has(sha(old.run_token)));
  assert.throws(() => runs.authenticateAndEnter(old.run_token, 'fs_read'), /Unknown/);
  await runs.revoke('r');
  assert.throws(() => runs.authenticateAndEnter(fresh.run_token, 'fs_read'), /revoked/);
  assert.throws(() => runs.renew('r'), /revoked/);
  assert.throws(() => runs.issue('r'), /revoked/);
  assert.throws(() => new RunRegistry({ stateDir }).issue('r'), /revoked/);
});

test('runs.json v1 persists only hash, status, times and process identity and restart expires active tokens', async t => {
  const { home, runs, stateDir } = setup(t);
  const outboxDir = join(home, 'outbox');
  mkdirSync(outboxDir);
  const nonce = '9'.repeat(32);
  const issued = runs.issue({ runId: 'r', cwd: home, outboxDir, delivery: { taskId: 'x', nonce, turn: 1 } });
  const path = join(stateDir, 'runs.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const raw = readFileSync(path, 'utf8');
  for (const s of [nonce, home, issued.run_token, issued.run_secret, 'run_token', 'run_secret', 'handoff_nonce']) {
    assert.ok(!raw.includes(s));
  }
  const json = JSON.parse(raw);
  assert.equal(json.v, 1);
  assert.equal(json.runs[0].token_hash, sha(issued.run_token));
  const next = new RunRegistry({ stateDir });
  await next.ready;
  assert.equal(next.status('r').status, 'expired');
  assert.equal(JSON.parse(readFileSync(path)).runs[0].status, 'expired');
  assert.throws(() => next.renew('r'), /restart/);
  assert.throws(() => next.authenticateAndEnter(issued.run_token, 'fs_read'), /expired/);
});

test('startup gates service while draining only matching persisted sid/startUs', async t => {
  const { opts, signals, scans } = simulation();
  const { runs, stateDir } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', { ...leader, token: 'not persisted' });
  const data = JSON.parse(readFileSync(runs.runsPath));
  assert.deepEqual(data.runs[0].processes, [leader]);
  clearInterval(runs.runs.get('r').timer);
  const restart = new RunRegistry({ ...opts, stateDir });
  assert.throws(() => restart.issue('another'), /cleanup/);
  await restart.ready;
  assert.ok(scans.every(([sid, start]) => sid === leader.sid && start === leader.startUs));
  assert.equal(signals.length, 4);
  assert.equal(restart.status('r').still_alive, 0);
  assert.equal(restart.status('r').status, 'expired');
  restart.issue('another');
});

test('recycled session leader is never signalled on startup', async t => {
  const { opts, signals } = simulation([{ ...leader, startUs: 9999 }]);
  const { runs, stateDir } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', leader);
  clearInterval(runs.runs.get('r').timer);
  await assert.rejects(new RunRegistry({ ...opts, stateDir }).ready, /Unconfirmed/);
  assert.deepEqual(signals, []);
});

for (const mode of ['restart', 'revoke']) {
  test(mode + ' ignores an unrelated group under a dead leader and signals only sampled identities', async t => {
    const root = { pid: 5000, pgid: 5000, sid: 5000, startUs: 1000 };
    const unrelated = { pid: 7001, pgid: 7001, sid: 5000, startUs: 9_000_000 };
    const sampled = { pid: 7002, pgid: 7001, sid: 5000, startUs: 1100 };
    const { opts, signals, alive, scans } = simulation([unrelated, sampled]);
    opts.hostsys.processInfo = pid => alive.get(pid) ?? null;
    const { runs, stateDir } = setup(t, opts);
    runs.issue('r');
    runs.trackProcess('r', root);
    runs.trackProcess('r', sampled);
    runs.trackProcess('r', { ...unrelated, startUs: 1200 });
    clearInterval(runs.runs.get('r').timer);
    assert.equal(runs.status('r').state, 'unconfirmed');
    if (mode === 'restart') await assert.rejects(new RunRegistry({ ...opts, stateDir }).ready, /Unconfirmed/);
    else assert.equal((await runs.revoke('r')).state, 'unconfirmed');
    assert.ok(JSON.parse(readFileSync(runs.runsPath)).runs[0].processes.some(p => p.pid === root.pid));
    assert.ok(scans.some(([sid, start]) => sid === 5000 && start === 1000));
    assert.deepEqual(signals, [[7002, 'SIGTERM'], [7002, 'SIGKILL']]);
    assert.ok(alive.has(7001));
  });
}

test('sampling retires and persists a dead leader as soon as its session empties', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { opts, alive } = simulation([child]);
  const { runs } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', leader);
  const saved = () => JSON.parse(readFileSync(runs.runsPath)).runs[0].processes;
  t.mock.timers.tick(250);
  assert.deepEqual(saved(), [leader]);
  alive.clear();
  t.mock.timers.tick(250);
  assert.equal(runs.runs.get('r').processes.size, 0);
  assert.deepEqual(saved(), []);
});

test('phase one synchronously aborts and snapshots before distinct groups receive TERM then KILL', async t => {
  const { opts, signals, sleeps } = simulation([leader, child, { ...child, pid: 210004 }]);
  const order = [];
  const foreground = { snapshotAndMarkCancelled(id) { order.push('fg-' + id); return [leader]; } };
  const jobStore = { snapshotActive(id) { order.push('jobs-' + id); return [['job', leader]]; },
    markKilledAfterRevoke(id, jobs) { assert.equal(id, 'a'); assert.deepEqual(jobs, ['job']); } };
  const { runs } = setup(t, { ...opts, foreground, jobStore });
  const a = runs.issue('a'), b = runs.issue('b');
  const actor = runs.authenticateAndEnter(a.run_token, 'job_start');
  actor.signal.addEventListener('abort', () => order.push('aborted'));
  const revoking = runs.revoke('a');
  assert.equal(runs.runs.get('a').epoch, 1);
  assert.deepEqual(order.slice(0, 3), ['aborted', 'fg-a', 'jobs-a']);
  assert.equal(runs.revoke('a'), revoking);
  assert.throws(() => runs.authenticateAndEnter(a.run_token, 'fs_read'), /revoked/);
  assert.equal(runs.authenticateAndEnter(b.run_token, 'fs_read').runId, 'b');
  runs.leave('b');
  setImmediate(() => runs.leave('a'));
  const result = await revoking;
  assert.deepEqual(result, { run_id: 'a', generation: a.generation, state: 'drained', still_alive: 0, in_flight_calls: 0,
    in_flight_initial: 1, killed_foreground: 1, killed_jobs: 1 });
  assert.deepEqual(sleeps, [500, 500]);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'].flatMap(signal => [[-leader.pid, signal], [-child.pgid, signal]]));
  assert.deepEqual(order.slice(-2), ['fg-a', 'jobs-a']);
});

test('sampled escaped session survives leader exit, is signalled and reported escaped', async t => {
  const { opts, signals, alive } = simulation([leader, escapee]);
  const sampled = Promise.withResolvers();
  opts.hostsys.descendantPids = () => { sampled.resolve(); return [escapee]; };
  opts.kill = (pid, signal) => signals.push([pid, signal]);
  const { runs } = setup(t, opts);
  runs.issue('r');
  const release = runs.trackProcess('r', leader);
  await Promise.race([sampled.promise, delay(1200, null, { ref: false }), delay(320)]);
  assert.ok(runs.runs.get('r').processes.size >= 2);
  alive.delete(leader.pid);
  release();
  const result = await runs.revoke('r');
  assert.equal(result.state, 'escaped');
  assert.equal(result.still_alive, 1);
  assert.deepEqual(signals, [[-escapee.pgid, 'SIGTERM'], [-escapee.pgid, 'SIGKILL']]);
});

test('unknown scans and unavailable hostsys never prove a drain, startup refuses unknown recovery', async t => {
  const { opts } = simulation();
  opts.hostsys.sessionMembers = () => ({ state: 'unknown', members: [] });
  const { runs, stateDir } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', leader);
  assert.equal((await runs.revoke('r')).state, 'unconfirmed');
  const restart = new RunRegistry({ stateDir, ...opts, hostsys: null });
  await assert.rejects(restart.ready, /Unconfirmed/);
  assert.throws(() => restart.issue('other'), /cleanup/);
});

test('in-flight timeout is bounded and retry confirms drain', async t => {
  const { runs } = setup(t);
  const { run_token } = runs.issue('r');
  runs.authenticateAndEnter(run_token, 'fs_read');
  const start = performance.now();
  const result = await runs.revoke('r');
  assert.equal(result.state, 'draining');
  assert.equal(result.in_flight_calls, 1);
  assert.ok(performance.now() - start < 1500);
  runs.leave('r');
  assert.equal((await runs.revoke('r')).state, 'drained');
});

test('native macOS detached shell and separate job-control group drain within three seconds', async t => {
  const { runs } = setup(t);
  runs.issue('native');
  const shell = spawn('/bin/bash', ['-c', 'set -m; /bin/sleep 15 & echo $!; wait'],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => shell.kill());
  const [bytes] = await once(shell.stdout, 'data');
  const pid = Number(bytes);
  const leaderInfo = runs.hostsys.processInfo(shell.pid);
  const member = runs.hostsys.processInfo(pid);
  t.after(() => {
    if (member && runs.hostsys.processInfo(pid)?.startUs === member.startUs) process.kill(pid);
  });
  assert.equal(member.sid, shell.pid);
  assert.equal(member.pgid, pid);
  runs.trackProcess('native', leaderInfo);
  assert.ok(runs.status('native').still_alive >= 2);
  const start = performance.now();
  const result = await runs.revoke('native');
  assert.equal(result.state, 'drained');
  assert.ok(performance.now() - start < 3000);
  assert.equal(runs.status('native').still_alive, 0);
});

test('event bus isolates generations and runs, freezes copies, deduplicates by job and stops synchronously', async t => {
  const { runs } = setup(t);
  const issued = runs.issue('r');
  runs.issue('other');
  const ctx = runs.authenticateAndEnter(issued.run_token, 'run_shell');
  const received = [];
  const listener = runs.subscribeRunEvents({ runId: 'r', onVerifiedEvent(e) { received.push(e); throw Error('ignored'); } });
  const event = { run_id: 'other', call_id: 'id', phase: 'end', tool: 'run_shell', job_id: 'one',
    screenshots: [{ path: 'a.png', sha256: '0'.repeat(64), data: 'pixels' }], args: 'secret', handoff_nonce: 'secret' };
  runs.emitRunEvent(ctx, event);
  runs.emitRunEvent(ctx, event);
  runs.emitRunEvent(runs.runs.get('other'), event);
  assert.equal(received.length, 1);
  event.screenshots[0].path = 'changed';
  assert.equal(received[0].screenshots[0].path, 'a.png');
  assert.equal(received[0].run_id, 'r');
  assert.ok(Object.isFrozen(received[0]) && Object.isFrozen(received[0].screenshots[0]));
  assert.doesNotMatch(JSON.stringify(received), /secret|pixels/);
  runs.emitRunEvent(ctx, { ...event, job_id: 'two' });
  runs.leave('r');
  runs.runs.get('r').expiresAt = 0;
  runs.issue('r');
  const next = [];
  const sub = runs.subscribeRunEvents({ runId: 'r', onVerifiedEvent: e => next.push(e) });
  runs.emitRunEvent(ctx, { ...event, phase: 'job_end' });
  assert.deepEqual(next, []);
  runs.emitRunEvent(runs.runs.get('r'), event);
  assert.equal(next.length, 1);
  assert.deepEqual(listener.stop(), { verifiedEvents: 2, signatureFailures: 0, parseErrors: 0, readErrors: 0 });
  sub.stop();
  runs.emitRunEvent(runs.runs.get('r'), { ...event, phase: 'job_end' });
  assert.equal(next.length, 1);
});

for (const strict of [false, true]) {
  test('sticky session policy warns and ' + (strict ? 'blocks in strict mode' : 'enforces conditional attribution for exec tools'), async t => {
    const { runs, home } = setup(t, strict ? { hostStrictSession: true } : {});
    const sessionKey = runs.sessions.create().sessionKey;
    const a = runs.issue('a', { cwd: home, readOnly: true });
    runs.issue('b', { cwd: home });
    const events = [];
    runs.subscribeRunEvents({ runId: 'a', onVerifiedEvent: e => events.push(e) });
    await runs.dispatchTool('fs_list', { path: home, _run_token: a.run_token }, () => ({}), { sessionKey });
    let calls = 0;
    const result = runs.dispatchTool('run_shell', { cwd: home, command: 'pwd' }, (_, args, actor) => {
      assert.equal(actor, null);
      calls++;
      return {};
    }, { sessionKey });
    if (strict) await assert.rejects(result, /policy_violation/);
    else await assert.rejects(result, /_run_token/);
    assert.equal(calls, 0);
    const warning = events.find(e => e.phase === 'warning');
    assert.ok(warning.policy_violation);
    assert.equal(warning.status, 'policy_violation');
    assert.equal(runs.runs.get('a').telemetryInFlight, 0);
  });
}

test('a tracked child changing session after sampling is still signalled by identity', async t => {
  const { alive, signals, opts } = simulation();
  opts.hostsys.descendantPids = () => [child];
  const { runs } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', leader);
  runs.trackProcess('r', child);
  alive.set(child.pid, { ...child, sid: child.pid });
  alive.delete(leader.pid);
  const result = await runs.revoke('r');
  assert.deepEqual(signals, [[child.pid, 'SIGTERM'], [child.pid, 'SIGKILL']]);
  assert.equal(result.state, 'drained');
});

test('second scan cannot overlook a late session or unconfirmed job', async t => {
  const { opts } = simulation();
  let snapshots = 0;
  const foreground = { snapshotAndMarkCancelled() { return ++snapshots === 1 ? [] : [leader]; } };
  const { runs } = setup(t, { ...opts, foreground });
  runs.issue('r');
  const result = await runs.revoke('r');
  assert.equal(result.state, 'escaped');
  assert.equal(result.still_alive, 2);
  runs.issue('second');
  const jobs = { snapshotActive: () => [], markKilledAfterRevoke: () => ({ stillAlive: 1, killed: 0 }) };
  assert.equal((await runs.revoke('second', null, jobs)).state, 'escaped');
});

test('host invocation registers a child before yielding and correlates job_end with the start call', async t => {
  const { opts } = simulation();
  const jobStore = { processes: new Map(), onJobEnd: null };
  const { runs } = setup(t, { ...opts, jobStore });
  const { run_token } = runs.issue('r');
  const events = [];
  runs.subscribeRunEvents({ runId: 'r', onVerifiedEvent: e => events.push(e) });
  const started = runs.dispatchTool('job_start', { command: 'sleep 1', _run_token: run_token }, {
    invoke(name, args, { runCtx }) {
      jobStore.processes.set('job', { runId: runCtx.runId, pid: leader.pid, startUs: null, startLowerBoundUs: 50,
        child: { pid: leader.pid, exitCode: null, signalCode: null, once() {} } });
      return Promise.resolve({ job_id: 'job' });
    }
  });
  assert.deepEqual(JSON.parse(readFileSync(runs.runsPath)).runs[0].processes, [leader]);
  const id = (await started)._meta['tensa/auditId'];
  jobStore.onJobEnd('other', 'job', 'done', 0, id);
  jobStore.onJobEnd('r', 'job', 'done', 0, id);
  assert.deepEqual(events.map(e => e.phase), ['start', 'end', 'job_end']);
  assert.ok(events.every(e => e.call_id === id));
  assert.equal(events[1].status, 'started');
  assert.equal(events[2].job_id, 'job');
  await runs.revoke('r');
});

test('sampling recovers after incomplete descendant inspection and persists a late birth time', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { opts, alive } = simulation([leader]);
  const lookup = opts.hostsys.processInfo;
  opts.hostsys.processInfo = () => null;
  const { runs } = setup(t, opts);
  runs.issue('late');
  const proc = { pid: leader.pid, startUs: null, startLowerBoundUs: 500,
    child: { pid: leader.pid, exitCode: null, signalCode: null } };
  runs.trackProcess('late', proc);
  const row = runs.runs.get('late');
  const saved = () => JSON.parse(readFileSync(runs.runsPath)).runs[0].processes;
  assert.equal(saved()[0].startUs, null);
  assert.equal(saved()[0].startLowerBoundUs, 500);
  opts.hostsys.processInfo = lookup;
  opts.hostsys.descendantPids = () => { throw Error('Incomplete descendantPids'); };
  t.mock.timers.tick(250);
  assert.deepEqual(saved(), [leader]);
  assert.equal(row.sampleUnknown, true);
  opts.hostsys.descendantPids = () => [];
  t.mock.timers.tick(250);
  assert.equal(row.sampleUnknown, false);
  alive.clear();
  t.mock.timers.tick(250);
  assert.deepEqual(saved(), []);
});

test('an incomplete descendant scan prevents a confirmed revoke', async t => {
  const { opts } = simulation([leader]);
  opts.hostsys.descendantPids = () => { throw Error('Incomplete descendantPids'); };
  const { runs } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', leader);
  assert.equal((await runs.revoke('r')).state, 'unconfirmed');
  assert.equal((await runs.revoke('r')).state, 'drained');
});

test('unresolved spawn time is never promoted after restart', async t => {
  const { opts, signals } = simulation([leader]);
  const { runs, stateDir } = setup(t, opts);
  runs.issue('r');
  runs.trackProcess('r', { ...leader, startUs: null, startLowerBoundUs: 500 });
  clearInterval(runs.runs.get('r').timer);
  await assert.rejects(new RunRegistry({ stateDir, ...opts }).ready, /Unconfirmed/);
  assert.deepEqual(signals, []);
});

test('only an otherwise successful fs_search treats exit 1 as zero matches', () => {
  assert.equal(isToolError('fs_search', { exit_code: 1 }), false);
  for (const data of [{ timed_out: true }, { cancelled: true }, { error: 'failed' }, { exit_code: 2 }]) {
    assert.equal(isToolError('fs_search', { exit_code: 1, ...data }), true);
  }
  assert.equal(isToolError('run_shell', { exit_code: 1 }), true);
});
