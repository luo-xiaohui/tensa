import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunRegistry, buildTargetHint, sanitizeShellCommandHint } from '../src/mac-agent-host/run-registry.mjs';
import { HOST_META_AUDIT_KEY } from '../src/shared/host-contract.mjs';

const delivery = { task_id: 'one', turn: 1, handoff_nonce: 'f'.repeat(32) };

function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'attribution-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'work'), file = join(cwd, 'note.txt'), stateDir = join(home, 'state');
  const outboxDir = join(home, 'outbox');
  mkdirSync(cwd);
  mkdirSync(outboxDir);
  writeFileSync(file, 'needle\n');
  const runs = new RunRegistry({ home, stateDir });
  const events = [], actors = [];
  function issue(runId = 'run', options = {}) {
    const issued = runs.issue(runId, { cwd, ...options });
    runs.subscribeRunEvents({ runId, onVerifiedEvent: e => events.push(e) });
    return issued;
  }
  function task(runId) {
    const root = join(home, 'turns', runId), outboxDir = join(root, 'outbox');
    mkdirSync(outboxDir, { recursive: true });
    const path = join(root, 'TASK.md');
    writeFileSync(path, runId);
    return { path, ...issue(runId, { outboxDir, readOnly: true }) };
  }
  function invoke(tool, args, actor) {
    actors.push(actor);
    assert.ok(!Object.hasOwn(args, '_run_token'));
    const path = args.path && runs.resolvePath(args.path);
    if (tool === 'fs_read') {
      if (path.startsWith(stateDir)) throw Error('Protected credential');
      return { text: readFileSync(path, 'utf8') };
    }
    if (tool === 'fs_edit') writeFileSync(path, readFileSync(path, 'utf8').replace(args.old_text, args.new_text));
    if (tool === 'fs_write') {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, args.content);
    }
    if (tool === 'fs_search') return { match_count: Number(readFileSync(file, 'utf8').includes(args.query)) };
    return {};
  }
  function call(tool, args, sessionKey, fn = invoke) {
    return runs.dispatchTool(tool, args, fn, { sessionKey });
  }
  function pair(runId, tool, hint, status = 'ok', result) {
    const callId = result?._meta[HOST_META_AUDIT_KEY] ?? events.at(-1)?.call_id;
    const rows = events.filter(e => e.call_id === callId && e.phase !== 'warning');
    assert.deepEqual(rows.map(e => e.phase), ['start', 'end']);
    for (const e of rows) {
      assert.equal(e.run_id, runId);
      assert.equal(e.tool, tool);
      assert.equal(e.target_hint, hint);
    }
    assert.equal(rows[1].status, status);
    assert.ok(Number.isInteger(rows[1].elapsed_ms));
    return rows[1];
  }
  t.after(() => {
    for (const row of runs.runs.values()) {
      assert.equal(row.inFlight, 0);
      assert.equal(row.telemetryInFlight, 0);
    }
  });
  const session = () => runs.sessions.create().sessionKey;
  return { home, cwd, file, stateDir, outboxDir, runs, issue, task, call, events, pair, actors, session };
}

test('attributed manual calls preserve execution and real search counts', async t => {
  const { cwd, file, issue, call, actors, pair } = setup(t);
  issue('run', { readOnly: false });
  for (const [tool, args, hint] of [
    ['fs_read', { path: file }, 'note.txt'],
    ['fs_edit', { path: '~/work/note.txt', old_text: 'needle', new_text: 'updated' }, 'note.txt'],
    ['fs_search', { path: 'work', query: 'updated' }, '.'],
    ['fs_list', { path: cwd }, '.'],
    ['fs_write', { path: 'work/new/sub/file', content: 'sample' }, 'new/sub/file']
  ]) {
    const result = await call(tool, args);
    assert.equal(actors.at(-1), null);
    const end = pair('run', tool, hint, 'ok', result);
    if (tool === 'fs_search') assert.equal(end.match_count, 1);
  }
  await assert.rejects(() => call('run_shell', { cwd, command: 'pwd' }), /_run_token/);
  await assert.rejects(() => call('run_shell', { command: "cd '" + cwd + "' && pwd" }), /_run_token/);
  assert.equal(readFileSync(file, 'utf8'), 'updated\n');
});

test('unrelated manual paths, shell boundaries and explicit cwd', async t => {
  const { home, file, cwd, issue, call, events } = setup(t);
  const other = join(home, 'workshop');
  await call('fs_read', { path: file });
  issue();
  await call('fs_list', { path: other });
  await assert.rejects(() => call('run_shell', { command: 'cd ' + other + ' && pwd' }), /_run_token/);
  await assert.rejects(() => call('run_shell', { cwd: other, command: 'cd ' + cwd }), /_run_token/);
  await assert.rejects(() => call('job_start', { command: 'echo /prefix' + cwd }), /_run_token/);
  assert.deepEqual(events, []);
});

test('shared cwd ambiguity, deeper root and tie with outbox anchor', async t => {
  const { issue, runs, file, cwd, call, pair, events } = setup(t);
  issue('a');
  issue('b');
  assert.ok(runs.attributeTelemetryDetailed('fs_read', { path: file }).ambiguousSharedCwd);
  await call('fs_read', { path: file });
  const nested = join(cwd, 'nested');
  mkdirSync(nested);
  issue('nested', { cwd: nested, outboxDir: nested });
  await call('fs_list', { path: nested });
  pair('nested', 'fs_list', '.');
  issue('tie', { cwd: nested });
  assert.deepEqual(runs.attributeTelemetryDetailed('fs_list', { path: nested }),
    { ctx: null, isAnchor: false, ambiguousSharedCwd: false });
  assert.equal(events.length, 2);
});

test('aliases, missing leaves, command quoting, outbox and separate telemetry pin', t => {
  const { issue, runs, file, cwd, home, outboxDir } = setup(t);
  const alias = join(home, 'work alias');
  symlinkSync(cwd, alias);
  symlinkSync(home, join(cwd, 'outside'));
  issue('r', { cwd: alias, outboxDir });
  assert.equal(runs.attributeTelemetry('fs_write', { path: 'work/outside/unrelated' }), null);
  for (const [tool, args] of [
    ['fs_stat', { paths: [null, join(alias, 'new/file')] }], ['fs_mkdir', { dst: join(outboxDir, 'new') }],
    ['fs_move', { src: file }], ['job_start', { command: 'cd "' + alias + '"&&pwd' }],
    ['job_start', { cwd: outboxDir }], ['run_shell', { command: 'ls --path=' + file }]
  ]) {
    const ctx = runs.attributeTelemetry(tool, args, { callId: 'test' });
    assert.equal(ctx.runId, 'r');
    assert.equal(ctx.callId, 'test');
    assert.ok(ctx.telemetryOnly);
    assert.equal(runs.runs.get('r').inFlight, 0);
    assert.equal(runs.runs.get('r').telemetryInFlight, 1);
    runs.leave(ctx.runId, ctx);
  }
});

test('expired, revoked, aborted, empty-secret and inactive runs are excluded', async t => {
  const { issue, runs, call, file, events, pair } = setup(t);
  for (const id of ['expired', 'revoked', 'flagged', 'empty', 'inactive']) issue(id);
  runs.runs.get('expired').expiresAt = 0;
  runs.runs.get('revoked').status = 'revoked';
  runs.runs.get('flagged').revokedController.abort();
  runs.runs.get('empty').runSecret = '';
  runs.runs.get('inactive').status = 'expired';
  await call('fs_read', { path: file });
  assert.deepEqual(events, []);
  issue('live');
  await call('fs_read', { path: file });
  pair('live', 'fs_read', 'note.txt');
});

test('manual invalid DONE lacks actor and proof, unrelated files stay ordinary', async t => {
  const { issue, runs, call, outboxDir, cwd, events, pair, actors } = setup(t);
  issue('r', { outboxDir, delivery });
  const done = join(outboxDir, 'DONE.json');
  await assert.rejects(call('fs_write', { path: done, content: '{}', overwrite: false }));
  assert.ok(!existsSync(done));
  assert.equal(runs.runs.get('r').deliverySlot.accepted, null);
  pair('r', 'fs_write', done, 'error');
  for (const path of [join(cwd, 'DONE.json'), join(outboxDir, 'RESULT.md')]) {
    await call('fs_write', { path, content: 'ordinary' });
    assert.equal(actors.at(-1), null);
    assert.equal(readFileSync(path, 'utf8'), 'ordinary');
  }
  assert.ok(events.every(e => !e.receipt_sha256 && !e.delivery_kind));
});

test('explicit credential errors never fall back to path attribution', async t => {
  const { issue, runs, call, file, events, actors } = setup(t);
  issue();
  const expired = issue('expired'), revoked = issue('revoked');
  runs.runs.get('expired').expiresAt = 0;
  runs.runs.get('revoked').revokedController.abort();
  for (const token of [null, '', 'short', 'x'.repeat(43), expired.run_token, revoked.run_token]) {
    await assert.rejects(call('fs_read', { path: file, _run_token: token }));
  }
  assert.deepEqual(events, []);
  assert.deepEqual(actors, []);
});

test('explicit credentials beat a deeper workspace', async t => {
  const { issue, home, call, file, actors, pair } = setup(t);
  const parent = issue('parent', { cwd: home });
  issue('nested');
  await call('fs_read', { path: file, _run_token: parent.run_token });
  assert.equal(actors[0].runId, 'parent');
  pair('parent', 'fs_read', 'work/note.txt');
});

test('registered handoff preserves its original proof on retry', async t => {
  const { issue, outboxDir, call, pair } = setup(t);
  issue('r', { cwd: outboxDir, outboxDir, delivery });
  const args = { path: join(outboxDir, 'DONE.json'), overwrite: false,
    content: JSON.stringify({ ...delivery, status: 'completed', result_markdown: 'done' }) };
  const first = await call('fs_write', args), second = await call('fs_write', args);
  assert.equal(pair('r', 'fs_write', 'DONE.json', 'ok', first).delivery_kind, 'handoff');
  assert.ok(!pair('r', 'fs_write', 'DONE.json', 'duplicate', second).receipt_sha256);
});

test('unexpected invoke exception still ends telemetry', async t => {
  const { issue, call, file, pair } = setup(t);
  issue();
  await assert.rejects(call('fs_write', { path: file }, null, () => { throw Error('unexpected'); }), /unexpected/);
  pair('run', 'fs_write', 'note.txt', 'error');
});

test('protected credential paths and runtime errors redact target hints', async t => {
  const { issue, home, stateDir, call, file, pair, events } = setup(t);
  issue('run', { cwd: home });
  await assert.rejects(call('fs_read', { path: join(stateDir, 'token') }));
  pair('run', 'fs_read', '<redacted>', 'error');
  await assert.rejects(call('fs_read', { path: file }, null, () => { throw Error('protected credential'); }));
  assert.equal(events.at(-1).target_hint, '<redacted>');
});

test('telemetry callback exceptions never interrupt the tool or leak counters', async t => {
  const { issue, runs, call, file } = setup(t);
  issue();
  const counts = [];
  runs.subscribeRunEvents({ runId: 'run', onVerifiedEvent() {
    const row = runs.runs.get('run');
    counts.push([row.inFlight, row.telemetryInFlight]);
    throw Error('unavailable');
  } });
  await call('fs_read', { path: file });
  assert.deepEqual(counts, [[0, 1], [0, 1]]);
});

test('multi-path conflict drops attribution regardless of root lengths or # fragment', t => {
  const { issue, runs, home } = setup(t);
  const a = join(home, 'b'), b = join(home, 'projects/longer');
  issue('a', { cwd: a });
  issue('b', { cwd: b });
  assert.equal(runs.attributeTelemetry('fs_copy', { src: a, dst: b }), null);
  assert.equal(runs.attributeTelemetry('run_shell', { command: 'echo ' + a + ' #frag ' + b }), null);
});

test('telemetry-only reference never blocks revoke', async t => {
  const { issue, runs, file } = setup(t);
  issue();
  const ctx = runs.attributeTelemetry('fs_read', { path: file });
  assert.ok(ctx.telemetryOnly);
  assert.equal((await runs.revoke('run')).state, 'drained');
  runs.leave('run', ctx);
});

test('parallel shared cwd uses distinct TASK.md session anchors without leaking unrelated paths', async t => {
  const { task, session, call, file, cwd, pair, actors, events, home, runs } = setup(t);
  const a = task('a'), b = task('b'), sa = session(), sb = session();
  for (const [item, sid] of [[a, sa], [b, sb]]) {
    await call('fs_read', { path: item.path }, sid);
    pair(item.run_id, 'fs_read', 'TASK.md');
  }
  const [ra, rb] = await Promise.all([call('fs_read', { path: file }, sa), call('fs_list', { path: cwd }, sb)]);
  pair('a', 'fs_read', 'note.txt', 'ok', ra);
  pair('b', 'fs_list', '.', 'ok', rb);
  assert.ok(!ra.data._subagent_hint && !rb.data._subagent_hint);
  assert.ok(actors.every(a => a === null));
  const before = events.length;
  await call('fs_list', { path: home }, sa);
  assert.equal(runs.attributeTelemetryForSession('a', 'fs_copy', { src: file, dst: home }), null);
  assert.equal(events.length, before);
});

test('concurrent session conflict poisons fallback, returns _subagent_hint, still accepts explicit token', async t => {
  const { task, session, call, file, events, pair, runs } = setup(t);
  const a = task('a'), b = task('b'), sid = session();
  await call('fs_read', { path: a.path }, sid);
  await call('fs_read', { path: b.path }, sid);
  assert.ok(runs.sessions.get(sid).telemetryShared);
  const before = events.length;
  const result = await call('fs_read', { path: file }, sid);
  assert.match(result.data._subagent_hint, /_run_token/);
  assert.equal(events.length, before);
  const explicit = await call('fs_read', { path: file, _run_token: b.run_token }, sid);
  assert.ok(!explicit.data._subagent_hint);
  pair('b', 'fs_read', 'note.txt');
});

test('a session that opened a task cannot leave its limits by dropping the token', async t => {
  const { task, session, call, home, runs } = setup(t);
  const a = task('a'), bound = session(), other = session(), stray = join(home, 'stray.txt');
  await call('fs_read', { path: a.path }, bound);
  for (const tool of ['fs_write', 'fs_edit']) await assert.rejects(call(tool, { path: stray, content: 'x' }, bound), /_run_token/);
  assert.ok(!existsSync(stray));
  await call('fs_write', { path: stray, content: 'my own chat' }, other);
  assert.equal(readFileSync(stray, 'utf8'), 'my own chat');
  await runs.revoke('a');
  await call('fs_write', { path: join(home, 'later.txt'), content: 'ordinary again' }, bound);
});

test('sequential session reuse rebinds after revocation', async t => {
  const { task, session, call, file, pair, runs, issue } = setup(t);
  const sid = session();
  await call('fs_read', { path: task('a').path }, sid);
  await runs.revoke('a');
  const b = task('b');
  issue('other');
  await call('fs_read', { path: b.path }, sid);
  await call('fs_read', { path: file }, sid);
  pair('b', 'fs_read', 'note.txt');
});

test('TASK.md wins exact depth ties, command hints and desktop hints discard arguments', t => {
  const { runs, task, issue } = setup(t);
  const a = task('a');
  issue('b', { cwd: a.path });
  const result = runs.attributeTelemetryDetailed('fs_read', { path: a.path });
  assert.equal(result.ctx.runId, 'a');
  assert.ok(result.isAnchor);
  runs.leave('a', result.ctx);
  for (const [command, hint] of [['', '<shell>'], ['X=1', '<env>'], ['X=1 sudo -E /usr/bin/git status /tmp/key', 'git status'],
    ['env A=B npm --prefix=/Users/x', 'npm'], ['echo secret', 'echo'], ['git abc=secret', 'git']]) {
    assert.equal(sanitizeShellCommandHint(command), hint);
  }
  assert.equal(buildTargetHint('mac_open', { target: 'https://example.org/key' }), 'https://');
  assert.equal(buildTargetHint('mac_clipboard', { action: 'get', text: 'hidden' }), 'get');
  assert.equal(buildTargetHint('job_status', { job_id: 'a'.repeat(50) }).length, 40);
});

test('memory-isolated leases admit TASK.md bootstrap and only scoped file tools', async t => {
  const { home, file, issue, call, actors, outboxDir } = setup(t);
  const path = join(home, 'TASK.md');
  writeFileSync(path, 'brief');
  const { run_token: token } = issue('isolated', { memoryIsolated: true, outboxDir });
  assert.equal((await call('fs_read', { path })).data.text, 'brief');
  await assert.rejects(call('fs_read', { path: file }), /_run_token/);
  await assert.rejects(call('fs_read', { path: join(home, '.gemini/memory/item') }), /_run_token/);
  await assert.rejects(call('run_shell', { command: 'pwd', _run_token: token }), /policy_violation/);
  assert.equal((await call('fs_read', { path: file, _run_token: token })).data.text, 'needle\n');
  assert.equal(actors.at(-1).memoryIsolated, true);
});

test('isolated delivery admits progress and completion, then releases the tokenless guard', async t => {
  const { issue, call, file, outboxDir, runs } = setup(t);
  const { run_token } = issue('iso', { memoryIsolated: true, outboxDir, delivery, readOnly: true });
  const args = { _run_token: run_token, handoff_nonce: delivery.handoff_nonce };
  assert.ok(runs.runs.get('iso').allowedTools.includes('subagent_request_images'));
  await call('subagent_progress', { ...args, message: 'working' });
  assert.equal(JSON.parse(readFileSync(join(outboxDir, 'progress.json'))).message, 'working');
  await assert.rejects(call('fs_read', { path: file }), /_run_token/);
  await call('subagent_complete', { ...args, result: 'finished' });
  assert.equal(readFileSync(join(outboxDir, 'RESULT.md'), 'utf8'), 'finished');
  assert.equal(JSON.parse(readFileSync(join(outboxDir, 'DONE.json'))).status, 'completed');
  assert.equal((await call('fs_read', { path: file })).data.text, 'needle\n');
});

test('isolated lease requires roots, limits tools and accepts a canonical TASK.md alias only', async t => {
  const { home, cwd, outboxDir, runs, file, issue, call } = setup(t);
  const spec = { memoryIsolated: true, cwd, outboxDir };
  for (const key of ['cwd', 'outboxDir']) {
    assert.throws(() => runs.issue('missing', { ...spec, [key]: undefined }), /workspace and outbox/);
  }
  const { run_token } = issue('iso', { ...spec, allowedTools: ['fs_read', 'run_shell'] });
  assert.deepEqual(runs.runs.get('iso').allowedTools, ['fs_read']);
  await assert.rejects(call('run_shell', { _run_token: run_token, command: 'pwd' }), /policy_violation/);
  writeFileSync(join(home, 'TASK.md'), 'brief');
  symlinkSync(home, join(home, 'alias'));
  assert.equal((await call('fs_read', { path: join(home, 'alias/TASK.md') })).data.text, 'brief');
  await assert.rejects(call('fs_read', { path: file }), /_run_token/);
  await assert.rejects(call('fs_read', { path: join(home, 'alias/work/note.txt') }), /_run_token/);
  for (const tool of ['mac_clipboard', 'mac_open', 'mac_applescript', 'job_status', 'job_list', 'run_shell']) {
    await assert.rejects(call(tool, {}), /_run_token|policy_violation/);
  }
  await call('host_info', {});
  rmSync(join(home, 'TASK.md'));
  symlinkSync(file, join(home, 'TASK.md'));
  await assert.rejects(call('fs_read', { path: join(home, 'TASK.md') }), /_run_token/);
  const normal = join(home, 'normal');
  mkdirSync(normal);
  writeFileSync(join(normal, 'file'), 'ordinary');
  issue('ordinary', { cwd: normal });
  assert.equal((await call('fs_read', { path: join(normal, 'file') })).data.text, 'ordinary');
  await runs.revoke('iso');
  assert.equal((await call('fs_read', { path: file })).data.text, 'needle\n');
});
