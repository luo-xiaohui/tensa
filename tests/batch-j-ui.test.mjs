import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { createRoot } from 'react-dom/client';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { buildRunDiagnostics, createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore, mergeEventLists, reassembleDeltaEvent } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import {
  canAllowWebSearch,
  effortOptionsForModel,
  modelOptionsForBackend,
  recentCwdsFromSessions
} from '../src/ui/web/dispatch-form.mjs';
import {
  _resetPanelStateForTest,
  applyHostBindingHint,
  computePollDelay,
  sessionChangeSignature,
  subscribe as subscribePanel,
  syncRunsWithLimit
} from '../src/ui/web/panel.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const h = React.createElement;

function createMiniDom() {
  class MiniNode {
    constructor(nodeType, nodeName, ownerDocument) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (!before) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(before);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  }

  class MiniText extends MiniNode {
    constructor(text, ownerDocument) {
      super(3, '#text', ownerDocument);
      this.nodeValue = String(text);
    }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v); }
  }

  class MiniComment extends MiniNode {
    constructor(data, ownerDocument) {
      super(8, '#comment', ownerDocument);
      this.nodeValue = String(data);
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, ownerDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
      super(1, String(tagName).toUpperCase(), ownerDocument);
      this.tagName = this.nodeName;
      this.localName = String(tagName).toLowerCase();
      this.namespaceURI = namespaceURI;
      this._attrs = new Map();
      this._listeners = new Map();
      this.style = {
        setProperty: (k, v) => { this.style[k] = v; },
        removeProperty: k => { delete this.style[k]; }
      };
      this.dataset = {};
      this.disabled = false;
      this.value = '';
    }
    get className() { return this._attrs.get('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get options() {
      const out = [];
      const walk = n => {
        for (const c of n.childNodes || []) {
          if (c.nodeType === 1) {
            if (c.localName === 'option') out.push(c);
            else walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    get textContent() { return this.childNodes.map(c => c.textContent || '').join(''); }
    set textContent(v) {
      for (const c of [...this.childNodes]) this.removeChild(c);
      if (v !== '' && v != null) this.appendChild(new MiniText(v, this.ownerDocument));
    }
    setAttribute(name, value) {
      const val = String(value);
      this._attrs.set(name, val);
      if (name === 'disabled') this.disabled = true;
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    setAttributeNS(_ns, name, value) { this.setAttribute(name, value); }
    getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; }
    hasAttribute(name) { return this._attrs.has(name); }
    removeAttribute(name) {
      this._attrs.delete(name);
      if (name === 'disabled') this.disabled = false;
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      let list = this._listeners.get(type);
      if (!list) { list = []; this._listeners.set(type, list); }
      list.push({ fn, capture });
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(type, list.filter(l => l.fn !== fn || l.capture !== capture));
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      const chain = [];
      let cur = this;
      while (cur) { chain.push(cur); cur = cur.parentNode; }
      for (let i = chain.length - 1; i >= 0; i--) {
        const node = chain[i];
        event.currentTarget = node;
        for (const l of node._listeners?.get(event.type) || []) {
          if (l.capture) l.fn.call(node, event);
        }
      }
      if (event.bubbles !== false) {
        for (let i = 0; i < chain.length; i++) {
          const node = chain[i];
          event.currentTarget = node;
          for (const l of node._listeners?.get(event.type) || []) {
            if (!l.capture) l.fn.call(node, event);
          }
        }
      }
      return !event.defaultPrevented;
    }
    click() {
      const ev = {
        type: 'click',
        bubbles: true,
        cancelable: true,
        button: 0,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
        stopImmediatePropagation() {}
      };
      this.dispatchEvent(ev);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    blur() {
      if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const c of node.childNodes || []) {
          if (c.nodeType === 1) {
            if (matchesSimpleSelector(c, selector)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (selector === '[role="menuitem"]:not([disabled])') {
      return el.getAttribute('role') === 'menuitem' && !el.disabled && !el.hasAttribute('disabled');
    }
    if (selector.startsWith('[data-testid="') && selector.endsWith('"]')) {
      return el.getAttribute('data-testid') === selector.slice(14, -2);
    }
    if (selector.startsWith('.')) {
      return el.className.split(/\s+/).includes(selector.slice(1));
    }
    return el.localName === selector.toLowerCase();
  }

  const doc = new MiniNode(9, '#document', null);
  doc.ownerDocument = doc;
  doc._listeners = new Map();
  doc.addEventListener = MiniElement.prototype.addEventListener;
  doc.removeEventListener = MiniElement.prototype.removeEventListener;
  doc.dispatchEvent = MiniElement.prototype.dispatchEvent;
  doc.querySelectorAll = MiniElement.prototype.querySelectorAll;
  doc.querySelector = MiniElement.prototype.querySelector;
  doc.createElement = tag => new MiniElement(tag, doc);
  doc.createElementNS = (ns, tag) => new MiniElement(tag, doc, ns);
  doc.createTextNode = text => new MiniText(text, doc);
  doc.createComment = data => new MiniComment(data, doc);
  doc.createEvent = () => ({
    initEvent(type, bubbles, cancelable) {
      this.type = type;
      this.bubbles = bubbles;
      this.cancelable = cancelable;
    }
  });
  const html = doc.createElement('html');
  const head = doc.createElement('head');
  const body = doc.createElement('body');
  html.appendChild(head);
  html.appendChild(body);
  doc.appendChild(html);
  doc.documentElement = html;
  doc.head = head;
  doc.body = body;
  doc.activeElement = body;
  class MiniIFrameElement extends MiniElement {}
  const winListeners = new Map();
  doc.defaultView = {
    document: doc,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    Element: MiniElement,
    Node: MiniNode,
    addEventListener(type, fn) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
      return !ev.defaultPrevented;
    },
    innerWidth: 1024,
    innerHeight: 768
  };
  const origDocDispatch = doc.dispatchEvent.bind(doc);
  doc.dispatchEvent = ev => {
    origDocDispatch(ev);
    if (ev.bubbles !== false) doc.defaultView.dispatchEvent(ev);
    return !ev.defaultPrevented;
  };
  return { doc, body, win: doc.defaultView };
}

function withMiniDom(fn) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval
  };
  const timers = new Set();
  const intervals = new Set();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = origSetTimeout(() => { timers.delete(id); cb(...args); }, ms);
    timers.add(id);
    return id;
  };
  globalThis.clearTimeout = id => { timers.delete(id); origClearTimeout(id); };
  globalThis.setInterval = (cb, ms, ...args) => {
    const id = origSetInterval(cb, ms, ...args);
    intervals.add(id);
    return id;
  };
  globalThis.clearInterval = id => { intervals.delete(id); origClearInterval(id); };

  const env = createMiniDom();
  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.Node = env.win.Node;
  globalThis.Element = env.win.Element;
  globalThis.HTMLElement = env.win.HTMLElement;
  globalThis.HTMLIFrameElement = env.win.HTMLIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return Promise.resolve().then(() => fn(env)).finally(() => {
    for (const id of timers) origClearTimeout(id);
    for (const id of intervals) origClearInterval(id);
    timers.clear();
    intervals.clear();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
}

function keyEvent(key, extra = {}) {
  return {
    type: 'keydown',
    key,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...extra
  };
}

// ---------------------------------------------------------------------------
// 1. P1-1: rpc-store delta frame reassembly & gap self-healing + capabilities
// ---------------------------------------------------------------------------
test('a higher usage_summary sequence cannot skip missing streamed text during gap recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const store = createRpcStore({
    actionNonce: 'gap',
    transport: wire => calls.push(JSON.parse(wire))
  });
  t.after(() => store.dispose());
  const push = event => store.handlePush({ kind: 'event', runId: 'r', event });
  const text = { seq: 1, itemId: 'msg', type: 'text_delta' };
  push({ ...text, updatedSeq: 1, payload: { text: 'A' } });
  // Drop B. Both following deltas depend on it.
  push({ ...text, updatedSeq: 3, payload: { _offset: 2, _delta: 'C' } });
  push({ ...text, updatedSeq: 4, payload: { _offset: 3, _delta: 'D' } });
  const usage = { seq: 5, updatedSeq: 5, itemId: 'usage_summary', type: 'usage_update', payload: { tokens: 12 } };
  push(usage);
  t.mock.timers.tick(100);
  const requests = calls.filter(c => c.method === 'runs.events');
  assert.equal(requests.length, 1);
  const [req] = requests;
  const poll = store.syncRunEvents('r');
  assert.equal(calls.filter(c => c.method === 'runs.events').length, 1, 'poll shares the pending full reload');
  const full = { ...text, updatedSeq: 4, payload: { text: 'ABCD' } };
  store.receive(req.id, { events: [full].filter(e => e.updatedSeq > req.params.sinceSeq) });
  await poll;
  assert.deepEqual(store.state.runEvents.get('r'), [full, usage]);
});

test('gaps during an in-flight sync or reload coalesce into one subsequent full reload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const store = createRpcStore({
    actionNonce: 'pending',
    transport: wire => calls.push(JSON.parse(wire))
  });
  t.after(() => store.dispose());
  const item = { seq: 1, itemId: 'thought', type: 'thinking_delta' };
  const push = (updatedSeq, payload) => store.handlePush({
    kind: 'event', runId: 'r', event: { ...item, updatedSeq, payload }
  });
  push(1, { text: 'A' });
  const sync = store.syncRunEvents('r');
  for (const seq of [3, 5]) {
    push(seq, { _offset: seq - 1, _delta: 'x' });
    push(seq + 1, { _offset: seq, _delta: 'y' });
    const pending = calls.at(-1);
    t.mock.timers.tick(100);
    assert.equal(calls.at(-1), pending);
    store.receive(pending.id, { events: [] });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  await sync;
  assert.deepEqual(calls.map(c => c.params.sinceSeq), [1, 0, 0]);
  store.receive(calls.at(-1).id, { events: [{ ...item, updatedSeq: 6, payload: { text: 'ABCDxy' } }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.state.runEvents.get('r')[0].payload.text, 'ABCDxy');
});

test('terminal run_status clears running text and rejects late status lines and snapshots', t => {
  const store = createRpcStore({ actionNonce: 'terminal', transport: () => {} });
  t.after(() => store.dispose());
  const row = { sessionId: 's', latestRunId: 'r', latestRunStatus: 'running',
    latestStatusPhase: 'running', latestStatusLine: '正在生成回复…' };
  const snapshot = () => store.handlePush({ kind: 'snapshot', sessions: [row] });
  const line = (updatedSeq, phase, text) => store.handlePush({
    kind: 'event', runId: 'r', sessionId: 's',
    event: { seq: 1, updatedSeq, itemId: 'status_line', type: 'status_line', payload: { phase, text } }
  });
  snapshot();
  store.handlePush({ kind: 'run_status', runId: 'r', sessionId: 's', status: 'completed' });
  assert.notEqual(store.state.sessions[0].latestStatusLine, row.latestStatusLine);
  line(2, 'done', '生成完成');
  line(3, 'running', row.latestStatusLine);
  assert.equal(store.state.sessions[0].latestStatusLine, '生成完成');
  assert.equal(store.state.runEvents.get('r')[0].payload.phase, 'done');
  snapshot();
  assert.equal(store.state.sessions[0].latestRunStatus, 'completed');
  assert.equal(store.state.sessions[0].latestStatusPhase, 'done');
  assert.equal(store.state.sessions[0].latestStatusLine, '生成完成');
});

test('J3-1: rpc-store reassembles matching _delta/_offset frames, discards mismatched deltas and triggers a full reload', async () => {
  const calls = [];
  let store;
  store = createRpcStore({
    actionNonce: 'nonce-j3',
    transport: wire => {
      const req = JSON.parse(wire);
      calls.push(req);
      if (req.method === 'runs.events') {
        queueMicrotask(() => store.receive(req.id, {
          events: [
            { seq: 1, updatedSeq: 4, itemId: 'msg-1', kind: 'text', payload: { text: 'Hello World!!!' } }
          ]
        }));
      } else if (req.method === 'sessions.list') {
        queueMicrotask(() => store.receive(req.id, {
          sessions: [],
          revision: 1,
          capabilities: { deltaStreaming: true, webSearch: true }
        }));
      } else if (req.method === 'panel.preferences') {
        queueMicrotask(() => store.receive(req.id, {
          capabilities: { deltaStreaming: true, isolatedSlots: true }
        }));
      }
    }
  });

  // Base full frame
  store.handlePush({
    kind: 'event',
    runId: 'run-1',
    sessionId: 'sess-1',
    event: { seq: 1, updatedSeq: 1, itemId: 'msg-1', kind: 'text', payload: { text: 'Hello' } }
  });
  // Valid delta frame at offset 5
  store.handlePush({
    kind: 'event',
    runId: 'run-1',
    sessionId: 'sess-1',
    event: { seq: 1, updatedSeq: 2, itemId: 'msg-1', kind: 'text', payload: { _delta: ' World', _offset: 5 } }
  });

  const listAfterGood = store.state.runEvents.get('run-1');
  assert.equal(listAfterGood.length, 1);
  assert.equal(listAfterGood[0].payload.text, 'Hello World');
  assert.equal('_delta' in listAfterGood[0].payload, false, 'must strip _delta');
  assert.equal('_offset' in listAfterGood[0].payload, false, 'must strip _offset');

  // Mismatched offset (gap: expected 11, got 20) -> must NOT corrupt text, must trigger debounced reload
  store.handlePush({
    kind: 'event',
    runId: 'run-1',
    sessionId: 'sess-1',
    event: { seq: 1, updatedSeq: 3, itemId: 'msg-1', kind: 'text', payload: { _delta: ' CORRUPT', _offset: 20 } }
  });
  assert.equal(store.state.runEvents.get('run-1')[0].payload.text, 'Hello World', 'mismatched delta must be discarded');

  // Wait for debounced reload to fire and heal the text
  await new Promise(r => setTimeout(r, 130));
  assert.ok(calls.some(c => c.method === 'runs.events' && c.params.runId === 'run-1'), 'gap must trigger runs.events catch-up');
  assert.equal(store.state.runEvents.get('run-1')[0].payload.text, 'Hello World!!!', 'full catch-up restores complete text');

  // Pure helper reassembleDeltaEvent + mergeEventLists
  const ok = reassembleDeltaEvent({ payload: { text: 'abc' } }, { seq: 1, updatedSeq: 2, itemId: 'x', payload: { _delta: 'def', _offset: 3 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.event.payload.text, 'abcdef');
  assert.equal(ok.event.payload._delta, undefined);

  const merged = mergeEventLists(
    [{ seq: 1, updatedSeq: 1, itemId: 'x', payload: { text: 'abc' } }],
    [
      { seq: 1, updatedSeq: 2, itemId: 'x', payload: { _delta: 'def', _offset: 3 } },
      { seq: 1, updatedSeq: 3, itemId: 'x', payload: { _delta: 'BAD', _offset: 99 } }
    ]
  );
  assert.equal(merged[0].payload.text, 'abcdef');

  // Capabilities capture from sessions.list & panel.preferences
  await store.refreshSessions();
  assert.deepEqual(store.state.capabilities, { deltaStreaming: true, webSearch: true });
  await store.request('panel.preferences', {});
  assert.deepEqual(store.state.capabilities, { deltaStreaming: true, isolatedSlots: true });

  store.dispose();
});

// ---------------------------------------------------------------------------
// 2. P1-2: MCP Apps protocol & adaptive polling
// ---------------------------------------------------------------------------
test('J3-2: panel.mjs adaptive polling, detailRevision signature, concurrency limit, onteardown & visibilitychange', async () => {
  // Signature includes detailRevision, latestStatusPhase, worktreeStatus
  const base = { latestRunId: 'r1', latestRunStatus: 'running', status: 'running', detailRevision: 1, latestStatusPhase: 'thinking', worktreeStatus: 'active' };
  assert.notEqual(sessionChangeSignature(base), sessionChangeSignature({ ...base, detailRevision: 2 }));
  assert.notEqual(sessionChangeSignature(base), sessionChangeSignature({ ...base, latestStatusPhase: 'waiting_approval' }));
  assert.notEqual(sessionChangeSignature(base), sessionChangeSignature({ ...base, worktreeStatus: 'applied' }));

  // Adaptive polling intervals
  const details = new Map([['s1', {}]]);
  assert.equal(computePollDelay({
    sessions: [{ sessionId: 's1', latestRunStatus: 'running', status: 'running' }],
    details,
    activeSessionId: 's1'
  }), 2000, 'active expanded session polls every 2000ms');

  assert.equal(computePollDelay({
    sessions: [{ sessionId: 's2', latestRunStatus: 'running', status: 'running' }],
    details: new Map(),
    activeSessionId: 's1'
  }), 5000, 'background active session polls every 5000ms');

  assert.equal(computePollDelay({
    sessions: [{ sessionId: 's1', latestRunStatus: 'completed', status: 'completed' }],
    details,
    activeSessionId: 's1'
  }), 18000, 'all idle sessions poll every 18000ms');

  assert.equal(computePollDelay({ consecutiveFailures: 1 }), 5000);
  assert.equal(computePollDelay({ consecutiveFailures: 2 }), 10000);
  assert.equal(computePollDelay({ consecutiveFailures: 3 }), 20000);
  assert.equal(computePollDelay({ consecutiveFailures: 4 }), 30000);
  assert.equal(computePollDelay({ consecutiveFailures: 10 }), 30000, 'backoff capped at 30000ms');

  // Concurrency limit <= 2 and preserves priority order
  let inFlight = 0;
  let maxSeen = 0;
  const order = [];
  await syncRunsWithLimit(['priority-run', 'r2', 'r3', 'r4'], async id => {
    order.push(id);
    inFlight += 1;
    if (inFlight > maxSeen) maxSeen = inFlight;
    await new Promise(r => setTimeout(r, 15));
    inFlight -= 1;
  }, 2);
  assert.equal(order[0], 'priority-run');
  assert.ok(maxSeen <= 2, `expected concurrency <= 2, got ${maxSeen}`);

  // Structural verification of panel.mjs protocol handlers
  const panelSrc = readFileSync(join(REPO_ROOT, 'src/ui/web/panel.mjs'), 'utf8');
  assert.match(panelSrc, /(?:app|hostApp)\.onteardown\s*=\s*async/);
  assert.match(panelSrc, /addEventListener\(['"]visibilitychange['"]/);
  assert.match(panelSrc, /removeEventListener\(['"]visibilitychange['"]/);
  assert.doesNotMatch(panelSrc, /setInterval\(/, 'fixed setInterval must be replaced with recursive setTimeout');
  assert.match(panelSrc, /mode\s*===\s*['"]fullscreen['"]/);
});

test('"conversation unknown" is no answer while the tool result is still on its way', () => {
  _resetPanelStateForTest();
  assert.equal(applyHostBindingHint({ hostKind: 'claude', hostConversationId: '', bound: false }).ready, false);
  assert.deepEqual(applyHostBindingHint({ hostKind: 'claude', hostConversationId: 'c1', bound: true }),
    { hostKind: 'claude', hostConversationId: 'c1', bound: true, ready: true });
  _resetPanelStateForTest();
});

test('the panel reads its first list while the host still hides it, and then waits until it is shown', async t => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const page = Object.assign(new EventTarget(), { hidden: true });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
  _resetPanelStateForTest();
  applyHostBindingHint({ hostKind: 'claude', hostConversationId: 'c1', bound: true });
  let lists = 0, ready = 0;
  const store = {
    state: { sessions: [], details: new Map() },
    refreshSessions: async () => { lists += 1; return { partial: lists === 2 }; }
  };
  const stop = subscribePanel({ onReady: () => { ready += 1; }, onStateChange() {}, onDisplay() {}, onListAccess() {} }, store);
  t.after(() => {
    stop();
    _resetPanelStateForTest();
    if (before) Object.defineProperty(globalThis, 'document', before); else delete globalThis.document;
  });
  const settle = () => new Promise(r => setTimeout(r, 5));
  await settle();
  assert.deepEqual([lists, ready], [1, 1]);
  page.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(lists, 1, 'a hidden panel does not keep asking');
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(lists, 2, 'and is refreshed when it is shown');
  await new Promise(r => setTimeout(r, 90));
  assert.equal(lists, 3, 'a list that may lack older sessions is completed at once, and only once');
});

// ---------------------------------------------------------------------------
// 3. P1-3: Web / MCP Apps dispatch form & auth_error reconnect banner
// ---------------------------------------------------------------------------
test('J3-3: dynamic modelCatalog/effort options, worktree/allowWebSearch flags, embedded form & auth_error banner', () => {
  const customCatalog = {
    claude: { models: [{ id: 'claude-sonnet-x', label: 'Sonnet X', efforts: ['low', 'high'] }] },
    codex: { models: [{ id: 'gpt-5.4-codex', label: 'GPT 5.4', efforts: ['medium', 'high'] }] }
  };
  const claudeModels = modelOptionsForBackend(customCatalog, 'claude');
  assert.deepEqual(claudeModels.map(m => m.id), ['claude-sonnet-x']);
  assert.deepEqual(effortOptionsForModel(customCatalog, 'claude', 'claude-sonnet-x'), ['low', 'high']);

  // Fallback to static MODEL_CATALOG for backends absent from live catalog
  const agyModels = modelOptionsForBackend(customCatalog, 'agy');
  assert.ok(agyModels.length > 0, 'falls back to static MODEL_CATALOG');

  // allowWebSearch gating
  assert.equal(canAllowWebSearch('claude', 'read-only'), true);
  assert.equal(canAllowWebSearch('codex', 'read-only'), true);
  assert.equal(canAllowWebSearch('agy', 'read-only'), true);
  assert.equal(canAllowWebSearch('gemini-desktop', 'read-only'), false);
  assert.equal(canAllowWebSearch('claude', 'workspace-exec'), false);
  assert.equal(canAllowWebSearch('codex', 'workspace-exec'), false);

  // Recent cwd deduplication
  assert.deepEqual(
    recentCwdsFromSessions([{ cwd: '/a/b' }, { cwd: '/a/b' }, { cwd: '' }, { cwd: '/c/d' }]),
    ['/a/b', '/c/d']
  );

  // shared new-run-dialog & main.mjs structural checks
  const mainSrc = readFileSync(join(REPO_ROOT, 'src/ui/web/main.mjs'), 'utf8');
  const dialogSrc = readFileSync(join(REPO_ROOT, 'src/ui/shared/new-run-dialog.mjs'), 'utf8');
  assert.doesNotMatch(mainSrc, /id:'agy-models'/, 'hardcoded single-option agy-models must be removed');
  assert.match(mainSrc, /NewRunDialog/);
  assert.match(dialogSrc, /name:\s*'worktree'/);
  assert.match(dialogSrc, /name:\s*'allowWebSearch'/);
  assert.match(mainSrc, /renderHome:canStart&&\(!embedded\|\|creating\)\?/);
  assert.match(dialogSrc, /pickDirectory && h\('button'/);
  assert.match(mainSrc, /agysub-auth-banner/);
  assert.match(mainSrc, /resolveOpenCommand\(\)/);
});

// ---------------------------------------------------------------------------
// 4. P1-4: Isolated slots visibility & "运行诊断" card
// ---------------------------------------------------------------------------
test('J3-4: isolated slots notice in Overview & Settings jumps to session without auto-archiving', async () => {
  await withMiniDom(async ({ body }) => {
    const rpcCalls = [];
    const opened = [];
    let store;
    store = createRpcStore({
      actionNonce: 'nonce-iso',
      transport: wire => {
        const req = JSON.parse(wire);
        rpcCalls.push(req.method);
        if (req.method === 'status.get') {
          queueMicrotask(() => store.receive(req.id, store.state.status));
        } else if (req.method === 'settings.get') {
          queueMicrotask(() => store.receive(req.id, { settings: { version: 1, global: {}, platforms: {} } }));
        } else if (req.method === 'probes.get') {
          queueMicrotask(() => store.receive(req.id, { probes: {} }));
        } else {
          queueMicrotask(() => store.receive(req.id, { ok: true }));
        }
      }
    });
    store.state.sessions = [
      { sessionId: 'sess-iso', title: '卡死任务', backend: 'codex', status: 'cancel_unconfirmed', latestRunStatus: 'cancel_unconfirmed', conversationId: 'conv-1', updatedAt: Date.now() }
    ];
    store.state.status = {
      pid: 1234,
      slots: {
        max: 4,
        held: 1,
        byBackend: { codex: 1 },
        isolated: [{ runId: 'run-iso', sessionId: 'sess-iso', backend: 'codex', since: Date.now() - 5000, reason: 'cancel_unconfirmed' }]
      }
    };
    const UI = createUiKit({ React });
    const Widgets = createSharedWidgets(UI);
    const adapter = {
      currentConversationId: () => 'conv-1',
      openSession: sid => opened.push(['settings', sid])
    };
    const actions = {
      openInAuxPane: (sid, meta) => opened.push(['overview', sid, meta]),
      activateAuxTab() {},
      closeAuxPane() {},
      getAuxWidth: () => 400,
      setAuxWidth() {}
    };

    const { OverviewSubagents } = createHostSurfaces({ UI, Widgets, store, adapter, actions });
    const { SettingsView } = createSettingsView({ UI, store, adapter });

    const rootEl = body.ownerDocument.createElement('div');
    body.appendChild(rootEl);
    const root = createRoot(rootEl);
    await React.act(async () => {
      root.render(h('div', null, h(OverviewSubagents), h(SettingsView)));
    });

    const ovNotice = rootEl.querySelector('[data-testid="agysub-isolated-slots-notice"]');
    assert.ok(ovNotice, 'Overview renders isolated slots notice');
    assert.match(ovNotice.textContent, /1 个后台任务停止未响应/);

    const ovJump = rootEl.querySelector('[data-testid="agysub-isolated-jump"]');
    await React.act(async () => { ovJump.click(); });
    assert.equal(opened[0][0], 'overview');
    assert.equal(opened[0][1], 'sess-iso');

    const settingsNotice = rootEl.querySelector('[data-testid="agysub-settings-isolated-slots"]');
    assert.ok(settingsNotice, 'Settings daemon strip renders isolated slots notice');
    const settingsJump = rootEl.querySelector('[data-testid="agysub-settings-isolated-jump"]');
    await React.act(async () => { settingsJump.click(); });
    assert.deepEqual(opened[1], ['settings', 'sess-iso']);

    assert.equal(rpcCalls.some(m => m.includes('archive') || m.includes('delete')), false, 'must NEVER auto-archive or auto-clean isolated slots');

    await React.act(async () => { root.unmount(); });
    store.dispose();
  });
});

test('J3-4 & J3-5: Workspace docked ⋯ menu opens 运行诊断 card, supports Arrow/Home/End/Escape focus, and copies redacted diagnostics', async () => {
  await withMiniDom(async ({ doc, body }) => {
    const copied = [];
    let store;
    store = createRpcStore({
      actionNonce: 'nonce-ws',
      transport: wire => {
        const req = JSON.parse(wire);
        if (req.method === 'clipboard.copy') {
          copied.push(req.params.text);
          queueMicrotask(() => store.receive(req.id, { ok: true }));
        } else if (req.method === 'sessions.detail') {
          queueMicrotask(() => store.receive(req.id, {
            session: store.state.sessions[0],
            runs: [{
              runId: 'run-diag-1',
              turn: 1,
              status: 'completed',
              statusPhase: 'completed',
              model: 'claude-sonnet-4-6',
              allowWebSearch: true,
              usage: { inputTokens: 1000, cacheReadTokens: 600 }
            }],
            latestRunEvents: []
          }));
        } else {
          queueMicrotask(() => store.receive(req.id, { ok: true }));
        }
      }
    });
    store.state.sessions = [
      { sessionId: 'sess-diag-1', title: '诊断测试', backend: 'claude', model: 'claude-sonnet-4-6', status: 'completed', latestRunId: 'run-diag-1', latestRunStatus: 'completed', conversationId: 'conv-1', updatedAt: Date.now() },
      { sessionId: 'sess-diag-2', title: '另一会话', backend: 'codex', status: 'completed', latestRunId: 'run-diag-2', latestRunStatus: 'completed', conversationId: 'conv-1', updatedAt: Date.now() - 1000 }
    ];
    store.state.status = {
      slots: { isolated: [{ runId: 'run-diag-1', sessionId: 'sess-diag-1', backend: 'claude' }] }
    };

    const diagObj = buildRunDiagnostics({
      session: store.state.sessions[0],
      latestRun: { runId: 'run-diag-1', status: 'completed', model: 'claude-sonnet-4-6', allowWebSearch: true, usage: { inputTokens: 1000, cacheReadTokens: 600 } },
      status: store.state.status,
      liveIdleMs: 3200
    });
    assert.equal(diagObj.cacheProvenance, '精确报告');
    assert.equal(diagObj.allowWebSearch, '已允许');
    // Also reads from persisted session.startFingerprint.allowWebSearch when top-level field is absent
    const diagFromFp = buildRunDiagnostics({
      session: { sessionId: 'sess-fp-1', backend: 'codex', model: 'gpt-6.3-astra', startFingerprint: { allowWebSearch: true } },
      latestRun: { runId: 'run-fp-1', status: 'completed' },
      status: {},
      capabilities: {}
    });
    assert.equal(diagFromFp.allowWebSearch, '已允许');
    assert.equal(diagObj.holdingIsolatedSlot, true);

    const UI = createUiKit({ React });
    const Widgets = createSharedWidgets(UI);
    const adapter = { currentConversationId: () => 'conv-1' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });

    const rootEl = doc.createElement('div');
    body.appendChild(rootEl);
    const root = createRoot(rootEl);
    await React.act(async () => {
      root.render(h(SubagentWorkspaceView, { mode: 'docked', initialSessionId: 'sess-diag-1', conversationId: 'conv-1' }));
    });

    const moreBtn = rootEl.querySelector('[data-testid="agysub-ws-more"]');
    assert.ok(moreBtn, 'docked ⋯ button exists');
    await React.act(async () => { moreBtn.click(); });

    const menu = rootEl.querySelector('[data-testid="agysub-ws-more-menu"]');
    assert.ok(menu, '⋯ menu opens');

    // Keyboard navigation: ArrowDown -> End -> Home -> Escape restores focus to ⋯ button
    const items = menu.querySelectorAll('[role="menuitem"]:not([disabled])');
    assert.ok(items.length >= 2, 'menu has multiple enabled menuitems');
    await React.act(async () => { doc.dispatchEvent(keyEvent('ArrowDown')); });
    assert.equal(doc.activeElement, items[0]);
    await React.act(async () => { doc.dispatchEvent(keyEvent('ArrowDown')); });
    assert.equal(doc.activeElement, items[1]);
    await React.act(async () => { doc.dispatchEvent(keyEvent('End')); });
    assert.equal(doc.activeElement, items[items.length - 1]);
    await React.act(async () => { doc.dispatchEvent(keyEvent('Home')); });
    assert.equal(doc.activeElement, items[0]);
    await React.act(async () => { doc.dispatchEvent(keyEvent('Escape')); });
    assert.equal(rootEl.querySelector('[data-testid="agysub-ws-more-menu"]'), null, 'Escape closes menu');
    assert.equal(doc.activeElement, moreBtn, 'Escape restores focus to ⋯ trigger');

    // Re-open menu and click 运行诊断
    await React.act(async () => { moreBtn.click(); });
    const diagBtn = rootEl.querySelector('[data-testid="agysub-ws-more-diagnostics"]');
    assert.ok(diagBtn, '运行诊断 menuitem exists');
    await React.act(async () => { diagBtn.click(); });

    const card = rootEl.querySelector('[data-testid="agysub-ws-diagnostics-card"]');
    assert.ok(card, 'diagnostics card renders');
    assert.match(card.textContent, /Claude/);
    assert.match(card.textContent, /精确报告/);
    assert.match(card.textContent, /并发名额状态正占用并发名额（需手动清理）/);

    // Copy redacted diagnostics
    const copyBtn = rootEl.querySelector('[data-testid="agysub-ws-diag-copy"]');
    await React.act(async () => { copyBtn.click(); });
    assert.equal(copied.length, 1);
    assert.match(copied[0], /\[Tensa 运行诊断\]/);
    assert.match(copied[0], /isolatedSlot: 是（停止未响应，正占用并发名额）/);

    await React.act(async () => { root.unmount(); });
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// 5. P1-8: ⌘K / '/' search shortcut (with IME guard) & backend dot aria-label
// ---------------------------------------------------------------------------
test('J3-5: ⌘K and non-input "/" focus session search box while respecting IME composition', async () => {
  await withMiniDom(async ({ doc, body }) => {
    const store = createRpcStore({
      actionNonce: 'nonce-kb',
      transport: wire => {
        const req = JSON.parse(wire);
        queueMicrotask(() => store.receive(req.id, { ok: true, sessions: [] }));
      }
    });
    store.state.sessions = [
      { sessionId: 's1', title: 'Alpha', backend: 'agy', status: 'completed', updatedAt: Date.now() }
    ];
    const UI = createUiKit({ React });
    const Widgets = createSharedWidgets(UI);
    const adapter = { currentConversationId: () => '' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });

    const rootEl = doc.createElement('div');
    body.appendChild(rootEl);
    const root = createRoot(rootEl);
    await React.act(async () => {
      root.render(h(SubagentWorkspaceView, { mode: 'fullscreen', initialSessionId: 's1' }));
    });

    const searchInput = rootEl.querySelector('.asub-search-input');
    assert.ok(searchInput, 'search input exists in fullscreen sidebar');

    // IME composing must be ignored
    doc.activeElement = body;
    await React.act(async () => {
      doc.dispatchEvent(keyEvent('k', { metaKey: true, isComposing: true }));
      await new Promise(r => setTimeout(r, 10));
    });
    assert.notEqual(doc.activeElement, searchInput, 'IME composition must not hijack ⌘K');

    // Non-input '/' focuses search
    await React.act(async () => {
      doc.dispatchEvent(keyEvent('/', { target: body }));
      await new Promise(r => setTimeout(r, 10));
    });
    assert.equal(doc.activeElement, searchInput, '"/" focuses search input');

    // '/' inside textarea must NOT hijack focus
    const ta = doc.createElement('textarea');
    doc.activeElement = ta;
    await React.act(async () => {
      doc.dispatchEvent(keyEvent('/', { target: ta }));
      await new Promise(r => setTimeout(r, 10));
    });
    assert.equal(doc.activeElement, ta, '"/" inside textarea is ignored');

    // ⌘K focuses search even from textarea
    await React.act(async () => {
      doc.dispatchEvent(keyEvent('k', { metaKey: true, target: ta }));
      await new Promise(r => setTimeout(r, 10));
    });
    assert.equal(doc.activeElement, searchInput, '⌘K focuses search input');

    await React.act(async () => { root.unmount(); });
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// 6. P1-8 CSS & Product Redlines
// ---------------------------------------------------------------------------
test('J3-6: styles.mjs includes .asub-turn content-visibility and 420px container query; all 8 files obey redlines', () => {
  assert.match(NATIVE_STYLES, /\.asub-turn[^{]*\{[^}]*content-visibility:\s*auto/);
  assert.match(NATIVE_STYLES, /contain-intrinsic-size:\s*auto\s+180px/);
  assert.match(NATIVE_STYLES, /@container\s+asub-ws\s*\(\s*max-width:\s*420px\s*\)/);
  assert.match(NATIVE_STYLES, /\.asub-diag-card\{/);
  assert.match(NATIVE_STYLES, /\.asub-isolated-notice\{/);
  assert.match(NATIVE_STYLES, /\.asub-auth-banner\{/);

  const files = [
    'src/ui/native/rpc-store.mjs',
    'src/ui/web/panel.mjs',
    'src/ui/web/dispatch-form.mjs',
    'src/ui/web/main.mjs',
    'src/ui/native/components/overview-and-aux.mjs',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/styles.mjs'
  ];
  for (const rel of files) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b/, `${rel} must not use forbidden HTML APIs`);
    assert.doesNotMatch(src, /globalThis\.confirm\s*\(/, `${rel} must not call globalThis.confirm`);
    assert.doesNotMatch(src, /\buiToken\b/, `${rel} must not expose uiToken`);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must not import node:*`);
  }

  const turnSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/components/workspace-turn.mjs'), 'utf8');
  assert.doesNotMatch(turnSrc, /'data-testid':\s*'agysub-turn-cross-review'/);
  assert.doesNotMatch(turnSrc, /'让另一家模型复核'/);
});
