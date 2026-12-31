import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  APPROVAL_AX_RECHECK_MS, AX_RECHECK_MS, approvalClearedByInspect, axRecheckIntervalMs,
  buildTaskBrief, createGeminiDesktopBackend
} from '../src/backends/gemini-desktop/index.mjs';
import { canonicalPayloadForHmac } from '../src/backends/gemini-desktop/mac-agent-client.mjs';
import { parseConversationState } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { GEMINI_APPROVAL_TEXT, resolveApprovalStatus } from '../src/ui/native/shared.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const WAIT = { phase: 'waiting_approval', text: '等待 Gemini Desktop 审批：run_shell' };
const RUN = { phase: 'running', text: 'Gemini Desktop 已获批准，正在执行 run_shell…' };

test('approval banner ranks live status over stale summary/detail and never shows after a terminal run', () => {
  const stale = { latestStatusPhase: 'waiting_approval' };
  const ok = { latestStatusPhase: 'running' };
  const r = args => resolveApprovalStatus({ backend: 'gemini-desktop', running: true, ...args });
  // The reported bug: live already running, detail session / summary still waiting -> no card.
  assert.equal(r({ liveStatus: RUN, summaryRow: stale, session: stale, rawLine: RUN.text }).waiting, false);
  assert.equal(r({ liveStatus: RUN, summaryRow: stale, session: stale, rawLine: RUN.text }).text, RUN.text);
  // No live event yet: the live-patched summary row beats the loaded detail.
  assert.equal(r({ summaryRow: ok, session: stale }).waiting, false);
  assert.equal(r({ session: stale }).waiting, true);
  // Real wait and re-approval after a resume both show the card with the concise copy.
  assert.deepEqual(r({ liveStatus: WAIT, summaryRow: ok, rawLine: WAIT.text }), { waiting: true, text: WAIT.text });
  assert.deepEqual(r({ liveStatus: { phase: 'waiting_approval', text: '等待审批' }, rawLine: '等待审批' }),
    { waiting: true, text: GEMINI_APPROVAL_TEXT });
  assert.equal(GEMINI_APPROVAL_TEXT, '等待 Gemini Desktop 审批…');
  assert.doesNotMatch(GEMINI_APPROVAL_TEXT, /US\.app/);
  // Terminal / idle runs never show an approval card, whatever the stale phase says.
  assert.equal(resolveApprovalStatus({ backend: 'gemini-desktop', running: false, liveStatus: WAIT, session: stale }).waiting, false);
  // Other backends keep their own text.
  assert.deepEqual(resolveApprovalStatus({ backend: 'codex', running: true, liveStatus: WAIT, rawLine: 'x' }), { waiting: true, text: 'x' });
});

test('rpc-store: a late, older status_line cannot roll a resumed row back to waiting_approval', () => {
  const store = createRpcStore({ actionNonce: 'n_appr' });
  store.state.sessions = [{ sessionId: 's1', backend: 'gemini-desktop', status: 'running', latestRunId: 'r1', latestRunStatus: 'running', latestStatusPhase: 'running' }];
  const push = (seq, payload) => store.handlePush({
    kind: 'event', runId: 'r1', sessionId: 's1',
    event: { runId: 'r1', itemId: 'status_line', type: 'status_line', seq: 5, updatedSeq: seq, status: payload.phase, payload }
  });
  push(10, WAIT);
  assert.equal(store.state.sessions[0].latestStatusPhase, 'waiting_approval');
  push(12, RUN);
  assert.equal(store.state.sessions[0].latestStatusPhase, 'running');
  push(10, WAIT); // replayed/out-of-order older frame
  assert.equal(store.state.sessions[0].latestStatusPhase, 'running');
  assert.equal(store.state.sessions[0].latestStatusLine, RUN.text);
  push(14, WAIT); // a genuinely new approval is still shown
  assert.equal(store.state.sessions[0].latestStatusPhase, 'waiting_approval');
});

test('recheck cadence is short only while an approval is pending', () => {
  assert.equal(axRecheckIntervalMs(true), APPROVAL_AX_RECHECK_MS);
  assert.equal(axRecheckIntervalMs(false), AX_RECHECK_MS);
  assert.ok(APPROVAL_AX_RECHECK_MS >= 2_000 && APPROVAL_AX_RECHECK_MS < AX_RECHECK_MS);
  assert.equal(approvalClearedByInspect({ ok: true, parsed: { running: true } }), true);
  for (const insp of [null, { ok: false }, { ok: true }, { ok: true, parsed: { action: 'run_shell' } }, { ok: true, parsed: { popupCount: 1 } }]) {
    assert.equal(approvalClearedByInspect(insp), false, JSON.stringify(insp));
  }
});

test('task brief prefers fs_* tools for plain file work and keeps native approvals human', () => {
  const base = { taskId: 't', runId: 'r', turn: 1, cwd: '/w', nonce: 'n', promptNonce: 'p', runToken: 'tok', prompt: 'x', outboxDir: '/o', resultPath: '/o/R', donePath: '/o/D', progressPath: '/o/P', eventsPath: '/o/E' };
  for (const permission of ['read-only', 'workspace-write', 'workspace-exec', 'full-access']) {
    const brief = buildTaskBrief({ ...base, permission });
    assert.match(brief, /Prefer file tools.*`fs_read`, `fs_list`, `fs_search`/);
    assert.match(brief, /Native approval prompts and tool permissions apply unchanged\. Never click, accept, or auto-approve/);
  }
  assert.match(buildTaskBrief({ ...base, permission: 'workspace-exec' }), /Use `run_shell` only when the task genuinely needs a command/);
  const prefer = permission => buildTaskBrief({ ...base, permission }).split('\n').find(l => l.includes('Prefer file tools'));
  assert.match(prefer('read-only'), /Do not edit project files; `fs_write` is only for delivery files in the outbox/);
  assert.doesNotMatch(prefer('read-only'), /fs_edit|small edits/);
  assert.match(prefer('workspace-write'), /small edits inside `cwd` with `fs_write` or `fs_edit`/);
  assert.doesNotMatch(prefer('workspace-write'), /shell/);
  assert.match(prefer('workspace-exec'), /do not use shell .* or background jobs/);
});

async function approvalFixture(t, sidebar, inspect, desktopNotificationsManaged = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const root = mkdtempSync(join(tmpdir(), 'agy-gemini-approval-'));
  const controller = new AbortController();
  const statuses = [];
  const notices = [];
  const calls = { sidebar: 0, inspect: [] };
  let locked = false, replied = false;
  const watcher = new EventEmitter();
  watcher.close = () => {};
  const watchStarted = Promise.withResolvers();
  let progress;
  const backend = createGeminiDesktopBackend({
    budgetClock: { nowMono: () => Date.now() },
    paths: getDataPaths(root),
    thinkingReader: null,
    isScreenLocked: async () => locked,
    notify: (...args) => notices.push(args),
    driver: {
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv-own', started: true }; },
      async replyToConversation() { replied = true; return { ok: true, submitted: true }; },
      async stopConversation() { return { ok: true, stopped: true }; },
      // Before the reply goes out the conversation is idle.
      async getSidebar() { if (!replied) return [{ convId: 'conv-own', status: 'Ready' }]; calls.sidebar += 1; return sidebar(); },
      async inspectConversation(args) { calls.inspect.push(args); return inspect(args); }
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'mac-events.jsonl') },
      async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(dir, notify) {
      progress = () => {
        appendFileSync(join(dir, 'events.jsonl'), '{"step":"检查文件内容","status":"running"}\n');
        notify('change', 'events.jsonl');
      };
      watchStarted.resolve();
      return watcher;
    }
  });
  const result = backend.execute({
    desktopNotificationsManaged,
    sessionId: 'session-appr01', runId: 'run-appr', turn: 2, isResume: true, backendSessionId: 'conv-own',
    prompt: 'design', permission: 'workspace-exec', model: 'neon', effectiveCwd: root,
    signal: controller.signal, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent() {}, onStatusLine: (text, phase) => statuses.push([text, phase])
  });
  t.after(async () => {
    controller.abort();
    t.mock.timers.tick(5_000);
    await result.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  await watchStarted.promise;
  await flush();
  const advance = async ms => {
    for (let left = ms; left > 0; left -= 500) {
      t.mock.timers.tick(Math.min(500, left));
      for (let i = 0; i < 6; i++) await flush();
    }
  };
  return { root, result, statuses, notices, calls, advance, progress, setLocked: v => { locked = v; } };
}

const lastPhase = statuses => statuses.at(-1)?.[1];

test('Gemini backend reports approval to the owner without a duplicate desktop notification', async t => {
  const fx = await approvalFixture(t, () => [{ convId: 'conv-own', status: 'Needs attention' }],
    () => ({ ok: true, parsed: { action: 'run_shell', popupCount: 1 } }), true);
  await fx.advance(21_000);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');
  assert.deepEqual(fx.notices, []);
});

test('Gemini backend: pending approval is rechecked quickly, cleared only with evidence, then slows down again', async t => {
  let row = { convId: 'conv-own', title: 'UI 设计', status: 'Needs attention' };
  let dialog = { action: 'run_shell', path: '/w' };
  const fx = await approvalFixture(t, () => [{ convId: 'someone-else', status: 'In progress' }, row],
    () => ({ ok: true, parsed: dialog ? { ...dialog, popupCount: 1 } : { running: true, popupCount: 0 } }));

  await fx.advance(21_000); // idle >= 20s -> first AX check finds the dialog on our own conversation
  assert.deepEqual(fx.statuses.at(-1), ['等待 Gemini Desktop 审批：run_shell (/w)', 'waiting_approval']);
  assert.equal(fx.notices.length, 1);
  assert.equal(fx.notices[0][0], 'Tensa · Gemini Desktop');
  assert.equal(fx.calls.inspect.at(-1).convId, 'conv-own');

  // Still pending: cheap sidebar checks every few seconds, at most one re-inspect, still waiting.
  const inspectsBefore = fx.calls.inspect.length;
  const sidebarBefore = fx.calls.sidebar;
  await fx.advance(9_000);
  assert.ok(fx.calls.sidebar - sidebarBefore >= 2 && fx.calls.sidebar - sidebarBefore <= 3, `sidebar ${fx.calls.sidebar - sidebarBefore}`);
  assert.ok(fx.calls.inspect.length - inspectsBefore <= 1);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');

  // Sidebar says "In progress" but the dialog is still on screen -> no evidence, keep waiting.
  row = { ...row, status: 'In progress' };
  await fx.advance(5_500);
  assert.equal(fx.calls.inspect.at(-1).wantTailTree, false);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');

  // User clicked "Always allow": confirmed within one short recheck (~5s with the 2.5s loop; old cadence needed 18s+).
  dialog = null;
  await fx.advance(5_500);
  assert.deepEqual(fx.statuses.at(-1), ['Gemini Desktop 审批弹窗已关闭，继续执行…', 'running']);

  // Back to the regular cadence: no AX traffic for the next 15s.
  const sidebarAfter = fx.calls.sidebar;
  await fx.advance(15_000);
  assert.equal(fx.calls.sidebar, sidebarAfter);

  // A second approval is detected again and notified again.
  row = { ...row, status: 'Needs attention' };
  dialog = { action: 'run_shell', path: '/w2' };
  await fx.advance(25_000);
  assert.deepEqual(fx.statuses.at(-1), ['等待 Gemini Desktop 审批：run_shell (/w2)', 'waiting_approval']);
  assert.equal(fx.notices.length, 2);
  assert.ok(fx.statuses.every(([text]) => !/US\.app/.test(text)));
});

test('Gemini backend: screen lock pauses checks and unlocking keeps a pending approval visible', async t => {
  const row = { convId: 'conv-own', status: 'Needs attention' };
  const fx = await approvalFixture(t, () => [row], () => ({ ok: true, parsed: { action: 'run_shell', popupCount: 1 } }));
  await fx.advance(21_000);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');
  fx.setLocked(true);
  await fx.advance(3_000);
  assert.equal(lastPhase(fx.statuses), 'paused');
  const sidebarLocked = fx.calls.sidebar;
  await fx.advance(12_000);
  assert.equal(fx.calls.sidebar, sidebarLocked, 'no AX while locked');
  fx.setLocked(false);
  await fx.advance(3_000);
  assert.ok(fx.statuses.some(([text, phase]) => text === '屏幕已解锁，仍在等待 Gemini Desktop 审批…' && phase === 'waiting_approval'));
  assert.ok(!fx.statuses.some(([, phase], i) => i > 0 && phase === 'running' && fx.statuses[i - 1][1] === 'paused'),
    'unlock must not imply approval');
});

test('parser: history approval text is not an approval; live English/Chinese cards are, without residue', () => {
  const OLD = '- [3] AXStaticText (Allow Gemini to run run_shell on your machine?)\n- [4] AXButton (Allow once) disabled\n- [5] AXButton (Always allow) disabled';
  // Historical card only (text, disabled or no buttons) -> nothing pending.
  for (const md of [OLD, '- [3] AXStaticText (是否允许 Gemini 在此设备上运行 run_shell？)', '- [3] AXStaticText (Let Gemini use fs edit?)\n- [9] AXButton (Stop response)']) {
    const st = parseConversationState(md);
    assert.equal(st.popupCount, 0, md);
    assert.equal(st.action, null);
    assert.equal(st.allowButton, null);
  }
  assert.equal(parseConversationState(OLD + '\n- [9] AXButton (Stop response)').running, true);
  // Live field card: "Let Gemini use fs edit?" + Allow once / Always allow, below an old card.
  const live = parseConversationState(`${OLD}\n- [20] AXStaticText (Let Gemini use fs edit?)\n- [21] AXButton (Allow once)\n- [22] AXButton (Always allow)`);
  assert.equal(live.popupCount, 1);
  assert.equal(live.action, 'fs edit');
  assert.equal(live.allowButton, 21);
  // Always allow alone is still a live control; real run-on-machine and Chinese prompts still work.
  assert.equal(parseConversationState('- [7] AXStaticText (Let Gemini use fs write?)\n- [8] AXButton (Always allow)').action, 'fs write');
  assert.equal(parseConversationState('- [7] AXStaticText (Allow Gemini to run run_shell on your machine?)\n- [8] AXButton (Allow)').action, 'run_shell');
  assert.equal(parseConversationState('- [7] AXStaticText (是否允许 Gemini 在此设备上运行 run_shell？)\n- [8] AXButton (允许一次)').action, 'run_shell');
  // A plain question after an old approval card is a question, not an approval.
  const q = parseConversationState(`${OLD}\n- [30] AXStaticText (请告知你的选择：A 还是 B？)`);
  assert.equal(q.popupCount, 0);
  assert.equal(q.asksQuestion, true);
});

test('Gemini backend: Needs attention without a live approval control is not an approval', async t => {
  let parsed = { running: true, popupCount: 0, action: null };
  const fx = await approvalFixture(t, () => [{ convId: 'conv-own', status: 'Needs attention' }], () => ({ ok: true, parsed }));
  await fx.advance(21_000);
  assert.ok(fx.calls.inspect.length >= 1);
  assert.ok(!fx.statuses.some(([, phase]) => phase === 'waiting_approval'));
  assert.equal(fx.notices.length, 0);
  // A real card appears, then the user allows it while the sidebar stays "Needs attention":
  // the target conversation is running with no live control -> recovered without waiting 18s.
  parsed = { action: 'fs edit', popupCount: 1 };
  await fx.advance(20_000);
  assert.deepEqual(fx.statuses.at(-1), ['等待 Gemini Desktop 审批：fs edit', 'waiting_approval']);
  parsed = { running: true, popupCount: 0, action: null };
  await fx.advance(11_000);
  assert.deepEqual(fx.statuses.at(-1), ['Gemini Desktop 审批弹窗已关闭，继续监听…', 'running']);
});

test('Gemini backend: a plain question under Needs attention is input_required, not an approval', async t => {
  const fx = await approvalFixture(t, () => [{ convId: 'conv-own', status: 'Needs attention' }],
    () => ({ ok: true, parsed: { running: false, popupCount: 0, action: null, asksQuestion: true, tailSnippet: '请告知你的选择' } }));
  await fx.advance(21_000);
  assert.ok(!fx.statuses.some(([, phase]) => phase === 'waiting_approval'));
  assert.equal(fx.notices.length, 0);
  const res = await fx.result;
  assert.equal(res.status, 'input_required');
  assert.equal(res.finalText, '请告知你的选择');
});

test('Ready and unlabeled rows promptly recheck the live card without a second alert', async t => {
  const row = { convId: 'conv-own', status: 'Needs attention' };
  let parsed = { popupCount: 1, action: 'fs edit' };
  const fx = await approvalFixture(t, () => [row], () => ({ ok: true, parsed }));
  await fx.advance(21_000);
  row.status = 'Ready';
  await fx.advance(5_500);
  assert.equal(fx.calls.inspect.at(-1).wantTailTree, false);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');
  assert.equal(fx.notices.length, 1);
  assert.equal(fx.statuses.filter(([,p])=>p==='waiting_approval').length, 1);
  row.status = '';
  parsed = { popupCount: 0, action: null };
  await fx.advance(5_500);
  assert.equal(lastPhase(fx.statuses), 'running');
  assert.equal(fx.notices.length, 1);
  const count = fx.calls.sidebar;
  await fx.advance(15_000);
  assert.equal(fx.calls.sidebar, count);
});

test('a changed tool replaces the old wait, identical cards do not spam the status feed', async t => {
  const row = { convId: 'conv-own', status: 'Needs attention' };
  let action = 'fs edit';
  const fx = await approvalFixture(t, () => [row], () => ({ ok: true, parsed: { popupCount: 1, action } }));
  await fx.advance(32_000);
  assert.equal(fx.statuses.filter(([,p])=>p==='waiting_approval').length, 1);
  row.status = 'In progress';
  action = 'run_shell';
  await fx.advance(6_000);
  assert.equal(fx.notices.length, 2);
  assert.match(fx.statuses.at(-1)[0], /run_shell/);
});

test('a progress report does not count as an answer to a waiting approval, a tool does', async t => {
  const row = { convId: 'conv-own', status: 'Needs attention' };
  const fx = await approvalFixture(t, () => [row], () => ({ ok: true, parsed: { popupCount: 1, action: 'fs edit' } }));
  await fx.advance(21_000);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');
  const log = fields => {
    const event = { run_id: 'run-appr', status: 'ok', ...fields };
    const mac = createHmac('sha256', 'sec').update(canonicalPayloadForHmac(event)).digest('hex');
    appendFileSync(join(fx.root, 'mac-events.jsonl'), JSON.stringify({ ...event, mac }) + '\n');
  };
  for (const phase of ['start', 'end']) log({ call_id: 'p' + phase, tool: 'subagent_progress', phase });
  await fx.advance(1_500);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');
  log({ call_id: 'read', tool: 'fs_read', phase: 'end' });
  await fx.advance(1_500);
  assert.equal(lastPhase(fx.statuses), 'running');
});

test('empty or invalid inspections cannot dismiss a real approval', async t => {
  const row = { convId: 'conv-own', status: 'Needs attention' };
  let parsed = { popupCount: 1, action: 'fs edit' };
  const fx = await approvalFixture(t, () => [row], () => ({ ok: true, parsed }));
  await fx.advance(21_000);
  row.status = 'In progress';
  parsed = {};
  await fx.advance(6_000);
  assert.equal(lastPhase(fx.statuses), 'waiting_approval');
  parsed = { popupCount: 0, action: null, running: true };
  await fx.advance(6_000);
  assert.equal(lastPhase(fx.statuses), 'running');
});

test('late approval inspection cannot overwrite newer outbox progress', async t => {
  const pending = Promise.withResolvers();
  const old = { ok: true, parsed: { popupCount: 1, action: 'fs edit' } };
  let count = 0;
  const fx = await approvalFixture(t, () => [{ convId: 'conv-own', status: 'Needs attention' }],
    () => ++count === 1 ? old : pending.promise);
  await fx.advance(32_000);
  assert.equal(count, 2);
  fx.progress();
  await fx.advance(500);
  assert.equal(lastPhase(fx.statuses), 'running');
  pending.resolve(old);
  await fx.advance(1_000);
  assert.deepEqual(fx.statuses.at(-1), ['检查文件内容', 'running']);
  assert.equal(fx.notices.length, 1);
});

test('a question about a failed backup waits for the user', async () => {
  const { parseBackupQuestion } = await import('../src/backends/gemini-desktop/ax-parsers.mjs');
  const card = (off = '') => ['- [133] AXGroup (Backup can’t be completed)', '- [134] AXHeading (Backup can’t be completed)',
    '- [135] AXStaticText (“home” is over the 100,000-file backup limit To back up files, connect a smaller folder.)',
    `- [137] AXButton (停止) [id=tab_stop_停止${off}]`, `- [138] AXButton (继续) [id=tab_stop_继续${off}]`].join('\n');
  assert.equal(parseBackupQuestion(card()), 'home');
  const state = parseConversationState(card());
  assert.equal(state.popupCount, 1);
  assert.match(state.action, /备份不了“home”.*继续.*停止/);
  for (const other of [card(' disabled'), card().split('\n').slice(0, 4).join('\n'), '- [1] AXStaticText (Backup finished)\n- [2] AXButton (停止回答)',
    '- [137] AXButton (停止) [id=tab_stop_停止]\n- [138] AXButton (继续) [id=tab_stop_继续]']) {
    assert.equal(parseBackupQuestion(other), null);
    assert.equal(parseConversationState(other).popupCount, 0);
  }
});
