import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runMigrations } from '../src/db/schema.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { FAILURE_EVIDENCE, explainFailure, failureEvidence } from '../src/shared/failure-guide.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { countAttachmentMarkers, pickTaggedSelectedConversation, resolveNewConversation } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { desktopStop } from '../src/backends/gemini-desktop/cancellation-reconciler.mjs';
import { cancellationProof } from '../src/backends/gemini-desktop/cancellation-proof.mjs';
import { createNativeDriver, NATIVE_SWIFT_SOURCE } from '../src/backends/gemini-desktop/native-driver.mjs';

// Use production AX decisions on macOS. Other platforms exercise the same Node
// transactions against the portable window model without requiring an Apple SDK.
let fixtureBinary;
if (process.platform === 'darwin') {
  const dir = mkdtempSync(join(tmpdir(), '2c-ax-'));
  test.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  test.before(() => {
    fixtureBinary = join(dir, 'ax');
    const source = join(dir, 'main.swift');
    writeFileSync(source, readFileSync(NATIVE_SWIFT_SOURCE));
    execFileSync('/usr/bin/swiftc', ['-Onone', '-D', 'TENSA_AX_FIXTURE', '-module-cache-path', join(dir, 'cache'),
      source, fileURLToPath(new URL('./fixtures/gemini-2c-ax.swift', import.meta.url)), '-o', fixtureBinary], { timeout: 300_000 });
  });
}

const file = 'private-photo.png';
const userFile = 'unknown-secret.png';
const main = { pid: process.pid, windowId: 7, width: 920, height: 680, hasComposer: true };
const tooltip = { ...main, windowId: 1, subrole: 'AXToolTip', width: 1200, focused: true };
const dialog = { ...main, windowId: 2, subrole: 'AXDialog', hasComposer: false, approvalPending: true };
const other = { id: 'other', title: 'Unrelated' };
const target = { id: 'target', title: 'T' };
const draftCode = 'draft-present';
const blank = text => /^[\s\u200b]*$/u.test(text);

// The helper has no run outcomes or queue of canned responses. Each command observes
// the same window. Only a submitted message gives the simulated recipient a TASK.md.
class Desktop {
  windows = [main];
  rows = [other];
  selected = other.id;
  collapsed = false;
  draft = '';
  files = [];
  folder = '';
  actions = [];
  sends = [];
  running = new Map();
  get approval() { return Boolean(this.modal); }
  get extraDialogs() {
    return this.windows
      .filter(w => /^AX(?:System)?Dialog$/i.test(w.subrole || ''))
      .map(w => ({ subrole: w.subrole, ident: w.ident || '', approvalPending: Boolean(w.approvalPending) }));
  }
  ax(payload = {}, extra = {}) {
    if (!fixtureBinary) return null;
    const { selected, draft, rows, collapsed, approval, extraDialogs, files, folder, disabled, hover, uploading } = this;
    const input = JSON.stringify({ payload, selected, draft, rows, collapsed, approval, extraDialogs, files, folder, disabled, hover, uploading, ...extra });
    return JSON.parse(execFileSync(fixtureBinary, { input, encoding: 'utf8', timeout: 3000 }));
  }
  get count() {
    if (!this.hover) return this.files.length;
    const nodes = this.files.map(name => `AXButton (Preview attachment) [help="${name}"]`);
    nodes.push(this.files.length ? `AXButton (Remove attachment) [help="${this.files[0]}"]` : 'AXButton (Add files)');
    const count = countAttachmentMarkers(nodes.join('\n'));
    const ax = this.ax();
    if (ax) assert.equal(ax.attachments, count);
    return count;
  }
  get evidence() {
    return { attachmentCount: this.count, attachmentKeys: [...this.files], readComplete: true,
      stillUploading: Boolean(this.uploading), draft: this.draft };
  }
  snapshot() {
    const ax = this.ax();
    if (ax) return { ...ax, approvalPending: Boolean(ax.approvalPending || ax.dialogApproval) };
    const md = this.collapsed ? '' : this.rows.map(({ title, id }, i) =>
      `- [${i}] AXButton (${title}) [id=sidebar.conversation.${id}${this.selected === id ? ' selected' : ''}]`).join('\n');
    const dialogBlocked = this.extraDialogs.some(d => d.ident !== 'open-panel' && d.approvalPending);
    return { ok: true, md, complete: true, selectedConvId: this.selected, approvalPending: this.approval || dialogBlocked,
      draftLength: blank(this.draft) ? 0 : this.draft.length, attachments: this.count, folders: Number(!!this.folder),
      newChat: !this.selected, stillUploading: Boolean(this.uploading) };
  }
  focus(id, p = {}) {
    const hits = [];
    const otherTitles = [];
    let page;
    let ambiguous = false;
    const focusPayload = { convId: id, ...(p.shortTag && { shortTag: p.shortTag }), ...(p.taskRoot && { taskRoot: p.taskRoot }) };
    const untagged = !focusPayload.shortTag && !focusPayload.taskRoot;
    for (let i = 0; i < this.rows.length; i += 10) {
      if (i) this.actions.push('scroll');
      const rows = this.rows.slice(i, i + 10);
      const ax = this.ax(focusPayload, { rows });
      for (const row of rows) {
        if (ax ? ax.matches.includes('sidebar.conversation.' + row.id) : row.id === id) {
          hits.push(row);
          page = rows;
        } else otherTitles.push(row.title);
      }
      ambiguous ||= Boolean(ax?.ambiguous);
    }
    if (!hits.length) return 'conversation-not-visible';
    const check = this.ax(focusPayload, { rows: page, otherTitles });
    if (ambiguous || hits.length > 1 || (check ? check.ambiguous : (untagged && otherTitles.includes(hits[0].title)))) return 'conversation-ambiguous';
    if (this.selected !== id) {
      this.actions.push('click:' + hits[0].id);
      if (!this.ignoreClick) this.selected = hits[0].id;
    }
    this.actions.push('verify:' + this.selected);
    if (!(this.ax(focusPayload)?.confirmed ?? (this.selected === id))) return 'selection-unconfirmed';
  }
  menu(kind, baseline) {
    this.actions.push('open:' + kind);
    if (this.dismiss === kind) {
      this.dismiss = null;
      this.actions.push('dismiss:' + kind);
      if (this.injectFile) this.files.push(userFile);
      this.actions.push('check:' + this.count);
      const ax = this.ax({}, { menu: kind, baseline });
      if (ax && (!ax.reopen || ax.composerGuardCode)) return false;
      if (!ax && (this.count !== baseline || this.folder || this.draft)) return false;
      this.actions.push('open:' + kind);
    }
    this.actions.push('pick:' + kind);
    if (this.ax({}, { menu: kind, picked: true })?.reopen) this.actions.push('open:' + kind);
    return true;
  }
  command(cmd, p, task) {
    const refuse = (code, extra) => ({ ok: false, phase: 'before-send', uiMutated: false,
      ...this.evidence, code, ...extra });
    if (cmd === 'discover') return { ok: true, candidates: this.windows, discoveryComplete: true, windowCount: this.windows.length };
    if (!this.windows.some(w => w.windowId === p.windowId && !w.subrole && !w.minimized)) {
      this.actions.push('wrong-window');
      return refuse('window-thumbnail');
    }
    if (cmd === 'snapshot' && !p.forWrite) return this.snapshot();
    if (cmd === 'inspect') return { ...this.snapshot(), hasStop: this.running.has(p.convId) };
    if (cmd === 'stop') {
      const text = this.running.get(p.convId);
      if (!text || this.stopBlocked) return refuse('stop-unconfirmed');
      this.running.delete(p.convId);
      this.actions.push('stop:' + p.convId);
      this.draft = text + (this.edit || '');
      if (this.ax(p)?.restore ?? (p.sentTexts.includes(this.draft) && this.draft.startsWith('[GD:'))) {
        this.draft = '';
        this.actions.push('clear-restored');
      }
      return { ok: true, stopped: true, clickedStop: true };
    }
    if (cmd === 'detach-folder') {
      if (this.offline || this.disabled || !p.folders.includes(this.folder)) return refuse('folder-detach-failed');
      this.actions.push('detach');
      this.folder = '';
      return { ok: true, detached: true };
    }
    let ax = this.ax(p);
    if ((ax?.toggle ?? this.collapsed) && !this.approval) {
      this.collapsed = false;
      this.actions.push('expand');
    }
    if (cmd === 'snapshot') return this.snapshot();
    if (ax?.refusal && (cmd === 'prepare' || (cmd === 'send' && !p.skipPrep))) {
      return refuse(ax.refusal, { baselineAttachments: ax.attachments });
    }
    if (this.approval) return refuse('approval-pending');
    if (!blank(this.draft)) return refuse(draftCode);
    if (this.count !== (p.expectAttachments ?? p.baselineAttachments ?? 0)) {
      return refuse('attachment-present', { baselineAttachments: this.count });
    }
    if (this.draft && (ax?.clear ?? blank(this.draft))) {
      this.actions.push('clear');
      this.draft = '';
    }
    if (cmd === 'prepare' || (cmd === 'send' && !p.skipPrep)) {
      if (p.mode === 'reply') {
        const code = this.focus(p.convId, p);
        if (code) return refuse(code);
      } else if (this.selected) {
        this.selected = '';
        this.actions.push('new');
      }
      if (this.modalOnSwitch) this.modal = true;
      ax = this.ax(p);
      if (ax?.refusal === 'approval-pending' || (!ax && this.approval)) return refuse('approval-pending');
    }
    const sidebarBefore = this.rows.map(r => r.id);
    if (cmd === 'prepare') {
      if (this.folder) {
        const folderRefusal = ax ? ax.folderRefusal : (this.disabled ? 'folder-remove-disabled' : 'folder-present');
        if (folderRefusal === 'folder-remove-disabled') return refuse('folder-remove-disabled');
        if (!(ax?.ownFolder ?? p.leftoverFolders?.includes(this.folder))) return refuse('folder-present');
        this.actions.push('detach');
        this.folder = '';
        this.actions.push('verify-empty');
      }
      const path = p.connectFolders?.[0];
      if (path) {
        if (!this.menu('folder', 0)) return refuse('attachment-present');
        this.folder = path;
        if (this.loseFolderReceipt) {
          this.offline = true;
          return refuse('folder-connect-unconfirmed', { selectedFolder: path, folderSelectionAttempted: true,
            uiMutated: true, folderForegroundMs: 317 });
        }
      }
      return { ok: true, phase: 'prepared', sidebarBefore, baselineAttachments: this.count,
        baselineAttachmentKeys: [...this.files], folderConnected: !!this.folder, connectedFolder: this.folder,
        folderState: this.folder ? 'connected' : 'absent', folderSelectionAttempted: !!path, folderForegroundMs: path ? 317 : 0 };
    }
    if (cmd === 'paste-image') {
      if (!this.menu('paste', p.baselineAttachments)) return refuse('attachment-present', { pasteState: 'not-pasted', baselineAttachments: p.baselineAttachments });
      if (!this.losePaste) this.files.push(file);
      if (this.extra) this.files.push(userFile);
      const delta = this.count - p.baselineAttachments;
      const paste = { baselineAttachments: p.baselineAttachments, pasteAttempted: true, uiMutated: true };
      if (delta !== 1) return refuse(delta ? 'paste-count-unexpected' : 'paste-unconfirmed',
        { ...paste, phase: 'after-paste', pasteState: 'unknown', reason: delta ? 'partial' : 'no-effect' });
      return { ok: true, ...this.evidence, ...paste, phase: 'pasted', pasteState: 'confirmed' };
    }
    assert.equal(cmd, 'send');
    if (this.folder !== (p.expectFolder || '')) return refuse('folder-mismatch');
    if (p.mode === 'reply' && this.selected !== p.convId) return refuse('selection-unconfirmed');
    this.actions.push('write');
    this.draft += p.text;
    const id = this.selected || 'new' + (this.sends.length + 1);
    this.sends.push({ id, text: this.draft, requested: p.text, files: this.files, run: task.runId });
    this.draft = '';
    this.files = [];
    this.folder = '';
    if (this.loseSend) return refuse('send-unknown', { phase: 'after-send', submissionUnconfirmed: true, sendState: 'unknown' });
    if (!this.selected) this.rows.unshift({ id, title: 'Task ' + p.text.match(/\[GD:[^\]]+\]/)?.[0] });
    this.selected = id;
    this.running.set(id, p.text);
    return { ok: true, submitted: true, started: true, sidebarBefore };
  }
}

function fixture(t, state = {}) {
  const base = realpathSync(tmpdir()).startsWith('/private/tmp') ? '/private/var/tmp' : tmpdir();
  const root = realpathSync(mkdtempSync(join(base, 'tensa-2c-')));
  const db = new DatabaseSync(join(root, 'events.sqlite'));
  runMigrations(db);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, file), Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  const insert = db.prepare(`INSERT INTO events(run_id,item_id,seq,updated_seq,type,status,payload_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,item_id) DO UPDATE SET updated_seq=excluded.updated_seq,
    type=excluded.type,status=excluded.status,payload_json=excluded.payload_json`);
  const ui = Object.assign(new Desktop(), state);
  const active = new AsyncLocalStorage();
  const runtime = new DesktopRuntime({ autoLaunch: false,
    pasteboard: { withImageOnPasteboard: async (_, fn) => fn({ sha256: 'x', changeCount: 1 }) } });
  const locks = [];
  const lock = runtime.withGuiLock.bind(runtime);
  const release = runtime._releaseGuiLock.bind(runtime);
  runtime._releaseGuiLock = () => {
    locks.push(['release', active.getStore().runId, process.hrtime.bigint()]);
    release();
  };
  runtime.withGuiLock = (fn, ...args) => {
    const task = active.getStore();
    const result = lock(async () => {
      locks.push(['admit', task.runId, process.hrtime.bigint()]);
      return fn();
    }, ...args);
    if (runtime._guiWaiters.length) task.waiting.resolve();
    return result;
  };
  runtime.ensureIpPreflight = async () => {
    const task = active.getStore();
    if (task.barrier) {
      task.entered.resolve();
      await task.barrier.promise;
    }
  };
  const driver = createNativeDriver(runtime, {
    launchApp: async () => { ui.actions.push('launch'); throw new Error('unexpected launch'); },
    identityTimeoutMs: 80, sleep: async () => {},
    spawnObserver: async function* () {},
    async runHelper(cmd, p) {
      const task = active.getStore();
      task.commands.push(cmd);
      return ui.command(cmd, p, task);
    }
  });
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), driver, thinkingReader: null, isScreenLocked: async () => false, notify() {},
    submissionVerify: { liveVerifyMs: 25, totalVerifyMs: 80, axProbeTimeoutMs: 30 },
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec' }), renewRun: async () => {},
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox(dir) {
      const task = active.getStore();
      const message = ui.sends.find(m => m.run === task.runId);
      task.watching.resolve();
      if (message && !task.hold && !ui.loseSend) {
        task.brief = join(dir, '..', 'TASK.md');
        const brief = readFileSync(task.brief, 'utf8');
        const nonce = brief.match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
        const answer = brief.split(/USER_REQUEST_BEGIN:.*>>>\n/)[1].split('\n')[0];
        writeFileSync(join(dir, 'RESULT.md'), answer);
        writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ task_id: task.sessionId, turn: task.turn,
          handoff_nonce: nonce, status: 'completed' }));
        ui.running.delete(message.id);
      }
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });
  let seq = 0, number = 0;
  function start(opts = {}) {
    const n = ++number;
    const controller = new AbortController();
    const task = { runId: 'run_2c_' + n, sessionId: opts.sessionId || 'gd_2c_' + n, turn: opts.conv ? 2 : 1,
      token: 'TOKEN_' + (opts.password || n), commands: [], entered: Promise.withResolvers(), waiting: Promise.withResolvers(),
      watching: Promise.withResolvers(), ...opts };
    task.cancel = () => active.run(task, () => { controller.abort(); return task.abort?.(); });
    task.done = active.run(task, async () => {
      let result;
      try {
        result = await backend.execute({
          runId: task.runId, sessionId: task.sessionId, turn: task.turn, isResume: !!opts.conv, backendSessionId: opts.conv,
          prompt: task.token, effectiveCwd: root, model: 'neon', permission: 'workspace-write', signal: controller.signal,
          images: opts.image ? [file] : [],
          settings: { platforms: { 'gemini-desktop': { autoLaunch: opts.autoLaunch ?? false, maxConcurrent: opts.limit || 2,
            tempImageView: false, folderAccess: opts.connect ? 'workspace' : 'off' } } },
          registerAbortHandler(fn) { task.abort = fn; },
          async onBackendSessionId(id) { task.bound = id; }, async onUsage() {},
          onStatusLine(_, phase) { if (phase === 'queued') task.waiting.resolve(); },
          onEvent(ev) { insert.run(task.runId, ev.itemId, ++seq, seq, ev.type, ev.status || '', JSON.stringify(ev.payload), seq, seq); }
        });
      } catch (err) {
        if (!err.code) throw err;
        result = { status: 'failed', errorCode: err.code, errorMessage: err.message };
      }
      const events = db.prepare('SELECT type,payload_json FROM events WHERE run_id=? ORDER BY seq').all(task.runId)
        .map(r => ({ type: r.type, payload: JSON.parse(r.payload_json) }));
      const run = { ...result, backend: 'gemini-desktop' };
      return { task, run, events, evidence: failureEvidence(events), advice: explainFailure(run, events),
        sends: ui.sends.filter(m => m.run === task.runId) };
    });
    return task;
  }
  return { ui, runtime, backend, start, locks, root };
}

async function succeeds(h, opts = {}) {
  const out = await (opts.done ? opts : h.start(opts)).done;
  const { task, run, sends } = out;
  assert.equal(run.status, 'completed', JSON.stringify(run));
  assert.equal(run.finalText.trim(), task.token);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, sends[0].requested);
  assert.equal(sends[0].id, task.conv || task.bound);
  assert.ok(sends[0].text.includes(task.brief), sends[0].text);
  assert.deepEqual(sends[0].files, task.image ? [file] : []);
  assert.equal(out.evidence, null);
  return out;
}

function failure(out, code, kind, fields = {}) {
  assert.equal(out.run.errorCode, code, JSON.stringify(out.run));
  assert.equal(out.run.status, code === 'cancel-unconfirmed' ? 'cancel_unconfirmed' : 'failed');
  const rows = out.events.filter(e => e.type === 'delivery_warning' && e.payload.code === FAILURE_EVIDENCE);
  assert.equal(rows.length, 1);
  const raw = rows[0].payload;
  const safe = ['code', 'sent', 'stage', 'phase', 'causeCode', 'reason', 'geminiVersion', 'pasteState',
    'attachmentCount', 'baselineAttachments', 'stillUploading', 'readComplete', 'folderForegroundMs',
    'pastedCount', 'uiMutated', 'textWritten', 'rollbackVerified'];
  assert.deepEqual(Object.keys(raw).filter(key => !safe.includes(key)), []);
  assert.doesNotMatch(JSON.stringify(raw), /\.png|USER_DRAFT|TOKEN_|GD:|先别发|你好|TASK\.md|attachmentKeys|draft"|\/tmp\//);
  const sent = fields.sent || 'not-sent';
  assert.equal(out.sends.length, sent === 'not-sent' ? 0 : 1);
  assert.deepEqual([out.advice.sent, out.advice.kind, out.advice.action, out.advice.retrySafe], [sent, kind, 'user', false]);
  for (const [key, value] of Object.entries({ sent, ...(sent === 'not-sent' && { phase: 'before-send' }), ...fields })) {
    assert.equal(raw[key], value, key);
    assert.equal(out.evidence[key], value, key);
  }
}

test('F01 blank variants clear once and remain usable', async t => {
  const h = fixture(t);
  for (const text of ['   ', '\n\n', '\t', ' \t\r\n ', '\u00a0\u00a0', '\u200b']) {
    h.ui.draft = text;
    h.ui.actions.length = 0;
    await succeeds(h);
    await succeeds(h);
    assert.equal(h.ui.actions.filter(a => a === 'clear').length, 1);
  }
});

test('F01/F03/F06 visible text, stale marker and short drafts forbid even a New chat retry', async t => {
  const h = fixture(t);
  for (const draft of ['  .  ', '\u200b你好', ' 1', '[GD:old-tag] private', '?', '1', '👍',
    'USER_DRAFT_KEEP_' + randomBytes(4).toString('hex')]) {
    h.ui.draft = draft;
    h.ui.actions.length = 0;
    const out = await h.start().done;
    failure(out, draftCode, 'yours', { stage: 'snapshot' });
    assert.deepEqual(out.task.commands.filter(c => c !== 'discover'), ['snapshot']);
    assert.deepEqual(h.ui.actions, []);
    assert.equal(h.ui.draft, draft);
    h.ui.draft = '';
    await succeeds(h);
  }
});

test('F02 collapsed on new, resume and deleted target', async t => {
  const h = fixture(t, { collapsed: true });
  const first = await succeeds(h);
  assert.equal(h.ui.actions[0], 'expand');
  const conv = first.task.bound;
  await succeeds(h);
  Object.assign(h.ui, { collapsed: true, actions: [] });
  const reply = { conv, sessionId: first.task.sessionId };
  await succeeds(h, reply);
  assert.deepEqual(h.ui.actions, ['expand', 'click:' + conv, 'verify:' + conv, 'write']);
  await succeeds(h, reply);
  Object.assign(h.ui, { collapsed: true, selected: other.id, rows: [other], actions: [] });
  failure(await h.start(reply).done, 'conversation-not-visible', 'conversation', { stage: 'send' });
  assert.deepEqual(h.ui.actions, ['expand']);
  assert.equal(h.ui.selected, other.id);
  await succeeds(h);
});

async function reached(task, point) {
  await Promise.race([task[point].promise, task.done.then(out => assert.fail('ended before ' + point + JSON.stringify(out.run)))]);
}

for (const edit of ['', ' 先别发']) test('F03 cancel after Send, restore ' + (edit ? 'with user edit' : 'exactly'), { timeout: 8000 }, async t => {
  const h = fixture(t, { edit });
  const first = h.start({ hold: true });
  await reached(first, 'watching');
  await first.cancel();
  assert.equal((await first.done).run.status, 'interrupted');
  assert.equal(h.ui.sends.length, 1);
  const original = h.ui.sends[0].text;
  assert.match(original, /^\[GD:/);
  assert.ok(h.ui.actions.includes('stop:' + first.bound));
  if (edit) {
    failure(await h.start().done, draftCode, 'yours');
    assert.equal(h.ui.draft, original + edit);
    assert.ok(!h.ui.actions.includes('clear-restored'));
    h.ui.draft = '';
  } else {
    assert.equal(h.ui.draft, '');
    assert.ok(h.ui.actions.includes('clear-restored'));
  }
  const next = await succeeds(h);
  assert.ok(!next.sends[0].text.includes(original));
});

for (const same of [false, true]) test('F04 real GUI waiter survives cancellation: ' + (same ? 'same conversation' : 'two new chats'), { timeout: 8000 }, async t => {
  const h = fixture(t, { rows: [other, target] });
  const opts = same ? { sessionId: 'gd_shared', conv: target.id } : {};
  const barrier = Promise.withResolvers();
  const a = h.start({ ...opts, password: 'A', barrier });
  await reached(a, 'entered');
  const b = h.start({ ...opts, password: 'B' });
  await reached(b, 'waiting');
  assert.equal(h.runtime._guiWaiters.length, 1);
  assert.deepEqual(b.commands, []);
  const abort = a.cancel();
  barrier.resolve();
  await abort;
  assert.equal((await a.done).run.status, 'interrupted');
  await succeeds(h, b);
  assert.deepEqual(h.ui.sends.map(m => m.run), [b.runId]);
  const released = h.locks.findLast(([event, id]) => event === 'release' && id === a.runId);
  const acquired = h.locks.find(([event, id]) => event === 'admit' && id === b.runId);
  assert.ok(released[2] < acquired[2]);
  await succeeds(h, opts);
  assert.equal(h.runtime.isGuiLocked(), false);
});

test('F04 unconfirmed Stop keeps the queued writer isolated until explicit release', { timeout: 8000 }, async t => {
  const h = fixture(t, { stopBlocked: true });
  const a = h.start({ limit: 1, hold: true });
  await reached(a, 'watching');
  const b = h.start({ limit: 1, conv: a.bound, sessionId: a.sessionId });
  await reached(b, 'waiting');
  await a.cancel();
  const out = await a.done;
  assert.equal(out.run.status, 'cancel_unconfirmed');
  failure(out, 'cancel-unconfirmed', 'stuck', { sent: 'sent' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.ui.running.get(a.bound), h.ui.sends[0].text);
  assert.deepEqual(b.commands, []);
  assert.equal(h.ui.sends.length, 1);
  h.ui.running.clear();
  assert.ok(h.backend.releaseIsolatedRun(a.runId));
  await succeeds(h, b);
});

for (const state of ['own', 'text-only successor', 'user', 'other window', 'disabled']) test('F05 ' + state + ' folder', async t => {
  const h = fixture(t);
  const opts = { connect: true };
  if (state === 'user') {
    h.ui.folder = h.root;
    h.ui.selected = '';
  } else {
    h.ui.loseFolderReceipt = true;
    const lost = await h.start(opts).done;
    assert.equal(lost.run.errorCode, 'folder-connect-unconfirmed', JSON.stringify(lost.run));
    assert.deepEqual(h.runtime.leftoverFolders.folders, [h.ui.folder]);
    h.ui.offline = h.ui.loseFolderReceipt = false;
    h.ui.disabled = state === 'disabled';
    if (state === 'other window') {
      h.ui.windows = [{ ...main, windowId: 8 }];
      h.runtime.clearCachedWindow();
    }
  }
  h.ui.actions = [];
  if (state === 'own' || state === 'text-only successor') {
    await succeeds(h, { connect: state === 'own' });
    assert.deepEqual(h.ui.actions.slice(0, 3), ['detach', 'verify-empty', state === 'own' ? 'open:folder' : 'write']);
    assert.equal(h.runtime.leftoverFolders, null);
  } else {
    const before = h.ui.folder;
    const expectedCode = h.ui.disabled ? 'folder-remove-disabled' : 'folder-present';
    const expectedKind = h.ui.disabled ? 'interface' : 'yours';
    failure(await h.start(opts).done, expectedCode, expectedKind, { stage: 'prepare' });
    assert.deepEqual(h.ui.actions, []);
    assert.equal(h.ui.folder, before);
    if (state === 'other window') {
      // Clean task on W2 must NOT erase W1's leftover folder record.
      h.ui.folder = '';
      await succeeds(h, { connect: false });
      assert.deepEqual(h.runtime.leftoverFolders?.folders, [before]);
      h.ui.windows = [main];
      h.runtime.clearCachedWindow();
      h.ui.folder = before;
      await succeeds(h, opts);
      assert.equal(h.runtime.leftoverFolders, null);
    } else {
      h.ui.folder = '';
      h.ui.disabled = false;
      await succeeds(h, opts);
    }
  }
});

for (const when of ['initial', 'switch']) test('F07 approval with readable empty composer: ' + when, async t => {
  const h = fixture(t, { modal: when === 'initial', modalOnSwitch: when === 'switch' });
  const out = await h.start().done;
  failure(out, 'approval-pending', 'yours', { stage: when === 'initial' ? 'snapshot' : 'send' });
  assert.deepEqual(h.ui.actions, when === 'initial' ? [] : ['new']);
  assert.equal(h.ui.draft, '');
  assert.ok(h.ui.approval);
  h.ui.modal = h.ui.modalOnSwitch = false;
  await succeeds(h);
});

for (const [draft, uploading, image] of [['  ', false, false], ['', false, false], ['', true, false], ['', false, true], ['', true, true]]) {
  test(`F01/F08 unknown chip blank=${!!draft} uploading=${uploading} incoming=${image}`, async t => {
    const h = fixture(t, { draft, files: [userFile], uploading });
    const out = await h.start({ image }).done;
    failure(out, 'attachment-present', 'yours', { attachmentCount: 1, baselineAttachments: 1,
      stillUploading: uploading, readComplete: true, stage: image ? 'prepare' : 'snapshot' });
    assert.deepEqual(h.ui.actions, []);
    assert.deepEqual(h.ui.files, [userFile]);
    assert.equal(h.ui.draft, draft);
    assert.ok(!out.task.commands.some(c => ['send', 'paste-image'].includes(c)));
    h.ui.files = [];
    h.ui.uploading = false;
    await succeeds(h, { image });
  });
}

for (const state of ['exact', 'missing', 'duplicate-id', 'same-title-sibling', 'ignored click']) test('F09 offscreen ' + state, async t => {
  const rows = Array.from({ length: 48 }, (_, i) => ({ id: 'c' + i, title: 'Task ' + i }));
  rows[0].title = 'T (旧)';
  if (state !== 'missing') rows.push(target);
  if (state === 'duplicate-id') rows.push(...Array.from({ length: 12 }, (_, i) => ({ id: 'later' + i, title: 'Later ' + i })),
    { id: target.id, title: 'T' });
  if (state === 'same-title-sibling') rows.push(...Array.from({ length: 12 }, (_, i) => ({ id: 'later' + i, title: 'Later ' + i })),
    { id: 'older_sibling', title: 'T' });
  const h = fixture(t, { rows, ignoreClick: state === 'ignored click' });
  const opts = { conv: target.id };
  if (state !== 'exact' && state !== 'same-title-sibling') {
    const code = { missing: 'conversation-not-visible', 'duplicate-id': 'conversation-ambiguous', 'ignored click': 'selection-unconfirmed' }[state];
    failure(await h.start(opts).done, code, 'conversation');
    assert.equal(h.ui.selected, other.id);
    assert.ok(!h.ui.actions.includes('write'));
    h.ui.ignoreClick = false;
    if (state === 'duplicate-id') rows.pop();
    if (state === 'missing') rows.push(target);
  }
  await succeeds(h, opts);
  assert.ok(h.ui.actions.filter(a => a === 'scroll').length >= 4);
  assert.deepEqual(h.ui.actions.slice(-3), ['click:target', 'verify:target', 'write']);
  assert.ok(h.ui.actions.every(a => !a.startsWith('click:') || a === 'click:target'));
});

test('F10 hovered toolbar, one image, two images', async t => {
  const h = fixture(t, { hover: true });
  await succeeds(h);
  await succeeds(h, { image: true });
  h.ui.extra = true;
  const out = await h.start({ image: true }).done;
  failure(out, 'composer-cleanup-required', 'image', { stage: 'paste-image', phase: 'after-paste', causeCode: 'paste-count-unexpected',
    reason: 'partial', baselineAttachments: 0, attachmentCount: 2, stillUploading: false, readComplete: true });
  assert.deepEqual(h.ui.files, [file, userFile]);
  h.ui.files = [];
  h.ui.extra = false;
  await succeeds(h, { image: true });
});

for (const state of ['main', 'only', 'minimized', 'dialog']) test('F11 tooltip first: ' + state, async t => {
  const windows = [tooltip];
  if (state !== 'only') windows.push({ ...main, minimized: state === 'minimized' });
  if (state === 'dialog') windows.push(dialog);
  const h = fixture(t, { windows });
  if (state !== 'main') {
    const out = await h.start({ autoLaunch: state === 'only' }).done;
    const code = { only: 'gemini-window-not-found', minimized: 'window-thumbnail', dialog: 'approval-pending' }[state];
    failure(out, code, state === 'dialog' ? 'yours' : 'interface', { stage: state === 'dialog' ? 'snapshot' : 'discover' });
    assert.deepEqual(h.ui.actions, []);
    h.ui.windows = [tooltip, main];
  }
  await succeeds(h);
  assert.ok(!h.ui.actions.includes('wrong-window'));
  assert.equal(h.runtime.cachedWindow.windowId, main.windowId);
});

test('F11 cold-start waitReady keeps polling past transient 0x0 window and tooltip until main window mounts', async () => {
  let calls = 0;
  let launched = 0;
  const runtime = {
    autoLaunch: true,
    cachedWindow: null,
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true, launcherAppPath: '/Applications/FakeGemini.app' })
  };
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    launchTimeoutMs: 500,
    launchPollIntervalMs: 5,
    launchApp: async () => { launched += 1; },
    runHelper: async cmd => {
      if (cmd === 'discover') {
        calls += 1;
        if (calls === 1) return { ok: false, code: 'gemini-not-running' };
        if (calls === 2) return { ok: true, candidates: [{ pid: 99, windowId: 10, width: 0, height: 0, minimized: false, hasComposer: true }], discoveryComplete: true, windowCount: 1 };
        if (calls === 3) return { ok: true, candidates: [], tooltipSeen: true, discoveryComplete: true, windowCount: 0 };
        return { ok: true, candidates: [{ pid: 99, windowId: 10, width: 920, height: 680, minimized: false, hasComposer: true }], discoveryComplete: true, windowCount: 1 };
      }
      if (cmd === 'snapshot') return { ok: true, complete: true, draftLength: 0, md: '- [1] AXTextArea (Ask Gemini)\n' };
      if (cmd === 'send') return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: [] };
      return { ok: true };
    }
  });
  const res = await driver.dispatchNewTask({ text: '[GD:aa-bb] hi', modelLabel: 'Neon', shortTag: 'aa-bb', autoLaunch: true });
  assert.equal(launched, 1);
  assert.equal(calls, 4);
  assert.equal(res.submitted, true);
});

for (const kind of ['folder', 'paste']) test('F12 menu closed before ' + kind, async t => {
  const h = fixture(t, { dismiss: kind });
  await succeeds(h, { image: kind === 'paste', connect: kind === 'folder' });
  assert.deepEqual(h.ui.actions.slice(1), ['open:' + kind, 'dismiss:' + kind, 'check:0', 'open:' + kind, 'pick:' + kind, 'write']);
});

test('F12 a changed baseline forbids reopening Paste', async t => {
  const h = fixture(t, { dismiss: 'paste', injectFile: true });
  const out = await h.start({ image: true }).done;
  failure(out, 'attachment-present', 'yours', { stage: 'paste-image', attachmentCount: 1, baselineAttachments: 0 });
  assert.deepEqual(h.ui.actions, ['new', 'open:paste', 'dismiss:paste', 'check:1']);
  assert.deepEqual(h.ui.files, [userFile]);
  h.ui.files = [];
  await succeeds(h, { image: true });
});

test('F12 picked folder but could not confirm', async t => {
  const h = fixture(t, { loseFolderReceipt: true });
  failure(await h.start({ connect: true }).done, 'folder-connect-unconfirmed', 'interface', { stage: 'prepare', folderForegroundMs: 317 });
  assert.deepEqual(h.ui.actions, ['new', 'open:folder', 'pick:folder']);
  h.ui.offline = h.ui.loseFolderReceipt = false;
  await succeeds(h, { connect: true });
});

test('F12 paste attempted but no chip appeared', async t => {
  const h = fixture(t, { losePaste: true });
  failure(await h.start({ image: true }).done, 'composer-cleanup-required', 'image', { stage: 'paste-image',
    phase: 'after-paste', causeCode: 'paste-unconfirmed', reason: 'no-effect', attachmentCount: 0, baselineAttachments: 0,
    readComplete: true, stillUploading: false, folderForegroundMs: 0 });
  assert.deepEqual(h.ui.actions, ['new', 'open:paste', 'pick:paste']);
  h.ui.losePaste = false;
  await succeeds(h, { image: true });
});

test('F12 unconfirmed Send probes sidebar without resending', async t => {
  const h = fixture(t, { loseSend: true });
  const out = await h.start({ image: true }).done;
  failure(out, 'submission-unknown', 'conversation', { sent: 'unknown', stage: 'send', phase: 'after-send' });
  assert.equal(out.task.commands.filter(c => c === 'send').length, 1);
  assert.equal(out.task.commands.filter(c => c === 'paste-image').length, 1);
  assert.ok(out.task.commands.includes('snapshot'));
  h.ui.loseSend = false;
  await succeeds(h);
});

test('F03 live rollback: desktopStop accepts cleared New chat rollback without probing vanished conv', async () => {
  let stopCalls = 0;
  let inspectCalls = 0;
  const driver = {
    async stopConversation() {
      stopCalls += 1;
      return { ok: true, stopped: true, alreadyStopped: true, rolledBackToNewChat: true, restoredPromptCleared: true, hasPendingApproval: false };
    },
    async inspectConversation() {
      inspectCalls += 1;
      return { ok: false, code: 'selection-unconfirmed' };
    }
  };
  const proof = await desktopStop(driver, { convId: 'c_rb1', shortTag: 'aa11bb22cc-dd33ee44ff', foreignIds: [] }, '/tmp/task');
  assert.deepEqual(proof, { kind: 'ax-stopped' });
  assert.equal(stopCalls, 1);
  assert.equal(inspectCalls, 0);

  // Negative: if restored prompt was NOT cleared, desktopStop must NOT falsely short-circuit to ax-stopped.
  let failInspectCalls = 0;
  const uncleared = await desktopStop({
    async stopConversation() {
      return { ok: true, stopped: true, alreadyStopped: true, rolledBackToNewChat: true, restoredPromptCleared: false };
    },
    async inspectConversation() {
      failInspectCalls += 1;
      return { ok: false, code: 'selection-unconfirmed' };
    }
  }, { convId: 'c_rb1', shortTag: 'aa11bb22cc-dd33ee44ff', foreignIds: [] }, '/tmp/task');
  assert.equal(uncleared, null);
  assert.equal(failInspectCalls, 1);
});

test('F03 live reused convId: pickTaggedSelectedConversation, resolveNewConversation and stopConversation guard all P1 boundaries', async () => {
  const tag = 'bfa030492e-69998ef8c7';
  const rows = [
    { convId: 'c_reused', title: '执行任务书交付计划', status: '' },
    { convId: 'c_other', title: '任务书交付执行', status: '' }
  ];
  const ownMd = [
    '- [0] AXWindow (Gemini — 执行任务书交付计划)',
    '- [34] AXButton (执行任务书交付计划) [id=sidebar.conversation.c_reused selected]',
    `- [112] AXHeading ([GD:${tag}] 请读取任务书)`
  ].join('\n');
  const validSnap = { ok: true, complete: true, newChat: false, selectedConvId: 'c_reused', selectionState: 'selected', md: ownMd };
  const picked = pickTaggedSelectedConversation(validSnap, rows, tag, new Set());
  assert.equal(picked?.convId, 'c_reused');

  // P1-4 negatives: mismatched window title, incomplete tree, quoted mid-heading marker, unterminated marker,
  // foreign heading in pane, New chat window, unselected state, foreign set, duplicate sidebar row.
  const staleTitleMd = ownMd.replace('Gemini — 执行任务书交付计划', 'Gemini — 旧对话标题');
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, md: staleTitleMd }, rows, tag, new Set()), null);
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, complete: false }, rows, tag, new Set()), null);
  const quotedMd = ownMd.replace(`[GD:${tag}] 请读取任务书`, `请分析日志 [GD:${tag}] 请读取任务书`);
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, md: quotedMd }, rows, tag, new Set()), null);
  const truncatedMd = ownMd.replace(`[GD:${tag}] 请读取任务书`, `[GD:${tag}:T2`);
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, md: truncatedMd }, rows, tag, new Set()), null);
  const mixedMd = ownMd + '\n- [120] AXHeading ([GD:other-tag] previous prompt)';
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, md: mixedMd }, rows, tag, new Set()), null);
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, newChat: true }, rows, tag, new Set()), null);
  assert.equal(pickTaggedSelectedConversation({ ...validSnap, selectionState: 'none' }, rows, tag, new Set()), null);
  assert.equal(pickTaggedSelectedConversation(validSnap, rows, tag, new Set(['c_reused'])), null);
  assert.equal(pickTaggedSelectedConversation(validSnap, [...rows, { convId: 'c_reused', title: '执行任务书交付计划', status: '' }], tag, new Set()), null);

  // P1-3: competing unrelated untagged new row must NOT beat exact pane evidence on c_reused;
  // stale window title while own leading marker is visible must suppress untagged fallback (return null, never c_unrelated_new);
  // conflicting exact sidebar tag vs pane tag must reject both.
  const competingRows = [...rows, { convId: 'c_unrelated_new', title: '随机新对话', status: '' }];
  const resolved = resolveNewConversation(validSnap, competingRows, new Set(['c_reused', 'c_other']), tag, true, new Set());
  assert.equal(resolved?.convId, 'c_reused');
  assert.equal(resolveNewConversation({ ...validSnap, md: staleTitleMd }, competingRows, new Set(['c_reused', 'c_other']), tag, true, new Set()), null);
  const conflictingRows = [...rows, { convId: 'c_other_tagged', title: `[GD:${tag}] 冲突标题`, status: '' }];
  assert.equal(resolveNewConversation(validSnap, conflictingRows, new Set(['c_reused', 'c_other']), tag, true, new Set()), null);

  // P1-3 (round 2): cancellationProof serialization preserves runTag and allowNewChatRollback across retries.
  const proof = cancellationProof({
    runId: 'run_1', generation: 'g1', hostMode: 'builtin', shortTag: tag, runTag: tag,
    allowNewChatRollback: true, convId: 'c_reused', foreignIds: [], appIdentity: null,
    drainProof: null, desktopStopProof: null, manualOverride: false
  });
  assert.equal(proof.runTag, tag);
  assert.equal(proof.allowNewChatRollback, true);
  const resumeProof = cancellationProof({
    runId: 'run_2', generation: 'g2', hostMode: 'builtin', shortTag: 'bfa030492e', runTag: 'bfa030492e-2222222222:T2',
    allowNewChatRollback: false, convId: 'c_reused', foreignIds: [], appIdentity: null,
    drainProof: null, desktopStopProof: null, manualOverride: false
  });
  assert.equal(resumeProof.runTag, 'bfa030492e-2222222222:T2');
  assert.equal(resumeProof.allowNewChatRollback, false);

  // End-to-end native dispatchNewTask + P1-2 Turn 2+ stopConversation isolation:
  // competing untagged new row still binds c_reused; cancelling Turn 2 passes empty newChatSentTexts and excludes Turn 1 prompt.
  const runtime = {
    autoLaunch: false,
    cachedWindow: { pid: 99, windowId: 10, startUs: 123, width: 920, height: 680, minimized: false },
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true })
  };
  const stopPayloads = [];
  let snapCalls = 0;
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    identityTimeoutMs: 50,
    identityIntervalMs: 5,
    runHelper: async (cmd, payload) => {
      if (cmd === 'discover') {
        return { ok: true, candidates: [{ pid: 99, windowId: 10, startUs: 123, width: 920, height: 680, minimized: false, hasComposer: true }], discoveryComplete: true, windowCount: 1 };
      }
      if (cmd === 'snapshot') {
        snapCalls += 1;
        if (snapCalls === 1) {
          return { ok: true, complete: true, newChat: true, draftLength: 0, attachments: 0, folders: 0, selectedConvId: '', selectionState: 'none', md: '- [0] AXWindow (Gemini — New chat)\n- [34] AXButton (执行任务书交付计划) [id=sidebar.conversation.c_reused]\n- [100] AXTextArea (Ask Gemini)\n' };
        }
        return {
          ...validSnap,
          md: ownMd + '\n- [40] AXButton (随机新对话) [id=sidebar.conversation.c_unrelated_new]'
        };
      }
      if (cmd === 'send') {
        return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: ['c_reused'] };
      }
      if (cmd === 'stop') {
        stopPayloads.push(payload);
        return { ok: true, stopped: true, clickedStop: true };
      }
      return { ok: true };
    }
  });
  const res = await driver.dispatchNewTask({ text: `[GD:${tag}] turn-1`, modelLabel: 'Neon', shortTag: tag });
  assert.equal(res.convId, 'c_reused');
  assert.equal(res.identityPending, false);
  await driver.replyToConversation({ convId: 'c_reused', text: '[GD:bfa030492e-2222222222:T2] turn-2', shortTag: 'bfa030492e' });

  // Cancel Turn 2: runTag belongs to Turn 2, allowNewChatRollback=false -> Turn 1 prompt excluded, newChatSentTexts empty!
  await driver.stopConversation({
    convId: 'c_reused',
    shortTag: 'bfa030492e',
    runTag: 'bfa030492e-2222222222:T2',
    allowNewChatRollback: false
  });
  assert.deepEqual(stopPayloads[0].sentTexts, ['[GD:bfa030492e-2222222222:T2] turn-2']);
  assert.deepEqual(stopPayloads[0].newChatSentTexts, []);

  // Cancel Turn 1: runTag belongs to Turn 1, allowNewChatRollback=true -> only Turn 1 mode:new prompt in newChatSentTexts!
  await driver.stopConversation({
    convId: 'c_reused',
    shortTag: tag,
    runTag: tag,
    allowNewChatRollback: true
  });
  assert.deepEqual(stopPayloads[1].sentTexts, [`[GD:${tag}] turn-1`]);
  assert.deepEqual(stopPayloads[1].newChatSentTexts, [`[GD:${tag}] turn-1`]);
});

test('Stability audit Track 2: forceNewChat after rollback, history attachment=0, send identityProof, second-sample rollback, and textWritten retrySafe', async () => {
  // 1) P0-1 + P1-1 + P1-2: stopConversation rollback sets requiresFreshConversation -> next dispatchNewTask sends forceNewChat:true,
  // excludes rolledBackConvId, accepts clean Swift identityProof, rejects mixed identityProof, and ignores historical attachments when complete attachments===0.
  const runtime = {
    autoLaunch: false,
    cachedWindow: { pid: 99, windowId: 10, startUs: 777, width: 920, height: 680, minimized: false },
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true })
  };
  const sendPayloads = [];
  let mode = 'fresh';
  let mixedSnapStep = 0;
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    identityTimeoutMs: 50,
    identityIntervalMs: 5,
    runHelper: async (cmd, payload) => {
      if (cmd === 'discover') {
        return { ok: true, candidates: [{ pid: 99, windowId: 10, startUs: 777, width: 920, height: 680, minimized: false, hasComposer: true }], discoveryComplete: true, windowCount: 1 };
      }
      if (cmd === 'stop') {
        return { ok: true, stopped: true, alreadyStopped: true, rolledBackToNewChat: true, restoredPromptCleared: true, hasPendingApproval: false };
      }
      if (cmd === 'snapshot') {
        if (mode === 'mixed') {
          mixedSnapStep += 1;
          // Pre-send snapshot is clean; post-send snapshots still show c_mixed with exact tag then without tag.
          if (mixedSnapStep === 2) {
            return {
              ok: true, complete: true, newChat: false, draftLength: 0, attachments: 0, folders: 0,
              selectedConvId: 'c_mixed', selectionState: 'selected',
              md: '- [0] AXWindow (Gemini — [GD:cc-33] 串话)\n- [34] AXButton ([GD:cc-33] 串话) [id=sidebar.conversation.c_mixed selected]\n- [35] AXButton (旧对话) [id=sidebar.conversation.c_old]\n- [100] AXTextArea (What’s next?)\n'
            };
          }
          if (mixedSnapStep >= 3) {
            return {
              ok: true, complete: true, newChat: false, draftLength: 0, attachments: 0, folders: 0,
              selectedConvId: 'c_mixed', selectionState: 'selected',
              md: '- [0] AXWindow (Gemini — 串话)\n- [34] AXButton (串话) [id=sidebar.conversation.c_mixed selected]\n- [35] AXButton (旧对话) [id=sidebar.conversation.c_old]\n- [100] AXTextArea (What’s next?)\n'
            };
          }
        }
        // Historical image preview in md, but Swift verified attachments === 0 on complete tree (P1-1)!
        return {
          ok: true, complete: true, newChat: false, draftLength: 0, attachments: 0, folders: 0,
          selectedConvId: 'c_old', selectionState: 'selected',
          md: '- [0] AXWindow (Gemini — 旧对话)\n- [10] AXButton (Preview attachment) [help="old.png"]\n- [34] AXButton (旧对话) [id=sidebar.conversation.c_old selected]\n- [100] AXTextArea (What’s next?)\n'
        };
      }
      if (cmd === 'send') {
        sendPayloads.push(payload);
        if (mode === 'fresh') {
          return {
            ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: ['c_old', 'c_rb'],
            confirmedConvId: 'c_brand_new',
            identityProof: { convId: 'c_brand_new', title: '新任务', complete: true, selected: true, titleMatched: true, ownLeadingMarker: true, foreignMarkerSeen: false }
          };
        }
        if (mode === 'clean-reuse') {
          return {
            ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: ['c_old', 'c_rb_clean'],
            confirmedConvId: 'c_rb_clean',
            identityProof: { convId: 'c_rb_clean', title: '干净复用', complete: true, selected: true, titleMatched: true, ownLeadingMarker: true, foreignMarkerSeen: false }
          };
        }
        return {
          ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: ['c_old'],
          confirmedConvId: 'c_mixed',
          identityProof: { convId: 'c_mixed', title: '串话', complete: true, selected: true, titleMatched: true, ownLeadingMarker: true, foreignMarkerSeen: true }
        };
      }
      return { ok: true };
    }
  });
  const stopRes = await driver.stopConversation({ convId: 'c_rb', shortTag: 'aa-11', runTag: 'aa-11', allowNewChatRollback: true });
  assert.equal(stopRes.rolledBackToNewChat, true);
  assert.equal(runtime.requiresFreshConversations?.get('99:777:10')?.rolledBackConvId, 'c_rb');

  // Next Turn 1: must pass forceNewChat:true, pass historical-attachment guard (attachments:0), bind c_brand_new via identityProof, and clear only this window's entry!
  const nextRes = await driver.dispatchNewTask({ text: '[GD:bb-22] hi', modelLabel: 'Neon', shortTag: 'bb-22' });
  assert.equal(sendPayloads[0].forceNewChat, true);
  assert.equal(nextRes.convId, 'c_brand_new');
  assert.equal(nextRes.identityPending, false);
  assert.ok(nextRes.beforeIds.includes('c_rb'));
  assert.equal(runtime.requiresFreshConversations?.has('99:777:10'), false);

  // Clean empty-slot reuse after State A rollback: Gemini 1.159.5 may reuse c_rb with 0 old headings
  // (ownLeadingMarker=true, foreignMarkerSeen=false) -> must bind c_rb cleanly instead of leaving backend_session_id empty!
  await driver.stopConversation({ convId: 'c_rb_clean', shortTag: 'aa-22', runTag: 'aa-22', allowNewChatRollback: true });
  assert.equal(runtime.requiresFreshConversations?.get('99:777:10')?.rolledBackConvId, 'c_rb_clean');
  mode = 'clean-reuse';
  const cleanReuseRes = await driver.dispatchNewTask({ text: '[GD:bb-33] hi', modelLabel: 'Neon', shortTag: 'bb-33' });
  assert.equal(sendPayloads[1].forceNewChat, true);
  assert.equal(cleanReuseRes.convId, 'c_rb_clean');
  assert.equal(cleanReuseRes.identityPending, false);
  assert.ok(cleanReuseRes.beforeIds.includes('c_rb_clean'));
  assert.equal(runtime.requiresFreshConversations?.has('99:777:10'), false);

  // Mixed identityProof (foreignMarkerSeen: true) must NOT bind c_mixed AND must persist c_mixed in foreignIds so sidebar fallback never re-binds it!
  mode = 'mixed';
  const mixedRes = await driver.dispatchNewTask({ text: '[GD:cc-33] hi', modelLabel: 'Neon', shortTag: 'cc-33' });
  assert.equal(sendPayloads[2].forceNewChat, undefined);
  assert.equal(mixedRes.convId, '');
  assert.equal(mixedRes.identityPending, true);
  assert.ok(mixedRes.foreignIds.includes('c_mixed'));

  // 1b) Per-window rollback protection isolation (P1-5): Window B dispatch (identityPending) cannot clear Window A's rollback protection,
  // and restarted process with different startUs does not inherit stale protection.
  const winA = { pid: 99, windowId: 10, startUs: 777, width: 920, height: 680, minimized: false };
  const winB = { pid: 99, windowId: 11, startUs: 777, width: 920, height: 680, minimized: false };
  const winARestarted = { pid: 99, windowId: 10, startUs: 888, width: 920, height: 680, minimized: false };
  const multiRuntime = {
    autoLaunch: false,
    cachedWindow: winA,
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true })
  };
  const multiSends = [];
  const multiDriver = createNativeDriver(multiRuntime, {
    sleep: async () => {},
    identityTimeoutMs: 10,
    identityIntervalMs: 5,
    runHelper: async (cmd, payload) => {
      if (cmd === 'stop') {
        return { ok: true, stopped: true, alreadyStopped: true, rolledBackToNewChat: true, restoredPromptCleared: true, hasPendingApproval: false };
      }
      if (cmd === 'snapshot') {
        return { ok: true, complete: true, newChat: true, draftLength: 0, attachments: 0, folders: 0, selectedConvId: '', md: '- [0] AXWindow (Gemini — New chat)\n- [1] AXTextArea (Assign a task)\n' };
      }
      if (cmd === 'send') {
        multiSends.push(payload);
        return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: [] };
      }
      return { ok: true };
    }
  });
  await multiDriver.stopConversation({ convId: 'c_rb_a', shortTag: 'a1-1', runTag: 'a1-1', allowNewChatRollback: true });
  assert.equal(multiRuntime.requiresFreshConversations.get('99:777:10')?.rolledBackConvId, 'c_rb_a');
  // Switch to Window B and send with identityPending=true -> Window A's protection must stay intact!
  multiRuntime.cachedWindow = winB;
  const bRes = await multiDriver.dispatchNewTask({ text: '[GD:b1-1] hi', modelLabel: 'Neon', shortTag: 'b1-1' });
  assert.equal(bRes.identityPending, true);
  assert.equal(multiSends[0].forceNewChat, undefined);
  assert.equal(multiRuntime.requiresFreshConversations.get('99:777:10')?.rolledBackConvId, 'c_rb_a');
  // Switch back to Window A -> must STILL pass forceNewChat:true and keep c_rb_a in beforeIds (blocking untagged fallback)!
  multiRuntime.cachedWindow = winA;
  const aRes = await multiDriver.dispatchNewTask({ text: '[GD:a2-2] hi', modelLabel: 'Neon', shortTag: 'a2-2' });
  assert.equal(multiSends[1].forceNewChat, true);
  assert.ok(aRes.beforeIds.includes('c_rb_a'));
  // Transient window lookup failure + >30min idle must NOT expire rollback protection for a still-alive window!
  multiRuntime.cachedWindow = winA;
  multiRuntime.requiresFreshConversations.get('99:777:10').at = Date.now() - 2 * 60 * 60_000;
  let transientLost = true;
  const resilientDriver = createNativeDriver(multiRuntime, {
    sleep: async () => {},
    identityTimeoutMs: 10,
    identityIntervalMs: 5,
    runHelper: async (cmd, payload) => {
      if (cmd === 'discover') {
        return { ok: true, candidates: [{ ...winA, hasComposer: true }], discoveryComplete: true, windowCount: 1 };
      }
      if (cmd === 'snapshot') {
        if (transientLost) {
          transientLost = false;
          return { ok: false, code: 'gemini-window-not-found', phase: 'before-send', uiMutated: false, fallbackSafe: false, error: 'transient' };
        }
        return { ok: true, complete: true, newChat: true, draftLength: 0, attachments: 0, folders: 0, selectedConvId: '', md: '- [0] AXWindow (Gemini — New chat)\n- [1] AXTextArea (Assign a task)\n' };
      }
      if (cmd === 'send') {
        multiSends.push(payload);
        return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: [] };
      }
      return { ok: true };
    }
  });
  const afterTransientRes = await resilientDriver.dispatchNewTask({ text: '[GD:a2b-2] hi', modelLabel: 'Neon', shortTag: 'a2b-2' });
  assert.equal(multiSends[2].forceNewChat, true);
  assert.ok(afterTransientRes.beforeIds.includes('c_rb_a'));

  // Process restarted (different startUs) -> does NOT inherit stale Window A forceNewChat!
  multiRuntime.cachedWindow = winARestarted;
  await multiDriver.dispatchNewTask({ text: '[GD:a3-3] hi', modelLabel: 'Neon', shortTag: 'a3-3' });
  assert.equal(multiSends[3].forceNewChat, undefined);

  // 2) P1-3: second Stop sample delayed rollback releases isolation without extra inspectConversation!
  let stopCallCount = 0;
  let inspectCallCount = 0;
  const secondProof = await desktopStop({
    async stopConversation() {
      stopCallCount += 1;
      if (stopCallCount === 1) return { ok: true, stopped: true, alreadyStopped: true, hasPendingApproval: false };
      return { ok: true, stopped: true, alreadyStopped: true, rolledBackToNewChat: true, restoredPromptCleared: true, hasPendingApproval: false };
    },
    async inspectConversation() {
      inspectCallCount += 1;
      return { ok: false };
    }
  }, { convId: 'c_rb2', shortTag: 'dd-44', runTag: 'dd-44', allowNewChatRollback: true, foreignIds: [] }, '/tmp/task');
  assert.deepEqual(secondProof, { kind: 'ax-stopped' });
  assert.equal(stopCallCount, 2);
  assert.equal(inspectCallCount, 0);

  // 3) P2-1: textWritten:true + rollbackVerified:false suppresses retrySafe even on retryable send-not-ready!
  const unsafeExplain = explainFailure(
    { backend: 'gemini-desktop', status: 'failed', errorCode: 'send-not-ready', errorMessage: 'Send not safely ready' },
    [{ type: 'delivery_warning', payload: { code: FAILURE_EVIDENCE, sent: 'not-sent', textWritten: true, rollbackVerified: false } }]
  );
  assert.equal(unsafeExplain.action, 'user');
  assert.equal(unsafeExplain.retrySafe, false);
  const safeExplain = explainFailure(
    { backend: 'gemini-desktop', status: 'failed', errorCode: 'send-not-ready', errorMessage: 'Send not safely ready' },
    [{ type: 'delivery_warning', payload: { code: FAILURE_EVIDENCE, sent: 'not-sent', textWritten: true, rollbackVerified: true } }]
  );
  assert.equal(safeExplain.action, 'retry');
  assert.equal(safeExplain.retrySafe, true);
});
