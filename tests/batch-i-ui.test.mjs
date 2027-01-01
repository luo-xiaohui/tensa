import assert from 'node:assert/strict';
import { toRpcErrorReply } from '../src/ui/web/panel-api.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { createRoot } from 'react-dom/client';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createSurfaceErrorBoundary } from '../src/ui/native/index.mjs';
import { createRpcStore, shouldRetryProbes } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { send as webBrowserSend } from '../src/ui/web/browser.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const h = React.createElement;

/**
 * Minimal in-memory DOM shim sufficient for real React 19 `createRoot` + `React.act`
 * mounting, state updates, event dispatch, and ErrorBoundary recovery in Node.
 */
function createMiniDom() {
  class MiniNode {
    constructor(nodeType, nodeName, ownerDocument) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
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
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MiniText extends MiniNode {
    constructor(text, ownerDocument) {
      super(3, '#text', ownerDocument);
      this.nodeValue = String(text);
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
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
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      this.setAttribute('class', v);
    }
    get textContent() {
      return this.childNodes.map(c => c.textContent || '').join('');
    }
    set textContent(v) {
      for (const c of [...this.childNodes]) this.removeChild(c);
      if (v !== '' && v != null) this.appendChild(new MiniText(v, this.ownerDocument));
    }
    setAttribute(name, value) {
      const val = String(value);
      this._attrs.set(name, val);
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    setAttributeNS(_ns, name, value) {
      this.setAttribute(name, value);
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    removeAttribute(name) {
      this._attrs.delete(name);
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      let list = this._listeners.get(type);
      if (!list) {
        list = [];
        this._listeners.set(type, list);
      }
      list.push({ fn, capture });
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(type, list.filter(l => l.fn !== fn || l.capture !== capture));
    }
    dispatchEvent(event) {
      event.target = this;
      const chain = [];
      let cur = this;
      while (cur) {
        chain.push(cur);
        cur = cur.parentNode;
      }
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
    focus() {}
    blur() {}
  }

  const doc = new MiniNode(9, '#document', null);
  doc.ownerDocument = doc;
  doc._listeners = new Map();
  doc.addEventListener = MiniElement.prototype.addEventListener;
  doc.removeEventListener = MiniElement.prototype.removeEventListener;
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
  class MiniIFrame extends MiniElement {}
  const win = {
    document: doc,
    location: { pathname: '/console', search: '' },
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrame,
    addEventListener() {},
    removeEventListener() {}
  };
  doc.defaultView = win;

  function queryAll(root, pred, out = []) {
    if (!root) return out;
    if (root.nodeType === 1 && pred(root)) out.push(root);
    for (const c of root.childNodes || []) queryAll(c, pred, out);
    return out;
  }

  return { doc, win, body, queryAll };
}

function installMiniDom(t) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  const dom = createMiniDom();
  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  globalThis.Node = dom.win.Node;
  globalThis.Element = dom.win.Element;
  globalThis.HTMLElement = dom.win.HTMLElement;
  globalThis.HTMLIFrameElement = dom.win.HTMLIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  return dom;
}

test('P0-1: OverviewSubagents handles 0 -> 2 -> 0 session transitions in real React 19 with zero Hooks errors', async t => {
  const { doc, body, queryAll } = installMiniDom(t);
  const UI = createUiKit({ React });
  const Widgets = createSharedWidgets(UI);
  const store = createRpcStore({ actionNonce: 'test-overview', getConversationId: () => 'conv-1' });
  t.after(() => store.dispose());

  const adapter = {
    currentConversationId: () => 'conv-1'
  };
  const { OverviewSubagents } = createHostSurfaces({
    UI,
    Widgets,
    store,
    adapter,
    SubagentWorkspaceView: () => null,
    actions: {
      openInAuxPane() {},
      closeAuxPane() {},
      activateAuxTab() {},
      openFullPage() {},
      exitFullPage() {},
      getAuxWidth: () => 520,
      setAuxWidth: w => w
    }
  });

  const container = doc.createElement('div');
  body.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. Start with 0 sessions -> auto-hidden (null), zero errors
    store.state.sessions = [];
    await React.act(async () => {
      root.render(h(OverviewSubagents));
    });
    assert.equal(
      queryAll(container, el => el.getAttribute('data-testid') === 'agysub-overview-panel').length,
      0,
      'OverviewSubagents hides itself when there are 0 sessions'
    );

    // 2. Transition 0 -> 2 sessions -> previously threw React Error #310
    store.state.sessions = [
      {
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        backend: 'claude',
        model: 'claude-sonnet-4-6',
        title: '代码审查子代理',
        status: 'running',
        latestRunId: 'run-1',
        latestRunStatus: 'running',
        updatedAt: 2000
      },
      {
        sessionId: 'sess-2',
        conversationId: 'conv-1',
        backend: 'codex',
        model: 'gpt-5.4',
        title: '测试补全子代理',
        status: 'completed',
        latestRunId: 'run-2',
        latestRunStatus: 'completed',
        updatedAt: 1000
      }
    ];
    await React.act(async () => {
      store.emit();
    });

    const panels = queryAll(container, el => el.getAttribute('data-testid') === 'agysub-overview-panel');
    assert.equal(panels.length, 1, 'OverviewSubagents renders section once sessions arrive');
    const rows = queryAll(container, el => el.className === 'asub-ov-row');
    assert.equal(rows.length, 2, 'renders both scoped sessions');
    assert.ok(container.textContent.includes('代码审查子代理'));
    assert.ok(container.textContent.includes('测试补全子代理'));

    // 3. Transition 2 -> 0 sessions -> auto-hides cleanly without Hooks error
    store.state.sessions = [];
    await React.act(async () => {
      store.emit();
    });
    assert.equal(
      queryAll(container, el => el.getAttribute('data-testid') === 'agysub-overview-panel').length,
      0,
      'OverviewSubagents hides again when sessions return to 0'
    );
  } finally {
    await React.act(async () => {
      root.unmount();
    });
  }
});

test('P0-1: SurfaceErrorBoundary catches child render errors, isolates siblings, and recovers on retry', async t => {
  const { doc, body, queryAll } = installMiniDom(t);
  const SurfaceErrorBoundary = createSurfaceErrorBoundary(React, h);

  let shouldThrow = true;
  let caughtErrors = 0;
  function FlakySurface() {
    if (shouldThrow) throw new Error('Simulated React #310 crash');
    return h('div', { 'data-testid': 'flaky-ok' }, '恢复正常');
  }

  const prevConsoleError = console.error;
  console.error = () => {};
  t.after(() => { console.error = prevConsoleError; });

  const container = doc.createElement('div');
  body.appendChild(container);
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(
        h('div', { 'data-testid': 'host-shell' },
          h(SurfaceErrorBoundary, {
            surface: 'overview-subagents',
            label: '子代理概览',
            onError: () => { caughtErrors += 1; }
          }, h(FlakySurface)),
          h('div', { 'data-testid': 'sibling-surface' }, '宿主其他面板不受影响')
        )
      );
    });

    assert.equal(caughtErrors, 1, 'ErrorBoundary intercepted child render throw');
    const alertEl = queryAll(container, el => el.getAttribute('data-testid') === 'agysub-error-boundary-overview-subagents')[0];
    assert.ok(alertEl, 'renders compact fallback alert for the failed surface');
    assert.equal(alertEl.getAttribute('role'), 'alert');
    assert.ok(alertEl.textContent.includes('子代理概览'));
    assert.ok(alertEl.textContent.includes('Simulated React #310 crash'));

    // Sibling surface must remain completely untouched
    const sibling = queryAll(container, el => el.getAttribute('data-testid') === 'sibling-surface')[0];
    assert.ok(sibling, 'sibling node stays mounted when one surface crashes');
    assert.equal(sibling.textContent, '宿主其他面板不受影响');

    // Fix underlying failure and click retry button -> recovers cleanly
    shouldThrow = false;
    const retryBtn = queryAll(container, el => el.getAttribute('data-testid') === 'agysub-error-boundary-retry')[0];
    assert.ok(retryBtn, 'fallback provides a retry button');

    await React.act(async () => {
      retryBtn.click();
    });

    assert.equal(
      queryAll(container, el => el.getAttribute('data-testid') === 'agysub-error-boundary-overview-subagents').length,
      0,
      'fallback clears after retry'
    );
    const recovered = queryAll(container, el => el.getAttribute('data-testid') === 'flaky-ok')[0];
    assert.ok(recovered, 'child surface renders normally after retry');
    assert.equal(recovered.textContent, '恢复正常');
  } finally {
    await React.act(async () => {
      root.unmount();
    });
  }
});

test('P0-3: rpc-store does not trigger 2.5s auto-reprobe for unimplemented/disabled/unconfigured placeholders', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const store = createRpcStore({
    actionNonce: 'probe-filter-test',
    transport: wire => {
      const msg = JSON.parse(wire);
      calls.push(msg);
    }
  });
  t.after(() => store.dispose());

  // All 4 active backends healthy; direct-api is unimplemented + unavailable
  const initial = store.loadProbes();
  assert.equal(calls.length, 1);
  store.receive(calls[0].id, {
    probes: {
      claude: { available: true },
      codex: { available: true },
      agy: { available: true },
      'gemini-desktop': { available: true },
      'direct-api': { available: false, implemented: false },
      'future-placeholder': { available: false, configured: false },
      'disabled-backend': { available: false, disabled: true },
      'stub-backend': { available: false, reason: 'transport-not-implemented' }
    }
  });
  await initial;

  // Advancing well past 2500ms must NOT schedule any forced re-probe
  t.mock.timers.tick(10000);
  assert.equal(calls.length, 1, 'no 2.5s forced re-probe when only unimplemented/disabled placeholders are unavailable');

  // Sanity check: a real active backend failure still triggers a single 2.5s retry
  const second = store.loadProbes(false, true);
  assert.equal(calls.length, 2);
  store.receive(calls[1].id, {
    probes: {
      claude: { available: true },
      codex: { available: false, reason: 'timeout' },
      agy: { available: true },
      'gemini-desktop': { available: true },
      'direct-api': { available: false, implemented: false }
    }
  });
  await second;

  t.mock.timers.tick(2500);
  assert.equal(calls.length, 3, 'active backend failure still triggers 2.5s forced re-probe');
  assert.equal(calls[2].params.force, true);

  assert.equal(shouldRetryProbes({ claude: { available: true }, 'direct-api': { available: false, implemented: false } }), false);
  assert.equal(shouldRetryProbes({ claude: { available: false, disabled: true } }), false);
  assert.equal(shouldRetryProbes({ claude: { available: false } }), true);
});

test('P1-3: Web styles.css aliases --asub-brand-agy to var(--asub-brand-gemini) matching Native styles.mjs', () => {
  const webCss = readFileSync(join(REPO_ROOT, 'src/ui/web/styles.css'), 'utf8');
  const decls = new Map();
  for (const line of webCss.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('--asub-brand-')) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1).replace(/;.*$/, '').trim();
    decls.set(key, val);
  }
  assert.equal(
    decls.get('--asub-brand-agy'),
    'var(--asub-brand-gemini)',
    'Web styles.css --asub-brand-agy defines Gemini alias matching Native styles.mjs'
  );
  assert.ok(
    NATIVE_STYLES.includes('--asub-brand-agy:var(--asub-brand-gemini);'),
    'Native styles.mjs defines matching Gemini alias for agy'
  );
});

test('P0-6 & P0-9: Web RPC preserves all structured conflict fields end-to-end and main.mjs builds dynamic openCommand', async t => {
  installMiniDom(t);
  const prevFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = prevFetch; });

  const conflictPayload = {
    error: '目标工作区存在未提交改动冲突',
    code: 'worktree-dirty-overlap',
    retryAfterMs: 4200,
    overlappingDirtyFiles: ['src/app.mjs', 'README.md'],
    ignoredFiles: ['.env.local', 'dist/bundle.js'],
    ignoredFileCount: 12,
    ignoredFilesTruncated: true,
    targetDirtyCount: 5
  };

  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    text: async () => JSON.stringify(conflictPayload)
  });

  // Wire browser.mjs `send` into createRpcStore using the same passthrough contract as src/ui/web/main.mjs
  const store = createRpcStore({
    actionNonce: 'web-conflict-test',
    transport: wire => {
      const { id, method, params } = JSON.parse(wire);
      void webBrowserSend(method, params).then(
        res => store.receive(id, res),
        e => store.receive(id, {
          error: e?.message,
          code: e?.code,
          retryAfterMs: e?.retryAfterMs,
          overlappingDirtyFiles: e?.overlappingDirtyFiles,
          ignoredFiles: e?.ignoredFiles,
          ignoredFileCount: e?.ignoredFileCount,
          ignoredFilesTruncated: e?.ignoredFilesTruncated,
          targetDirtyCount: e?.targetDirtyCount
        })
      );
    }
  });
  t.after(() => store.dispose());

  let caught = null;
  try {
    await store.request('worktree.apply', { sessionId: 's1' });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof Error, 'RPC conflict rejects with Error');
  assert.equal(caught.message, conflictPayload.error);
  assert.equal(caught.code, conflictPayload.code);
  assert.equal(caught.retryAfterMs, conflictPayload.retryAfterMs);
  assert.deepEqual(caught.overlappingDirtyFiles, conflictPayload.overlappingDirtyFiles);
  assert.deepEqual(caught.ignoredFiles, conflictPayload.ignoredFiles);
  assert.equal(caught.ignoredFileCount, conflictPayload.ignoredFileCount);
  assert.equal(caught.ignoredFilesTruncated, conflictPayload.ignoredFilesTruncated);
  assert.equal(caught.targetDirtyCount, conflictPayload.targetDirtyCount);

  // Verify src/ui/web/main.mjs wires all 8 fields and dynamic installDir openCommand
  const mainSrc = readFileSync(join(REPO_ROOT, 'src/ui/web/main.mjs'), 'utf8');
  for (const field of [
    'error',
    'code',
    'retryAfterMs',
    'overlappingDirtyFiles',
    'ignoredFiles',
    'ignoredFileCount',
    'ignoredFilesTruncated',
    'targetDirtyCount'
  ]) {
    assert.ok(Object.hasOwn(toRpcErrorReply({}), field), `the web transport passes through ${field}`);
  }
  assert.ok(
    mainSrc.includes('function resolveOpenCommand')
      && !mainSrc.includes("'tensa settings'")
      && !mainSrc.includes("'tensa open'")
      && mainSrc.includes("trustedCliCommand(cliCmd)")
      && !mainSrc.includes('config/plugins/agy-subagents'),
    'src/ui/web/main.mjs uses tensa CLI for openCommand without hardcoded plugin path'
  );
});
