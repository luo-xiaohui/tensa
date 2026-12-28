import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';
import {
  createGeminiSelectedConversationReader,
  createGeminiThinkingReader,
  GeminiThinkingPoller
} from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { isClearableSession } from '../src/ui/native/shared.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createSessionDraftStore, createWorkspaceView } from '../src/ui/native/components/workspace.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const AX_SWIFT = join(REPO_ROOT, 'src', 'backends', 'gemini-desktop', 'ax-thinking-reader.swift');
const AX_BIN = join(REPO_ROOT, 'dist', 'gemini-ax-reader');

function mockChildExecution() {
  const calls = [];
  const execute = (path, args, options, callback) => {
    const child = new EventEmitter();
    calls.push({
      path,
      args,
      options,
      reply(out, err = null) {
        callback(err, out);
        child.emit('close', err ? 1 : 0);
      }
    });
    return child;
  };
  return { calls, execute };
}

function createReactHarness() {
  if (!globalThis.document) {
    globalThis.document = { addEventListener() {}, removeEventListener() {} };
  }
  if (!globalThis.window) {
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
  }
  let states = [];
  let refs = [];
  let effects = [];
  let memos = [];
  let si = 0;
  let ri = 0;
  let ei = 0;
  let mi = 0;
  let unsubSync = null;
  let syncTrigger = null;

  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
  });

  const R = {
    useState(init) {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [
        states[idx],
        next => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        }
      ];
    },
    useRef(init) {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo(fn, deps) {
      const idx = mi++;
      const prev = memos[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        memos[idx] = { value: fn(), deps };
      }
      return memos[idx].value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const idx = ei++;
      const prev = effects[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup };
      }
    },
    useLayoutEffect(fn, deps) {
      return R.useEffect(fn, deps);
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const snap = getSnapshot();
      if (syncTrigger) {
        if (unsubSync) unsubSync();
        unsubSync = subscribe(() => {
          const next = getSnapshot();
          if (!Object.is(next, snap)) syncTrigger(next);
        });
      }
      return snap;
    },
    memo(comp) {
      return comp;
    }
  };

  const UI = {
    R,
    h,
    Icon: ({ name }) => h('span', { 'data-icon': name }),
    Button: ({ children, ...props }) => h('button', props, children)
  };
  const Widgets = {
    StatusIcon: ({ status }) => h('span', { 'data-status-icon': status }),
    SubagentContextRing: ({ pct }) => h('span', { 'data-ctx-ring': pct }),
    SubagentSpeedDial: ({ tps }) => h('span', { 'data-speed-dial': tps }),
    NativeMarkdownView: ({ markdown }) => h('div', { 'data-md': true }, markdown)
  };

  function expand(node) {
    if (node == null || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      return expand(node.type({ ...node.props, children: node.children }));
    }
    return { ...node, children: (node.children || []).map(expand) };
  }

  function render(Component, props = {}) {
    si = 0;
    ri = 0;
    ei = 0;
    mi = 0;
    const raw = Component(props);
    for (const eff of effects) {
      if (eff?.pending) {
        eff.pending = false;
        try { eff.cleanup?.(); } catch {}
        eff.cleanup = eff.fn() || null;
      }
    }
    return expand(raw);
  }

  function onSyncUpdate(fn) {
    syncTrigger = fn;
  }

  function dispose() {
    if (unsubSync) unsubSync();
    for (const eff of effects) {
      try { eff?.cleanup?.(); } catch {}
    }
  }

  return { R, h, UI, Widgets, render, onSyncUpdate, dispose };
}

function findNodes(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) findNodes(child, predicate, out);
  return out;
}

function collectText(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (typeof node !== 'object') return '';
  return (node.children || []).map(collectText).join('');
}

// ============================================================================
// F2 — Gemini AX reader --window-id scoping + cua-driver verification
// ============================================================================

test('F2: compiled gemini-ax-reader validates --window-id cleanly and emits windowIdSupported', { skip: process.platform !== 'darwin' || !existsSync(AX_BIN) }, () => {
  for (const bad of ['0', '-5', 'notanumber', '4294967296']) {
    const res = spawnSync(AX_BIN, ['--selected-conversation', '--window-id', bad], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `invalid --window-id=${bad} must fail with non-zero exit code`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.equal(typeof parsed.windowIdSupported, 'boolean');
  }

  const missingVal = spawnSync(AX_BIN, ['--selected-conversation', '--window-id'], { encoding: 'utf8' });
  assert.notEqual(missingVal.status, 0);
  assert.equal(JSON.parse(missingVal.stdout.trim()).ok, false);
});

test('F2: Swift AX_THINKING_FIXTURE strictly scopes multi-window scans to --window-id without cross-window bleed', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'agysub-f2-swift-'));
  try {
    const harnessPath = join(dir, 'fixture.swift');
    const binPath = join(dir, 'fixture');
    writeFileSync(harnessPath, String.raw`
import Foundation
import ApplicationServices
import Cocoa

final class FakeNode {
    let attrs: [String: String]
    let children: [FakeNode]
    let size: CGSize?
    let selectedRows: [FakeNode]
    let wid: CGWindowID?

    init(
        attrs: [String: String] = [:],
        children: [FakeNode] = [],
        size: CGSize? = nil,
        selectedRows: [FakeNode] = [],
        wid: CGWindowID? = nil
    ) {
        self.attrs = attrs
        self.children = children
        self.size = size
        self.selectedRows = selectedRows
        self.wid = wid
    }
}

func makeWindow(wid: CGWindowID, title: String, convId: String, tag: String, step: String) -> FakeNode {
    let row = FakeNode(attrs: [
        kAXRoleAttribute: kAXButtonRole,
        kAXIdentifierAttribute: "sidebar.conversation.\(convId)",
        kAXTitleAttribute: title
    ])
    let outline = FakeNode(attrs: [kAXRoleAttribute: kAXOutlineRole], selectedRows: [row])
    let heading = FakeNode(attrs: [kAXRoleAttribute: kAXHeadingRole, kAXDescriptionAttribute: "[GD:\(tag)] Task"])
    let stepText = FakeNode(attrs: [kAXRoleAttribute: kAXStaticTextRole, kAXValueAttribute: step])
    let disclosureBtn = FakeNode(attrs: [
        kAXRoleAttribute: kAXButtonRole,
        kAXTitleAttribute: "Thinking it through",
        kAXValueAttribute: "Expanded"
    ], children: [stepText])
    return FakeNode(
        attrs: [kAXRoleAttribute: kAXWindowRole, kAXTitleAttribute: "Gemini — \(title)"],
        children: [outline, heading, disclosureBtn],
        size: CGSize(width: 900, height: 700),
        wid: wid
    )
}

@main
enum FixtureMain {
    static func main() throws {
        let winA = makeWindow(wid: 101, title: "Alpha", convId: "conv_a", tag: "tagA", step: "Alpha step")
        let winB = makeWindow(wid: 202, title: "Beta", convId: "conv_b", tag: "tagB", step: "Beta step")
        let windows = [winA, winB]

        func makeTree(supported: Bool) -> AXTree<FakeNode> {
            AXTree(
                text: { $0.attrs[$1] ?? "" },
                children: { $0.children },
                size: { $0.size },
                selectedRows: { $0.selectedRows },
                press: { _ in false },
                windowId: { supported ? $0.wid : nil },
                windowIdSupported: supported
            )
        }

        let deadline = DispatchTime.now() + .seconds(2)
        let enc = JSONEncoder()
        func emit<T: Encodable>(_ label: String, _ value: T) throws {
            let data = try enc.encode(value)
            print("\(label)=\(String(data: data, encoding: .utf8)!)")
        }

        try emit("sel101", Scanner(tree: makeTree(supported: true), options: Options(["--selected-conversation", "--window-id", "101"])!, deadline: deadline).scanSelectedConversation(windows: windows))
        try emit("sel202", Scanner(tree: makeTree(supported: true), options: Options(["--selected-conversation", "--window-id", "202"])!, deadline: deadline).scanSelectedConversation(windows: windows))
        try emit("sel999", Scanner(tree: makeTree(supported: true), options: Options(["--selected-conversation", "--window-id", "999"])!, deadline: deadline).scanSelectedConversation(windows: windows))
        try emit("selUnsupported", Scanner(tree: makeTree(supported: false), options: Options(["--selected-conversation", "--window-id", "101"])!, deadline: deadline).scanSelectedConversation(windows: windows))
        try emit("thinkMismatch", Scanner(tree: makeTree(supported: true), options: Options(["--tag", "tagB", "--window-id", "101"])!, deadline: deadline).scan(windows: windows))
        try emit("thinkMatch", Scanner(tree: makeTree(supported: true), options: Options(["--tag", "tagB", "--window-id", "202"])!, deadline: deadline).scan(windows: windows))
        try emit("thinkMissing", Scanner(tree: makeTree(supported: true), options: Options(["--tag", "tagA", "--window-id", "999"])!, deadline: deadline).scan(windows: windows))
        try emit("thinkUnsupported", Scanner(tree: makeTree(supported: false), options: Options(["--tag", "tagA", "--window-id", "101"])!, deadline: deadline).scan(windows: windows))
    }
}
`);
    const compile = spawnSync('swiftc', [
      '-Onone', '-parse-as-library', '-D', 'AX_THINKING_FIXTURE',
      '-module-cache-path', join(dir, 'modcache'),
      AX_SWIFT, harnessPath, '-o', binPath
    ], { encoding: 'utf8' });
    assert.equal(compile.status, 0, `swiftc failed:\n${compile.stderr}`);

    const run = spawnSync(binPath, [], { encoding: 'utf8' });
    assert.equal(run.status, 0, `fixture run failed:\n${run.stderr}`);
    const out = Object.fromEntries(
      run.stdout.trim().split('\n').map(line => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), JSON.parse(line.slice(idx + 1))];
      })
    );

    assert.equal(out.sel101.convId, 'conv_a');
    assert.equal(out.sel101.windowId, 101);
    assert.equal(out.sel101.windowIdSupported, true);
    assert.equal(out.sel101.found, true);
    assert.equal(out.sel101.windowNotFound, false);

    assert.equal(out.sel202.convId, 'conv_b');
    assert.equal(out.sel202.windowId, 202);
    assert.equal(out.sel202.found, true);

    assert.equal(out.sel999.found, false);
    assert.equal(out.sel999.windowNotFound, true);
    assert.equal(out.sel999.convId, '');

    assert.equal(out.selUnsupported.windowIdSupported, false);
    assert.equal(out.selUnsupported.found, false);
    assert.equal(out.selUnsupported.convId, '');

    assert.equal(out.thinkMismatch.matched, false);
    assert.equal(out.thinkMismatch.found, false);
    assert.equal(out.thinkMismatch.windowNotFound, false);
    assert.equal(out.thinkMismatch.windowId, 101);

    assert.equal(out.thinkMatch.matched, true);
    assert.equal(out.thinkMatch.found, true);
    assert.equal(out.thinkMatch.windowId, 202);
    assert.deepEqual(out.thinkMatch.steps, ['Beta step']);

    assert.equal(out.thinkMissing.matched, false);
    assert.equal(out.thinkMissing.found, false);
    assert.equal(out.thinkMissing.windowNotFound, true);

    assert.equal(out.thinkUnsupported.matched, false);
    assert.equal(out.thinkUnsupported.windowIdSupported, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F2: thinking-stream readers & poller forward --window-id and reject unverified/mismatched snapshots', async () => {
  const { calls, execute } = mockChildExecution();
  const selReader = createGeminiSelectedConversationReader({ platform: 'darwin', binary: AX_SWIFT, execute });
  const p1 = selReader({ pid: 321, windowId: 777, shortTag: 'abc123', timeoutMs: 1200 });
  assert.deepEqual(calls[0].args, ['--selected-conversation', '--timeout-ms', '1100', '--pid', '321', '--window-id', '777', '--tag', 'abc123']);
  calls[0].reply(JSON.stringify({ ok: true, found: true, windowId: 777, windowIdSupported: true, convId: 'c1', timedOut: false }));
  assert.equal((await p1).windowId, 777);

  const thinkReader = createGeminiThinkingReader({ platform: 'darwin', binary: AX_SWIFT, execute });
  const p2 = thinkReader({ shortTag: 'abc123', turn: 1, pid: 321, windowId: 777, timeoutMs: 1200 });
  assert.deepEqual(calls[1].args, ['--tag', 'abc123', '--turn', '1', '--timeout-ms', '1100', '--pid', '321', '--window-id', '777']);
  calls[1].reply(JSON.stringify({ ok: true, matched: true, windowId: 888, windowIdSupported: true, steps: ['wrong win'] }));
  assert.equal(await p2, null, 'mismatched windowId snapshot must be rejected');

  const p3 = thinkReader({ shortTag: 'abc123', turn: 1, pid: 321, windowId: 777, timeoutMs: 1200 });
  calls[2].reply(JSON.stringify({ ok: true, matched: true, windowIdSupported: false, steps: ['unverified'] }));
  assert.equal(await p3, null, 'windowIdSupported: false must be rejected when --window-id was requested');

  const pollerCalls = [];
  const poller = new GeminiThinkingPoller({
    reader: async opts => { pollerCalls.push(opts); return null; },
    shortTag: 'tag1',
    turn: 1,
    getPid: () => 555,
    getWindowId: () => 909,
    canRead: () => true,
    onSnapshot: () => {}
  });
  await poller.read(1000, poller.signal);
  assert.equal(pollerCalls[0].windowId, 909);
  poller.stop();
});

test('F2: CuaGeminiDriver passes windowId and refuses skipFocus fast path when windowId mismatches or is unsupported', async () => {
  const scenarios = [
    { name: 'mismatched windowId', reply: { ok: true, found: true, windowId: 999, windowIdSupported: true, convId: 'c_target', title: 'Same', windowTitle: 'Gemini — Same', timedOut: false } },
    { name: 'windowIdSupported false', reply: { ok: true, found: true, windowIdSupported: false, convId: 'c_target', title: 'Same', windowTitle: 'Gemini — Same', timedOut: false } },
    { name: 'windowNotFound true', reply: { ok: true, found: false, windowNotFound: true, windowIdSupported: true, convId: '', title: '', windowTitle: '', timedOut: false } }
  ];

  for (const sc of scenarios) {
    let draft = false;
    let sidebarScans = 0;
    const seenArgs = [];
    const app = {
      async getState({ query }) {
        if (query === 'AXButton') {
          sidebarScans += 1;
          return { tree_markdown: '- [10] AXButton (Same) [id=sidebar.conversation.c_target]' };
        }
        return {
          tree_markdown: [
            '- [1] AXWindow "Gemini — Same"',
            '- [2] AXTextArea (What’s next?)',
            ...(draft ? ['- [3] AXButton (Send) [id=send_button]'] : [])
          ].join('\n')
        };
      },
      async click(index) { if (index === 3) draft = false; },
      async setValue() { draft = true; }
    };
    const clock = { time: 0 };
    const driver = new CuaGeminiDriver({
      readSelectedConversation: async args => {
        seenArgs.push(args);
        return sc.reply;
      }
    });
    driver.cachedWindow = { pid: 1234, windowId: 20 };
    driver.cursorDisabled = true;
    driver.ensureIpPreflight = () => ({ ok: true });
    driver.callCua = async (_tool, { script }) => ({
      value: await runInNewContext(`(async () => {\n${script}\n})()`, {
        Date: { now: () => clock.time },
        cua: { getApp: async () => app, sleep: async ms => { clock.time += ms; } }
      })
    });

    const rep = await driver.replyToConversation({ convId: 'c_target', text: 'hi', shortTag: 't1' });
    assert.equal(rep.ok, true, sc.name);
    assert.equal(seenArgs[0].windowId, 20, `${sc.name}: must forward win.windowId`);
    assert.ok(sidebarScans >= 1, `${sc.name}: must NOT skipFocus when window scoping is unconfirmed`);
  }
});

// ============================================================================
// F8.6 — Drain all eligible Gemini slot waiters & expose onSettingsUpdated
// ============================================================================

test('F8.6: onSettingsUpdated drains ALL eligible slot waiters and releaseGeminiSlot wakes multiple waiters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agysub-f86-'));
  try {
    const paths = getDataPaths(dir);
    const activeDispatches = [];
    const startedRuns = [];
    const resolvers = new Map();

    const adminClient = {
      paths: { eventsJsonl: join(dir, 'events.jsonl') },
      async health() { return { ok: true }; },
      async issueRun({ runId }) { return { run_token: `tok_${runId}`, run_secret: `sec_${runId}` }; },
      async renewRun() { return { ok: true }; },
      async revokeRun() { return { state: 'drained', still_alive: 0, in_flight_calls: 0 }; },
      async getRunStatus() { return { status: 'revoked', still_alive: 0, in_flight_calls: 0 }; }
    };
    const driver = {
      cachedWindow: { pid: 100, windowId: 1 },
      async dispatchNewTask({ shortTag }) {
        startedRuns.push(shortTag);
        activeDispatches.push(shortTag);
        await new Promise(resolve => resolvers.set(shortTag, resolve));
        throw Object.assign(new Error('done-slot-test'), { code: 'dispatch-failed' });
      }
    };

    const backend = createGeminiDesktopBackend({
      paths,
      adminClient,
      driver,
      watchOutbox: () => ({ on() {}, close() {} }),
      isScreenLocked: async () => false,
      thinkingReader: null
    });

    assert.equal(typeof backend.onSettingsUpdated, 'function');

    const makeCtx = (n, maxConcurrent = 1) => ({
      runId: `run_${n}`,
      sessionId: `sess_00000${n}`,
      turn: 1,
      isResume: false,
      prompt: `task ${n}`,
      systemPrompt: '',
      effectiveCwd: dir,
      model: 'gemini-2.5-pro',
      permission: 'read-only',
      backendSessionId: '',
      settings: { platforms: { 'gemini-desktop': { maxConcurrent, autoLaunch: false } } },
      signal: new AbortController().signal,
      registerAbortHandler: () => {},
      onIsolatedSlotReclaimed: () => {},
      onBackendSessionId: async () => {},
      onEvent: () => {},
      onStatusLine: () => {},
      onUsage: async () => {}
    });

    // Launch 3 runs while maxConcurrent = 1: run 1 runs, runs 2 & 3 wait.
    const p1 = backend.execute(makeCtx(1, 1)).catch(err => err);
    await new Promise(r => setTimeout(r, 25));
    const p2 = backend.execute(makeCtx(2, 1)).catch(err => err);
    const p3 = backend.execute(makeCtx(3, 1)).catch(err => err);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(startedRuns.length, 1, 'only 1 run should hold a slot initially');

    // Increase maxConcurrent from 1 -> 3: BOTH waiting runs (2 and 3) must wake up immediately!
    backend.onSettingsUpdated({ platforms: { 'gemini-desktop': { maxConcurrent: 3 } } });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(startedRuns.length, 3, 'onSettingsUpdated must drain ALL eligible waiters (both run 2 and run 3)');

    for (const resolve of resolvers.values()) resolve();
    await Promise.all([p1, p2, p3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// F8.7 — Surface gemini-auth-required as status: 'auth_required'
// ============================================================================

test('F8.7: dispatch and resume surface gemini-auth-required as status auth_required while settling tool card with error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agysub-f87-'));
  try {
    const paths = getDataPaths(dir);
    const adminClient = {
      paths: { eventsJsonl: join(dir, 'events.jsonl') },
      async health() { return { ok: true }; },
      async issueRun({ runId }) { return { run_token: `tok_${runId}`, run_secret: `sec_${runId}` }; },
      async renewRun() { return { ok: true }; },
      async revokeRun() { return { state: 'drained', still_alive: 0, in_flight_calls: 0 }; },
      async getRunStatus() { return { status: 'revoked', still_alive: 0, in_flight_calls: 0 }; }
    };
    const driver = {
      cachedWindow: { pid: 100, windowId: 1 },
      async dispatchNewTask() {
        throw Object.assign(new Error('Gemini.app sign-in required'), { code: 'gemini-auth-required' });
      },
      async replyToConversation() {
        return { ok: false, code: 'gemini-auth-required', error: 'Gemini.app session expired' };
      }
    };

    const backend = createGeminiDesktopBackend({
      paths,
      adminClient,
      driver,
      watchOutbox: () => ({ on() {}, close() {} }),
      isScreenLocked: async () => false,
      thinkingReader: null
    });

    const dispatchEvents = [];
    const dispatchRes = await backend.execute({
      runId: 'run_auth_1',
      sessionId: 'sess_auth_1',
      turn: 1,
      isResume: false,
      prompt: 'check',
      systemPrompt: '',
      effectiveCwd: dir,
      model: 'gemini-2.5-pro',
      permission: 'read-only',
      backendSessionId: '',
      settings: { platforms: { 'gemini-desktop': { maxConcurrent: 1, autoLaunch: false } } },
      signal: new AbortController().signal,
      registerAbortHandler: () => {},
      onIsolatedSlotReclaimed: () => {},
      onBackendSessionId: async () => {},
      onEvent: ev => dispatchEvents.push(ev),
      onStatusLine: () => {},
      onUsage: async () => {}
    });

    assert.deepEqual(dispatchRes, {
      status: 'auth_required',
      errorCode: 'gemini-auth-required',
      errorMessage: 'Gemini.app sign-in required'
    });
    const settledDispatch = dispatchEvents.find(e => e.type === 'tool_call_update' && e.payload?.name === 'gemini_desktop_dispatch');
    assert.equal(settledDispatch?.status, 'error');
    assert.equal(settledDispatch?.payload?.error, 'Gemini.app sign-in required');

    const resumeEvents = [];
    const resumeRes = await backend.execute({
      runId: 'run_auth_2',
      sessionId: 'sess_auth_1',
      turn: 2,
      isResume: true,
      prompt: 'continue',
      systemPrompt: '',
      effectiveCwd: dir,
      model: 'gemini-2.5-pro',
      permission: 'read-only',
      backendSessionId: 'conv_existing',
      settings: { platforms: { 'gemini-desktop': { maxConcurrent: 1, autoLaunch: false } } },
      signal: new AbortController().signal,
      registerAbortHandler: () => {},
      onIsolatedSlotReclaimed: () => {},
      onBackendSessionId: async () => {},
      onEvent: ev => resumeEvents.push(ev),
      onStatusLine: () => {},
      onUsage: async () => {}
    });

    assert.deepEqual(resumeRes, {
      status: 'auth_required',
      errorCode: 'gemini-auth-required',
      errorMessage: 'Gemini.app session expired'
    });
    const settledResume = resumeEvents.find(e => e.type === 'tool_call_update' && e.payload?.name === 'gemini_desktop_resume');
    assert.equal(settledResume?.status, 'error');
    assert.equal(settledResume?.payload?.error, 'Gemini.app session expired');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// F5 — Per-session composer draft & quotes LRU isolation
// ============================================================================

test('F5: createSessionDraftStore enforces 30-entry LRU eviction, order refresh, and empty-entry deletion', () => {
  const store = createSessionDraftStore(30);
  for (let i = 1; i <= 30; i++) {
    store.set(`s${i}`, { draft: `draft ${i}`, quotes: [{ id: `q${i}`, text: `quote ${i}` }] });
  }
  assert.equal(store.size, 30);

  // Reading s1 refreshes its LRU position so s2 becomes the oldest.
  assert.equal(store.get('s1').draft, 'draft 1');
  store.set('s31', { draft: 'draft 31', quotes: [] });
  assert.equal(store.size, 30);
  assert.equal(store.has('s1'), true, 'recently read entry s1 must survive eviction');
  assert.equal(store.has('s2'), false, 'oldest untouched entry s2 must be evicted');
  assert.equal(store.has('s31'), true);

  // Writing empty draft + empty quotes deletes the entry.
  store.set('s31', { draft: '', quotes: [] });
  assert.equal(store.has('s31'), false);
  assert.deepEqual(store.get('s31'), { draft: '', quotes: [] });
});

test('F5: SubagentWorkspaceView isolates draft & quotes across session switches and async send completion', async () => {
  const harness = createReactHarness();
  const store = createRpcStore({ actionNonce: 'n1' });
  try {
    store.state.sessions = [
      { sessionId: 'sess_A', backendSessionId: 'native-a', backend: 'claude', status: 'completed', latestRunStatus: 'completed', title: 'Session A', updatedAt: 2 },
      { sessionId: 'sess_B', backendSessionId: 'native-b', backend: 'codex', status: 'completed', latestRunStatus: 'completed', title: 'Session B', updatedAt: 1 }
    ];
    store.state.details.set('sess_A', { session: store.state.sessions[0], runs: [] });
    store.state.details.set('sess_B', { session: store.state.sessions[1], runs: [] });

    let resolveSendA;
    let rejectNextSend = false;
    store.request = async (method, params) => {
      if (method === 'runs.start') {
        if (rejectNextSend) throw new Error('network failed');
        return await new Promise(resolve => {
          resolveSendA = () => resolve({ runId: 'r_new', sessionId: params.sessionId });
        });
      }
      return { ok: true, sessions: store.state.sessions };
    };
    store.loadSessionDetail = async sid => store.state.details.get(sid);
    store.refreshSessions = async () => ({ sessions: store.state.sessions });

    const { SubagentWorkspaceView } = createWorkspaceView({
      UI: harness.UI,
      Widgets: harness.Widgets,
      store,
      adapter: { currentConversationId: () => '' }
    });

    // Render on sess_A and type draft A
    let tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    let textarea = findNodes(tree, n => n.type === 'textarea')[0];
    assert.equal(textarea.props.value, '');
    textarea.props.onChange({ target: { value: 'Draft for A', style: {}, scrollHeight: 40 } });

    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    assert.equal(findNodes(tree, n => n.type === 'textarea')[0].props.value, 'Draft for A');

    // Switch to sess_B via sidebar click -> draft B starts empty
    const rowB = findNodes(tree, n => n.type === 'button' && n.props.className === 'asub-ov-row' && collectText(n).includes('Session B'))[0];
    rowB.props.onClick();
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    textarea = findNodes(tree, n => n.type === 'textarea')[0];
    assert.equal(textarea.props.value, '', 'switching to B must clear composer to B empty draft');
    textarea.props.onChange({ target: { value: 'Draft for B', style: {}, scrollHeight: 40 } });

    // Switch back to sess_A -> Draft for A is restored
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    const rowA = findNodes(tree, n => n.type === 'button' && n.props.className === 'asub-ov-row' && collectText(n).includes('Session A'))[0];
    rowA.props.onClick();
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    assert.equal(findNodes(tree, n => n.type === 'textarea')[0].props.value, 'Draft for A');

    // Failed send must NOT wipe draft A
    rejectNextSend = true;
    textarea = findNodes(tree, n => n.type === 'textarea')[0];
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault() {} });
    await new Promise(r => setTimeout(r, 15));
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    assert.equal(findNodes(tree, n => n.type === 'textarea')[0].props.value, 'Draft for A', 'failed send must preserve draft');

    // Async send on A while user switches to B before A resolves -> A is cleared, B is untouched!
    rejectNextSend = false;
    textarea = findNodes(tree, n => n.type === 'textarea')[0];
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault() {} });
    const rowB2 = findNodes(tree, n => n.type === 'button' && n.props.className === 'asub-ov-row' && collectText(n).includes('Session B'))[0];
    rowB2.props.onClick();
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    assert.equal(findNodes(tree, n => n.type === 'textarea')[0].props.value, 'Draft for B');

    resolveSendA();
    await new Promise(r => setTimeout(r, 15));
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    assert.equal(findNodes(tree, n => n.type === 'textarea')[0].props.value, 'Draft for B', 'resolving A send must NOT wipe B draft');

    const rowA2 = findNodes(tree, n => n.type === 'button' && n.props.className === 'asub-ov-row' && collectText(n).includes('Session A'))[0];
    rowA2.props.onClick();
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 'sess_A', mode: 'fullscreen' });
    assert.equal(findNodes(tree, n => n.type === 'textarea')[0].props.value, '', 'A draft must be cleared once A send resolved');
  } finally {
    harness.dispose();
    store.dispose();
  }
});

// ============================================================================
// F7 — Replace remaining 3 global store.subscribe calls with useStoreSlices
// ============================================================================

test('F7: SubagentsPage, SidebarNavLink, and AuxSubagentTab use useStoreSlices and ignore unrelated background streams', () => {
  const indexSrc = readFileSync(join(REPO_ROOT, 'src', 'ui', 'native', 'index.mjs'), 'utf8');
  const auxSrc = readFileSync(join(REPO_ROOT, 'src', 'ui', 'native', 'components', 'overview-and-aux.mjs'), 'utf8');
  assert.equal(indexSrc.includes('store.subscribe'), false, 'index.mjs must not use global store.subscribe');
  assert.equal(auxSrc.includes('store.subscribe'), false, 'overview-and-aux.mjs must not use global store.subscribe');
  assert.match(indexSrc, /useStoreSlices\(R,\s*store,\s*\['probes',\s*'settings'\]\)/);

  const store = createRpcStore({ actionNonce: 'n_f7' });
  store.state.auxSessionId = 'sess_1';
  store.state.auxSelected = true;
  store.state.sessions = [
    { sessionId: 'sess_1', status: 'running', latestRunId: 'run_1', latestRunStatus: 'running', title: 'S1' },
    { sessionId: 'sess_2', status: 'running', latestRunId: 'run_2', latestRunStatus: 'running', title: 'S2' }
  ];

  const navHarness = createReactHarness();
  const auxHarness = createReactHarness();
  let navWakeups = 0;
  let auxWakeups = 0;
  navHarness.onSyncUpdate(() => { navWakeups += 1; });
  auxHarness.onSyncUpdate(() => { auxWakeups += 1; });

  const { SidebarNavLink } = createHostSurfaces({
    UI: navHarness.UI,
    Widgets: navHarness.Widgets,
    store,
    adapter: { currentConversationId: () => '' },
    SubagentWorkspaceView: 'WS',
    actions: {}
  });
  const { AuxSubagentTab } = createHostSurfaces({
    UI: auxHarness.UI,
    Widgets: auxHarness.Widgets,
    store,
    adapter: { currentConversationId: () => '' },
    SubagentWorkspaceView: 'WS',
    actions: {}
  });

  globalThis.location = { pathname: '/c/123' };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};

  navHarness.render(SidebarNavLink, { container: null });
  auxHarness.render(AuxSubagentTab, { sessionId: 'sess_1' });

  // Background streaming delta on sess_2 must NOT wake SidebarNavLink or AuxSubagentTab (on sess_1)
  store.handlePush({
    kind: 'event',
    runId: 'run_2',
    sessionId: 'sess_2',
    event: { seq: 1, itemId: 'i1', type: 'text_delta', payload: { text: 'streaming...' } }
  });
  store.flush();
  assert.equal(navWakeups, 0, 'SidebarNavLink must ignore background event deltas');
  assert.equal(auxWakeups, 0, 'AuxSubagentTab must ignore other session event deltas');

  // Snapshot updating activeRuns & sessions SHOULD wake both
  store.handlePush({
    kind: 'snapshot',
    revision: 1,
    daemonReady: true,
    activeRuns: 2,
    sessions: store.state.sessions
  });
  assert.equal(navWakeups, 1, 'SidebarNavLink must wake on status/snapshot slice');
  assert.equal(auxWakeups, 1, 'AuxSubagentTab must wake on sessions slice');

  // Status line update on sess_1 wakes AuxSubagentTab (session:sess_1) but NOT SidebarNavLink (status)
  store.handlePush({
    kind: 'event',
    runId: 'run_1',
    sessionId: 'sess_1',
    event: { seq: 2, itemId: 's1', type: 'status_line', payload: { text: 'working', phase: 'running' } }
  });
  store.flush();
  assert.equal(navWakeups, 1, 'SidebarNavLink must not wake on status_line');
  assert.equal(auxWakeups, 2, 'AuxSubagentTab must wake on session:sess_1 slice');

  navHarness.dispose();
  auxHarness.dispose();
  store.dispose();
});

// ============================================================================
// F8.1 — Display p.error on failed tool cards (pure text nodes, zero innerHTML)
// ============================================================================

test('F8.1: failed tool card with payload.error renders error message instead of 无更多详情', () => {
  const harness = createReactHarness();
  const store = createRpcStore({ actionNonce: 'n_f81' });
  try {
    const run = { runId: 'r_err', turn: 1, status: 'failed', promptSummary: 'dispatch' };
    const errEvent = {
      seq: 1,
      itemId: 'dispatch:1',
      type: 'tool_call_update',
      status: 'error',
      payload: {
        toolId: 'dispatch:1',
        name: 'gemini_desktop_dispatch',
        target: '(failed)',
        error: 'Gemini.app sign-in required <script>alert(1)</script>',
        isError: true
      }
    };
    store.state.sessions = [
      { sessionId: 's_err', backend: 'gemini-desktop', status: 'failed', latestRunId: 'r_err', latestRunStatus: 'failed', title: 'Err' }
    ];
    store.state.details.set('s_err', { session: store.state.sessions[0], runs: [run], latestRunEvents: [errEvent] });
    store.state.runEvents.set('r_err', [errEvent]);
    store.loadSessionDetail = async () => store.state.details.get('s_err');

    const { SubagentWorkspaceView } = createWorkspaceView({
      UI: harness.UI,
      Widgets: harness.Widgets,
      store,
      adapter: { currentConversationId: () => '' }
    });

    let tree = harness.render(SubagentWorkspaceView, { initialSessionId: 's_err', mode: 'fullscreen' });
    // Expand the tool group if collapsed, then expand the tool card button
    const groupBtns = findNodes(tree, n => n.type === 'button' && String(n.props.className || '').includes('asub-tg-btn'));
    if (groupBtns[0] && !groupBtns[0].props['aria-expanded']) {
      groupBtns[0].props.onClick();
      tree = harness.render(SubagentWorkspaceView, { initialSessionId: 's_err', mode: 'fullscreen' });
    }
    const toolBtn = findNodes(tree, n => n.type === 'button' && n.props.className === 'asub-tool-btn')[0];
    assert.ok(toolBtn, 'expected failed tool card button');
    toolBtn.props.onClick();
    tree = harness.render(SubagentWorkspaceView, { initialSessionId: 's_err', mode: 'fullscreen' });

    const detail = findNodes(tree, n => n.type === 'div' && n.props.className === 'asub-tool-detail')[0];
    assert.ok(detail, 'expected expanded tool detail');
    const text = collectText(detail);
    assert.ok(text.includes('Gemini.app sign-in required <script>alert(1)</script>'), 'must render p.error verbatim as text');
    assert.equal(text.includes('无更多详情'), false, 'must NOT show 无更多详情 when p.error is present');
    assert.equal(findNodes(detail, n => Boolean(n.props?.dangerouslySetInnerHTML)).length, 0, 'zero dangerouslySetInnerHTML');
  } finally {
    harness.dispose();
    store.dispose();
  }
});

// ============================================================================
// F8.2 — Align isClearableSession with db/worker.mjs:1132-1142
// ============================================================================

test('F8.2: isClearableSession aligns with db/worker.mjs clearFinishedSessions eligibility', () => {
  assert.equal(isClearableSession(null), false);
  assert.equal(isClearableSession(undefined), false);

  for (const status of ['archived', 'queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed']) {
    assert.equal(isClearableSession({ status, latestRunStatus: 'completed' }), false, `status=${status} must not be clearable`);
  }
  for (const latestRunStatus of ['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed']) {
    assert.equal(isClearableSession({ status: 'completed', latestRunStatus }), false, `latestRunStatus=${latestRunStatus} must not be clearable`);
  }

  // Stopped input_required / auth_required sessions without active runs or uncleaned worktrees ARE clearable
  for (const status of ['input_required', 'auth_required']) {
    assert.equal(isClearableSession({ status, latestRunStatus: status }), true, `stopped status=${status} must be clearable`);
    assert.equal(isClearableSession({ status, latestRunStatus: 'completed', worktreePath: '/tmp/wt-1', worktreeStatus: 'cleaned' }), true);
    assert.equal(isClearableSession({ status, latestRunStatus: 'completed', hasActiveRun: true }), false, `status=${status} with active run must not be clearable`);
    assert.equal(isClearableSession({ status, latestRunStatus: 'running' }), false, `status=${status} with running latestRunStatus must not be clearable`);
    assert.equal(isClearableSession({ status, latestRunStatus: status, worktreePath: '/tmp/wt-1', worktreeStatus: 'active' }), false, `status=${status} with uncleaned worktree must not be clearable`);
  }

  // Uncleaned worktree blocks clearing
  for (const worktreeStatus of [undefined, '', 'active', 'applied', 'merged']) {
    assert.equal(
      isClearableSession({ status: 'completed', latestRunStatus: 'completed', worktreePath: '/tmp/wt-1', worktreeStatus }),
      false,
      `worktreeStatus=${worktreeStatus} with non-empty worktreePath must not be clearable`
    );
  }

  // Cleaned / archived worktree or empty/whitespace worktreePath IS clearable
  assert.equal(isClearableSession({ status: 'completed', latestRunStatus: 'completed', worktreePath: '/tmp/wt-1', worktreeStatus: 'cleaned' }), true);
  assert.equal(isClearableSession({ status: 'failed', latestRunStatus: 'failed', worktreePath: '/tmp/wt-1', worktreeStatus: 'archived' }), true);
  // Whitespace-only worktreePath is still non-empty under SQLite COALESCE(worktree_path, '') = ''
  assert.equal(isClearableSession({ status: 'interrupted', latestRunStatus: 'interrupted', worktreePath: '   ' }), false);
  // Any older active run blocks clearing even if latestRunStatus looks terminal
  assert.equal(isClearableSession({ status: 'idle', latestRunStatus: 'completed', hasActiveRun: true }), false);
  assert.equal(isClearableSession({ status: 'completed', latestRunStatus: 'completed' }), true);
});

test('OverviewSubagents omits redundant .asub-ov-attention block while preserving waitingApproval badge and attention pinning', () => {
  const harness = createReactHarness();
  const store = createRpcStore({ actionNonce: 'n_ov_attn' });
  try {
    store.state.sessions = [
      {
        sessionId: 'sess_done',
        conversationId: 'conv_1',
        backend: 'codex',
        status: 'completed',
        latestRunStatus: 'completed',
        title: 'Done Task',
        updatedAt: 500
      },
      {
        sessionId: 'sess_input',
        conversationId: 'conv_1',
        backend: 'gemini-desktop',
        status: 'input_required',
        latestRunStatus: 'input_required',
        latestStatusPhase: 'input_required',
        title: 'Input Task',
        updatedAt: 200
      },
      {
        sessionId: 'sess_auth',
        conversationId: 'conv_1',
        backend: 'gemini-desktop',
        status: 'auth_required',
        latestRunStatus: 'auth_required',
        latestStatusPhase: 'auth_required',
        title: 'Auth Task',
        updatedAt: 100
      },
      {
        sessionId: 'sess_wait',
        conversationId: 'conv_1',
        backend: 'claude',
        status: 'running',
        latestRunId: 'run_wait',
        latestRunStatus: 'running',
        latestStatusPhase: 'waiting_approval',
        latestStatusLine: '等待命令审批',
        title: 'Approval Task',
        updatedAt: 300
      }
    ];

    const { OverviewSubagents } = createHostSurfaces({
      UI: harness.UI,
      Widgets: harness.Widgets,
      store,
      adapter: { currentConversationId: () => 'conv_1' },
      SubagentWorkspaceView: 'WS',
      actions: { openInAuxPane: () => {} }
    });

    const tree = harness.render(OverviewSubagents, {});
    const attentionBlocks = findNodes(tree, n => String(n.props?.className || '').includes('asub-ov-attention'));
    assert.equal(attentionBlocks.length, 0, 'OverviewSubagents must not render redundant .asub-ov-attention blocks');

    const approvalBadges = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-ov-waiting-approval');
    assert.equal(approvalBadges.length, 1, 'waiting_approval badge must be preserved');
    assert.ok(collectText(approvalBadges[0]).includes('待审批'));

    const rowButtons = findNodes(tree, n => n.type === 'button' && n.props?.className === 'asub-ov-row');
    const rowTitles = rowButtons.map(btn => collectText(findNodes(btn, n => n.props?.className === 'asub-ov-row-title')[0]));
    assert.deepEqual(
      rowTitles,
      ['Approval Task', 'Done Task', 'Input Task', 'Auth Task'],
      'active approvals remain pinned ahead of stopped rows sorted by recency'
    );

    const inputRow = rowButtons.find(btn => collectText(btn).includes('Input Task'));
    const authRow = rowButtons.find(btn => collectText(btn).includes('Auth Task'));
    assert.ok(String(inputRow?.props?.title || '').includes('需要输入'), 'input_required tooltip should include 需要输入');
    assert.ok(String(authRow?.props?.title || '').includes('需要登录'), 'auth_required tooltip should include 需要登录');
  } finally {
    harness.dispose();
    store.dispose();
  }
});
