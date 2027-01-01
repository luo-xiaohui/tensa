import test from 'node:test';
import assert from 'node:assert/strict';
import React, { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setUiPreference, t } from '../src/i18n/ui.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHomeComposer } from '../src/ui/shared/home-composer.mjs';
import { createUnifiedModelPicker, workspaceRoute } from '../src/ui/shared/unified-model-picker.mjs';
import { renderSafeMarkdown } from '../src/ui/shared/safe-markdown.mjs';
import { createReceiptLedger, sendWithReceipt } from '../src/ui/shared/receipt.mjs';
import { initAuthSession } from '../src/ui/shared/api.mjs';
import { assertTemplateOperation, assertTemplateCapability } from '../src/shared/template-contract.mjs';
import { CopyableCommand, PanelMenu, PanelSettings, backendLabel, geminiPanelHealth, permLabel } from '../src/ui/web/navigation.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import { createSubmission } from '../src/ui/web/dispatch.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const HAN_RE = /\p{Script=Han}/u;

function visibleFromTree(tree) {
  const attrs = findAll(tree, node => Boolean(node?.props))
    .map(node => [node.props.title, node.props.placeholder, node.props['aria-label']].filter(Boolean).join(' '))
    .join(' ');
  return `${textOf(tree)} ${attrs}`;
}

test('HomeComposer and UnifiedModelPicker render clean English and preserve mixed Chinese user data', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const Widgets = { Popover: ({ children }) => children };
  const HomeComposer = createHomeComposer({ UI, Widgets });
  const { store } = createStore();
  store.supportsMethod = () => true;
  store.state.status = { ...(store.state.status || {}), capabilities: { templatesV1: true } };
  store.state.templates = [
    { id: 'cross-review', name: 'Cross-review', whenToUse: 'Independent check', builtin: true },
    { id: 'user-1', name: 'Release checklist', whenToUse: 'Before shipping', builtin: false }
  ];
  store.state.modelCatalog = {
    codex: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] }],
    claude: [{ id: 'claude-sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high', 'max'] }]
  };

  setUiPreference('en');
  const enTree = expand(R.createElement(HomeComposer, {
    store,
    draft: { backend: 'codex', cwd: '/Users/dev/project', worktree: true },
    attention: [{ id: 's1', backend: 'codex', title: 'Fix auth check', status: 'Needs input', time: '2m' }],
    firstRun: () => {},
    pickDirectory: () => {}
  }));
  const enVisible = visibleFromTree(enTree);
  assert.doesNotMatch(enVisible, HAN_RE);
  assert.match(enVisible, /What would you like to run\?/);
  assert.match(enVisible, /Needs attention/);
  assert.match(enVisible, /Worktree/);
  assert.match(enVisible, /Run read-only trial/);

  const tplTrigger = findByTestId(enTree, 'agysub-home-template');
  assert.ok(tplTrigger);

  // Mixed data: Chinese title "确认归档" and Chinese custom model label "取消" must remain untouched
  store.state.modelCatalog = {
    codex: [{ id: store.state.settings.platforms.codex.defaultModel || 'gpt-5.4', label: '取消', efforts: ['low', 'high'] }]
  };
  const mixedTree = expand(R.createElement(HomeComposer, {
    store,
    draftKey: 'mixed-zh',
    attention: [{ id: 's2', backend: 'codex', title: '确认归档', status: 'Failed', time: '1m' }]
  }));
  const mixedVisible = visibleFromTree(mixedTree);
  assert.match(mixedVisible, /What would you like to run\?/);
  assert.match(mixedVisible, /Needs attention/);
  assert.match(mixedVisible, /确认归档/);
  assert.match(mixedVisible, /Codex · 取消/);

  // UnifiedModelPicker workspaceRoute hints (all 5 branches)
  const session = { backend: 'codex', model: 'gpt-5.4', effort: 'medium' };
  const routes = [
    workspaceRoute(store.state, session, { backend: 'claude', model: 'claude-sonnet', effort: 'high' }, () => {}, true, 'read-only', false),
    workspaceRoute(store.state, session, null, () => {}, false, 'read-only', false),
    workspaceRoute(store.state, { backend: 'gemini-desktop', model: 'active' }, { backend: 'gemini-desktop', model: 'gemini-pro' }, () => {}, true, 'read-only', false),
    workspaceRoute(store.state, session, { backend: 'codex', model: 'o3', effort: 'high' }, () => {}, true, 'read-only', false),
    workspaceRoute(store.state, session, null, () => {}, false, 'read-only', false, true)
  ];
  for (const r of routes) {
    assert.ok(r.hint);
    assert.doesNotMatch(r.hint, HAN_RE);
  }
  const { UnifiedModelPicker } = createUnifiedModelPicker({ UI: createUiKit({ React }), Widgets });
  const pickerHtml = renderToStaticMarkup(h(UnifiedModelPicker, { form: routes[3].form }));
  assert.doesNotMatch(pickerHtml, HAN_RE);
  assert.match(pickerHtml, /High/);

  setUiPreference('zh-CN');
  const zhRoute = workspaceRoute(store.state, session, { backend: 'codex', model: 'o3', effort: '' }, () => {}, true, 'read-only', false);
  assert.equal(zhRoute.hint, '下轮将改用 o3');
});

test('PanelSettings, PanelMenu, CopyableCommand and connection status group render clean English', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');

  const copyHtml = renderToStaticMarkup(h(CopyableCommand, { text: 'tensa open' }));
  assert.doesNotMatch(copyHtml, HAN_RE);
  assert.match(copyHtml, /Copy/);

  const menuHtml = renderToStaticMarkup(h(PanelMenu, { items: [{ id: 'settings', label: 'Settings', onClick: () => {} }] }));
  assert.doesNotMatch(menuHtml, HAN_RE);
  assert.match(menuHtml, /More/);

  const settingsHtml = renderToStaticMarkup(h(PanelSettings, {
    send: () => new Promise(() => {}),
    openSettings: () => Promise.resolve(true),
    mark: null
  }));
  const ownSettingsHtml = settingsHtml.split('<div class="pref-version">')[0];
  assert.doesNotMatch(ownSettingsHtml, HAN_RE);
  assert.match(ownSettingsHtml, /View only here\. Edit in Workbench\./);
  assert.match(ownSettingsHtml, /Other ways to open settings/);

  assert.equal(backendLabel(''), 'Not set');
  assert.equal(permLabel('workspace-write'), 'Edit files');
  assert.equal(permLabel(''), 'Not set');
  const health = geminiPanelHealth({ available: false, reason: '取消' });
  assert.equal(health.text, 'Unavailable · 取消');

  for (const status of ['正在连接', '已连接', '全部对话', '独立后台', '内置连接', '无访问权限', '请重新打开工作台', '读取失败', '正在重连']) {
    const enStatus = t.group('connection', status);
    assert.ok(enStatus, status);
    assert.doesNotMatch(enStatus, HAN_RE, status);
  }

  setUiPreference('zh-CN');
  assert.equal(permLabel('workspace-write'), '编辑');
  assert.equal(t.group('connection', '内置连接'), '内置连接');
});

test('renderSafeMarkdown translates UI chrome in English while keeping Chinese model output intact', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const prevDoc = globalThis.document;
  ctx.after(() => { globalThis.document = prevDoc; });

  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      type: '',
      title: '',
      style: {},
      children: [],
      _text: '',
      set textContent(v) { this._text = String(v); this.children = []; },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      appendChild(child) { this.children.push(child); return child; },
      append(...nodes) { this.children.push(...nodes); },
      addEventListener() {}
    };
    return el;
  }
  globalThis.document = {
    createElement: makeEl,
    createTextNode: text => ({ textContent: String(text) })
  };

  setUiPreference('en');
  const enRoot = renderSafeMarkdown('![diagram](https://example.com/a.png)\n![bad](javascript:alert(1))\n\n```js\nconst x = 1;\n```');
  assert.doesNotMatch(enRoot.textContent, HAN_RE);
  assert.match(enRoot.textContent, /\[External image: diagram\]/);
  assert.match(enRoot.textContent, /\[Image: bad\]/);
  assert.match(enRoot.textContent, /Copy/);

  const mixedRoot = renderSafeMarkdown('确认归档\n\n```\n取消\n```');
  assert.match(mixedRoot.textContent, /确认归档/);
  assert.match(mixedRoot.textContent, /取消/);
  assert.match(mixedRoot.textContent, /Copy/);

  setUiPreference('zh-CN');
  const zhRoot = renderSafeMarkdown('![图](https://example.com/a.png)\n\n```\nx\n```');
  assert.match(zhRoot.textContent, /\[外部图片: 图\]/);
  assert.match(zhRoot.textContent, /复制/);
});

test('receipt, template-contract, api, dispatch and panel-api errors follow UI locale', async ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');

  // receipt.mjs
  const ledger = createReceiptLedger({ scope: 'test-i18n' });
  await assert.rejects(
    sendWithReceipt(ledger, 'runs.start', { prompt: 'hi' }, async () => ({}), () => false),
    err => !HAN_RE.test(err.message) && /No dispatch confirmation received/.test(err.message)
  );

  // template-contract.mjs
  assert.throws(
    () => assertTemplateOperation({ template: 't1', sessionId: 's1' }),
    err => !HAN_RE.test(err.message) && /Templates can only be used for new tasks/.test(err.message)
  );
  assert.throws(
    () => assertTemplateCapability({ templatesV1: false }, 'subagent_run', { template: 't1' }),
    err => !HAN_RE.test(err.message) && /doesn’t support templates/.test(err.message)
  );

  // api.mjs
  const prevWin = globalThis.window;
  ctx.after(() => { globalThis.window = prevWin; });
  globalThis.window = { location: { hash: '', search: '', pathname: '/console' }, history: { replaceState() {} } };
  const auth = await initAuthSession();
  assert.equal(auth.ok, false);
  assert.doesNotMatch(auth.error, HAN_RE);
  assert.match(auth.error, /⌘ Space.*Tensa/);

  // dispatch.mjs
  const submission = createSubmission({ request: () => new Promise(() => {}) }, { ledger: createReceiptLedger({ scope: 'test-disp' }) });
  const first = submission({ prompt: 'a', cwd: '/tmp', backend: 'codex' });
  await assert.rejects(
    submission({ prompt: 'b', cwd: '/tmp', backend: 'codex' }),
    err => !HAN_RE.test(err.message) && /Another task is starting/.test(err.message)
  );
  assert.ok(first);

  // panel-api.mjs
  const fakeApp = {
    getHostCapabilities: () => ({ serverResources: {}, serverTools: {} }),
    getHostContext: () => ({}),
    readServerResource: async () => { throw new Error('request timed out'); },
    callServerTool: async () => { throw new Error('transport closed'); }
  };
  const call = createPanelCall(fakeApp);
  await assert.rejects(
    call('sessions.list', {}),
    err => !HAN_RE.test(err.message) && /Request timed out/.test(err.message)
  );
  await assert.rejects(
    call('runs.start', { prompt: 'a', cwd: '/tmp' }),
    err => !HAN_RE.test(err.message) && /Disconnected from the background service/.test(err.message)
  );

  setUiPreference('zh-CN');
  assert.throws(
    () => assertTemplateOperation({ template: 't1', sessionId: 's1' }),
    err => err.message === '模板只能用于新建任务，请去掉 sessionId 并使用 run。'
  );
});

test('a lost panel connection is recognizable without reading its translated text', async () => {
  for (const language of ['en', 'zh-CN']) {
    setUiPreference(language);
    const call = createPanelCall({
      getHostCapabilities: () => ({ serverResources: true, serverTools: true }),
      getHostContext: () => ({ availableDisplayModes: ['inline'] }),
      callServerTool: async () => { throw new Error('connection closed'); }
    });
    await assert.rejects(call('runs.start', { backend: 'codex', cwd: '/repo', prompt: 'hi' }), { transport: 'disconnect' });
  }
});
