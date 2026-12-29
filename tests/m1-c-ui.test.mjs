import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createVerificationResult, verificationNotice } from '../src/ui/native/components/verification-result.mjs';
import { createWorktreeInspector } from '../src/ui/native/components/worktree-inspector.mjs';
import { describeHistoryStatus, sameTurnProps } from '../src/ui/native/components/workspace-helpers.mjs';
import { turnRecoveryKind, createTurnViews, useTurnState, useTurnRefs } from '../src/ui/native/components/workspace-turn.mjs';
import { buildRunSegments } from '../src/ui/native/shared.mjs';
import { failureHint } from '../src/shared/failure-guide.mjs';
import { statusPhaseForRunStatus } from '../src/shared/status-phase.mjs';
import { VERIFICATION_ERROR_CODES } from '../src/shared/verification-contract.mjs';

const forbidden = /Seatbelt|sandbox-exec|argv|exitCode|stderr|stdout|snapshotHash|PGID|SIGTERM|SIGKILL|fail-closed|verifyCommands/i;
const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n).includes(label))[0];
const base = { status: 'passed', total: 3, passed: 3, durationMs: 24100, executionMode: 'seatbelt', workspaceScope: 'worktree' };

function card(t, overrides, detailOverrides) {
  const calls = [];
  const harness = createMiniReact();
  const UI = createUiKit({ React: harness.R });
  const store = createRpcStore({ transport: raw => {
    const { method, id, params } = JSON.parse(raw);
    calls.push([method, params]);
    store.receive(id, { found: true, configured: true,
      commands: ['passed', 'failed', 'skipped'].map((status, index) => ({ status, index, label: '测试' + index, durationMs: 1234 })),
      ...detailOverrides,
      ...(params.output ? params.offset ? { text: '**end**', nextOffset: null } : { text: '<img>', nextOffset: 5 } : {}) });
  } });
  t.after(() => store.dispose());
  const Card = createVerificationResult({ UI, store });
  const props = { run: { runId: 'r', agentStatus: 'completed', verification: { ...base, ...overrides } },
    onToggle: (_, open) => { props.expanded = open; } };
  const render = () => {
    const tree = harness.expand(UI.h(Card, props));
    harness.flushEffects();
    assert.doesNotMatch(textOf(tree), forbidden);
    return tree;
  };
  return { calls, render };
}

test('V36 collapsed success, lazy command metadata, two plain text pages', async t => {
  const { render, calls } = card(t);
  const tree = render();
  assert.match(textOf(tree), /✓ 验证通过 · 3\/3 · 24.1 秒/);
  assert.deepEqual(calls, []);
  button(tree, '验证通过').props.onClick();
  render();
  await tick();
  const open = render();
  assert.match(textOf(open), /隔离工作区 · 受限执行.*测试0.*1.2 秒/);
  assert.deepEqual(calls, [['runs.verify', { runId: 'r' }]]);
  await button(open, '查看输出').props.onClick();
  await button(render(), '加载更多').props.onClick();
  assert.deepEqual(calls.slice(1).map(([, p]) => p.offset), [0, 5]);
  const done = render();
  assert.equal(textOf(findAll(done, n => n.type === 'pre')[0]), '<img>**end**');
  assert.equal(button(done, '加载更多'), undefined);
});

test('V36 failures open automatically, access, evidence and changed files are visible', async t => {
  for (const status of ['failed', 'timed_out']) {
    const { render } = card(t, { status, passed: 1 });
    render();
    await tick();
    const tree = render();
    assert.ok(button(tree, status === 'failed' ? '验证未通过' : '验证超时'));
    assert.match(textOf(tree), /测试0.*通过.*测试1.*未通过.*测试2.*未执行.*查看输出/);
  }
  for (const [v, msg] of [
    [{ status: 'permission_denied' }, '子智能体已完成任务，当前权限不支持运行验证'],
    [{ executionMode: 'full-access' }, '全权限执行验证'],
    [{ snapshot: { changedDuringVerify: true } }, '验证期间文件发生变化'],
    [{ incomplete: true }, '验证记录不完整'], [{ freshness: 'stale' }, '验证后文件已改动']
  ]) assert.ok(textOf(card(t, v).render()).includes(msg));
});

test('V36 reserved events, status, memoization, natural guidance and safe recovery', () => {
  for (const errorCode of VERIFICATION_ERROR_CODES) {
    const hint = failureHint(errorCode);
    assert.match(hint, /。.+。/);
    assert.doesNotMatch(hint, forbidden);
    assert.notEqual(turnRecoveryKind({ status: 'failed', errorCode, errorMessage: '权限' }, 'read-only', true), 'elevate');
  }
  assert.equal(statusPhaseForRunStatus('running', 'verifying'), 'verifying');
  assert.equal(describeHistoryStatus({ status: 'running', executionPhase: 'verifying' }).label, '正在验证改动');
  assert.equal(describeHistoryStatus({ status: 'failed', latestErrorCode: 'verify-timeout' }).label, '验证超时');
  assert.equal(describeHistoryStatus({ status: 'failed', latestErrorCode: 'verify-failed' }).label, '验证未通过');
  assert.deepEqual(buildRunSegments([{ type: 'tool_call', id: 'tensa:verify:v1:cmd:0' },
    { type: 'tool_call', itemId: 'tensa:verify:v1:cmd:1' }, { type: 'tool_call', kind: 'verification_summary' }]), []);
  const prev = { run: { runId: 'r', verification: base } };
  assert.equal(sameTurnProps(prev, structuredClone(prev)), true);
  for (const next of [{ ...prev, expandedVerify: true }, { run: { ...prev.run, executionPhase: 'verifying' } },
    { run: { ...prev.run, verification: { ...base, incomplete: true } } }]) assert.equal(sameTurnProps(prev, next), false);
});

test('V36 inspector shows stale review in summary and existing apply confirmation', async t => {
  assert.deepEqual(verificationNotice(null), { text: '', risk: '' });
  assert.deepEqual(verificationNotice({ ...base, freshness: 'current' }), { text: '验证通过，文件一致', risk: '' });
  for (const v of [{ status: 'failed' }, { status: 'timed_out' }, { ...base, freshness: 'unknown' },
    { ...base, freshnessReason: 'changed-during-verify' }]) assert.ok(verificationNotice(v).risk);
  const harness = createMiniReact();
  const UI = createUiKit({ React: harness.R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.request = async () => ({ verification: { ...base, freshness: 'stale' }, worktree: { status: 'active' },
    snapshotHash: 'abc', files: [{ path: 'a.js', status: 'M' }], targetBranch: 'main', diffText: 'diff --git a/a.js b/a.js' });
  const { WorktreeInspector } = createWorktreeInspector({ UI, store });
  function render() {
    const tree = harness.expand(UI.h(WorktreeInspector, { sessionId: 's' }));
    harness.flushEffects();
    return tree;
  }
  render();
  await tick();
  const tree = render();
  assert.match(textOf(tree), /验证后文件已改动/);
  findByTestId(tree, 'agysub-wt-apply').props.onClick();
  assert.match(textOf(findByTestId(render(), 'agysub-wt-confirm')), /验证后文件已改动，请核对改动/);
});

test('V36 streamed final answer keeps exactly one verification card with working expansion', async t => {
  const harness = createMiniReact();
  const UI = createUiKit({ React: harness.R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.loadVerification = async () => ({ configured: true, commands: [] });
  const run = { runId: 'streamed', finalText: '完成测试', status: 'completed', verification: base };
  const { prepareTurns } = createTurnViews({ UI, store, Widgets: { NativeMarkdownView: ({ markdown }) => markdown } });
  function Turns() {
    return prepareTurns({ view: { session: {}, latestRun: run }, state: useTurnState(UI.R), refs: useTurnRefs(UI.R),
      runs: [run], latestEvents: [{ type: 'text_done', payload: { text: run.finalText } }] })();
  }
  const render = () => {
    const tree = harness.expand(UI.h(Turns, {}));
    harness.flushEffects();
    return tree;
  };
  const tree = render();
  assert.equal(textOf(tree).split(run.finalText).length, 2);
  assert.equal(textOf(tree).split('验证通过').length, 2);
  button(tree, '验证通过').props.onClick();
  render();
  await tick();
  assert.ok(button(render(), '查看输出'));
});

test('P2-07 metadata failure retries independently and pending output cannot update after unmount', async () => {
  const harness = createMiniReact();
  const { R } = harness;
  const cleanups = [];
  let writes = 0;
  const { useEffect, useState } = R;
  R.useEffect = (fn, deps) => useEffect(() => {
    const cleanup = fn();
    if (cleanup) cleanups.push(cleanup);
    return cleanup;
  }, deps);
  R.useState = initial => {
    const [value, set] = useState(initial);
    return [value, next => { writes++; set(next); }];
  };
  const UI = createUiKit({ React: R });
  const output = Promise.withResolvers();
  let attempts = 0;
  const Card = createVerificationResult({ UI, store: { async loadVerification(id, offset) {
    if (offset != null) return output.promise;
    if (++attempts === 1) throw new Error('offline');
    return { configured: true, commands: [{ label: '检查', status: 'passed' }] };
  } } });
  const render = () => {
    const tree = harness.expand(UI.h(Card, { run: { runId: 'r', verification: base }, expanded: true }));
    harness.flushEffects();
    return tree;
  };
  render();
  await tick();
  const error = render();
  assert.match(textOf(error), /验证记录读取失败，请重试。/);
  button(error, '重试').props.onClick();
  render();
  await tick();
  const ready = render();
  assert.match(textOf(ready), /检查/);
  const pending = button(ready, '查看输出').props.onClick();
  cleanups.forEach(fn => fn());
  const before = writes;
  output.resolve({ configured: true, text: 'late' });
  await pending;
  assert.equal(writes, before);
});

test('S3 planned card suppresses unknown-freshness warning and hides view-output button', async t => {
  const verification = { status: 'planned', total: 2, passed: 0, durationMs: 0, freshness: 'unknown' };
  const { render } = card(t, verification, {
    verification,
    commands: [
      { index: 0, label: '测试0', status: 'planned' },
      { index: 1, label: '测试1', status: 'planned' }
    ]
  });
  const collapsed = render();
  assert.match(textOf(collapsed), /等待验证/);
  assert.doesNotMatch(textOf(collapsed), /无法确认验证记录/);
  button(collapsed, '等待验证').props.onClick();
  render();
  await tick();
  const open = render();
  assert.doesNotMatch(textOf(open), /无法确认验证记录/);
  assert.equal(button(open, '查看输出'), undefined);
});

test('S3 expanding a planned card updates title, counts and duration from the same result', async t => {
  const { render } = card(t, { status: 'planned', total: 2, passed: 0, durationMs: 0 }, {
    verification: { status: 'passed', total: 2, passed: 2, durationMs: 1200 },
    commands: [0, 1].map(index => ({ index, status: 'passed' }))
  });
  const head = button(render(), '等待验证');
  assert.equal(textOf(head), '等待验证 · 0/2 · 0.0 秒');
  head.props.onClick();
  render();
  await tick();
  assert.equal(textOf(button(render(), '验证通过')), '✓ 验证通过 · 2/2 · 1.2 秒');
});

test('S3 running card gates view-output button on finished command without false unknown warning', async t => {
  const runningZero = { status: 'running', total: 2, passed: 0, durationMs: 500, freshness: 'unknown' };
  const c0 = card(t, runningZero, {
    verification: runningZero,
    commands: [
      { index: 0, label: '测试0', status: 'running' },
      { index: 1, label: '测试1', status: 'planned' }
    ]
  });
  const collapsed0 = c0.render();
  assert.match(textOf(collapsed0), /正在验证改动/);
  assert.doesNotMatch(textOf(collapsed0), /无法确认验证记录/);
  button(collapsed0, '正在验证改动').props.onClick();
  c0.render();
  await tick();
  const open0 = c0.render();
  assert.doesNotMatch(textOf(open0), /无法确认验证记录/);
  assert.equal(button(open0, '查看输出'), undefined);

  const runningOne = { status: 'running', total: 2, passed: 1, durationMs: 1200, freshness: 'unknown' };
  const c1 = card(t, runningOne, {
    verification: runningOne,
    commands: [
      { index: 0, label: '测试0', status: 'passed', durationMs: 1200 },
      { index: 1, label: '测试1', status: 'running' }
    ]
  });
  const collapsed1 = c1.render();
  assert.doesNotMatch(textOf(collapsed1), /无法确认验证记录/);
  button(collapsed1, '正在验证改动').props.onClick();
  c1.render();
  await tick();
  const open1 = c1.render();
  assert.doesNotMatch(textOf(open1), /无法确认验证记录/);
  assert.ok(button(open1, '查看输出'));
});

test('S3 non-terminal cards still surface honest incomplete/corrupt/unavailable warnings', t => {
  for (const status of ['planned', 'running']) {
    for (const extra of [{ incomplete: true }, { evidenceState: 'corrupt' }, { evidenceState: 'unavailable' }]) {
      const text = textOf(card(t, { status, freshness: 'unknown', ...extra }).render());
      assert.match(text, /验证记录不完整/);
      assert.doesNotMatch(text, /无法确认验证记录/);
    }
  }
});

test('S3 verificationNotice handles non-terminal and all terminal statuses under freshness/evidence states', () => {
  assert.deepEqual(verificationNotice({ status: 'planned', freshness: 'unknown' }), {
    text: '等待验证', risk: '等待验证，请核对改动后再继续。'
  });
  assert.deepEqual(verificationNotice({ status: 'running', freshness: 'unknown' }), {
    text: '正在验证改动', risk: '正在验证改动，请核对改动后再继续。'
  });
  for (const status of ['planned', 'running']) {
    for (const extra of [{ incomplete: true }, { evidenceState: 'corrupt' }, { evidenceState: 'unavailable' }]) {
      const notice = verificationNotice({ status, freshness: 'unknown', ...extra });
      assert.match(notice.text, /验证记录不完整/);
      assert.doesNotMatch(notice.text, /无法确认验证记录/);
      assert.ok(notice.risk);
    }
  }
  const terminals = ['passed', 'failed', 'timed_out', 'permission_denied', 'skipped', 'cancelled'];
  for (const status of terminals) {
    const unknown = verificationNotice({ status, freshness: 'unknown' });
    assert.match(unknown.text, /无法确认验证记录/);
    assert.ok(unknown.risk);

    const stale = verificationNotice({ status, freshness: 'stale' });
    assert.match(stale.text, /验证后文件已改动/);
    assert.ok(stale.risk);

    const during = verificationNotice({ status, snapshot: { changedDuringVerify: true } });
    assert.match(during.text, /验证期间文件发生变化/);
    assert.ok(during.risk);

    const inc = verificationNotice({ status, incomplete: true });
    assert.match(inc.text, /验证记录不完整/);
    assert.ok(inc.risk);
  }
});
