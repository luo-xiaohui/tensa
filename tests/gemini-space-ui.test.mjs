import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createGeminiSpace } from '../src/ui/native/components/gemini-space.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createTurnViews, useTurnRefs, useTurnState } from '../src/ui/native/components/workspace-turn.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const jargon = /mac-agent-host|\/private\/tmp|AXMainWindow|NSOpenPanel|AXFullScreen|Connected Folders|RPC|UDS|MCP/;
function proseText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(proseText).join('');
  if (node.props?.['data-testid'] === 'agysub-copy-field-name-value') return '';
  return proseText(node.children);
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const get = (tree, id) => findByTestId(tree, 'agysub-gemini-' + id);
function setup(policy = {}) {
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { store, saves } = createStore(policy);
  const Space = createGeminiSpace({ UI, store });
  const { SettingsView } = createSettingsView({ UI, store });
  settingsPage.open('backends');
  return { R, UI, store, saves, expand, flushEffects, space: () => expand(R.createElement(Space)),
    settings: () => expand(R.createElement(SettingsView)) };
}

test('changed UI sources avoid unsafe rendering and space controls are independent of settings', () => {
  for (const path of ['components/settings-view', 'components/gemini-space', 'components/workspace-turn', 'settings-styles', 'rpc-store']) {
    const source = readFileSync(new URL('../src/ui/native/' + path + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|window\.confirm|\bconfirm\s*\(|backdrop-filter|['"]node:|⚠/i);
    if (path === 'components/gemini-space') {
      assert.doesNotMatch(source, /patchDraft|setDraft|saveSettings|loadSettings|setInterval/);
      assert.doesNotMatch(source, jargon);
    }
  }
});

test('quiet mode hides authorization, restores scope and preserves legacy fields through save', async () => {
  const legacy = { visionAutoConnect: false, visionFolders: ['/a/'], relayFolders: ['/b/'] };
  const { store, saves, settings } = setup(legacy);
  store.supportsMethod = () => true;
  store.request = async () => ({});
  store.state.probes['gemini-desktop'].checks = { macAgentHost: {
    ok: true, mode: 'builtin', connectorId: 'mac-agent-host', bridgePath: '/private/tmp/bridge.mjs'
  } };
  let tree = settings();
  assert.doesNotMatch(proseText(tree), jargon);
  assert.equal(textOf(findByTestId(tree, 'agysub-copy-field-name-value')), 'mac-agent-host');
  assert.equal(get(tree, 'mode-group').props.role, 'radiogroup');
  assert.ok(get(tree, 'mode-off').props.checked);
  assert.ok(get(tree, 'minimize-tip') && get(tree, 'space'));
  assert.ok(!get(tree, 'folder-access') && !findByTestId(tree, 'agysub-folder-authorize'));
  get(tree, 'mode-connected').props.onChange();
  tree = settings();
  assert.ok(findByTestId(tree, 'agysub-folder-authorize'));
  const direct = findAll(get(tree, 'mode-group'), n => n.type === 'label' && get(n, 'mode-connected'))[0];
  assert.match(textOf(direct), /推荐搭配下方「Gemini 桌面空间」/);
  assert.doesNotMatch(textOf(get(tree, 'space')), /推荐搭配/);
  get(tree, 'folder-access').props.onChange({ target: { value: 'home' } });
  get(tree, 'folder-access-readonly').props.onClick();
  get(settings(), 'mode-off').props.onChange();
  tree = settings();
  assert.ok(!get(tree, 'folder-access-readonly'));
  get(tree, 'mode-connected').props.onChange();
  tree = settings();
  assert.equal(get(tree, 'folder-access').props.value, 'home');
  assert.equal(get(tree, 'folder-access-readonly').props['aria-checked'], true);
  assert.ok(!findAll(tree, n => /agysub-gemini-(vision|relay)/.test(n.props?.['data-testid'])).length);
  assert.doesNotMatch(proseText(tree), jargon);
  findByTestId(tree, 'agysub-settings-save').props.onClick();
  await settle();
  for (const [key, value] of Object.entries(legacy)) assert.deepEqual(saves[0].platforms['gemini-desktop'][key], value);
});

test('capability, focus, lock, timeouts, refresh and safe errors', async t => {
  const { space, store, flushEffects } = setup();
  const target = new EventTarget();
  const prev = globalThis.window;
  globalThis.window = target;
  t.after(() => { if (prev === undefined) delete globalThis.window; else globalThis.window = prev; });
  const calls = [];
  const gate = Promise.withResolvers();
  let state = 'shared-space';
  store.request = async (method, params, options) => {
    calls.push([method, params, options]);
    if (method === 'gemini.space.isolate') return gate.promise;
    if (method === 'gemini.space.recall') return { ok: false, code: 'gemini-space-window-unreachable', message: 'AXMainWindow' };
    return { ok: true, state, canIsolate: true, canRecall: true, autoSwoosh: false };
  };
  assert.equal(space(), null);
  flushEffects();
  assert.equal(calls.length, 0);
  store.supportsMethod = () => true;
  assert.equal(space().props['aria-busy'], true);
  flushEffects();
  await settle();
  const click = get(space(), 'space-isolate').props.onClick;
  const moving = click();
  click();
  target.dispatchEvent(new Event('focus'));
  assert.equal(space().props['aria-busy'], true);
  assert.equal(get(space(), 'space-recall').props.disabled, true);
  state = 'isolated-fullscreen';
  gate.resolve({ ok: true, changed: true });
  await moving;
  assert.match(textOf(space()), /独立桌面全屏/);
  assert.match(textOf(space()), /不会自动/);
  await get(space(), 'space-recall').props.onClick();
  assert.match(textOf(findAll(space(), n => n.props?.role === 'alert')[0]), /点击一次主窗口/);
  assert.doesNotMatch(textOf(space()), jargon);
  target.dispatchEvent(new Event('focus'));
  await settle();
  const read = ['gemini.space.status', {}, { timeoutMs: 10_000 }];
  assert.deepEqual(calls, [read, ['gemini.space.isolate', {}, { timeoutMs: 30_000 }], read,
    ['gemini.space.recall', {}, { timeoutMs: 30_000 }], read, read]);
});

test('all window states, busy badge and action availability', async () => {
  for (const [state, label] of Object.entries({
    'shared-space': '普通桌面', 'isolated-space': '独立桌面', 'isolated-fullscreen': '全屏',
    minimized: '程序坞', 'not-running': '尚未运行', 'needs-activation': '主窗口',
    'ax-not-trusted': '辅助功能', transitioning: '正在切换', unknown: '无法确定'
  })) {
    const { store, space, flushEffects } = setup();
    store.supportsMethod = () => true;
    store.request = async () => ({ ok: true, state, busy: true, canIsolate: true, canRecall: true });
    space(); flushEffects(); await settle();
    assert.ok(textOf(space()).includes(label), state);
    assert.match(textOf(space()), /正忙/);
    assert.equal(get(space(), 'space-isolate').props.disabled, true);
    assert.equal(get(space(), 'space-recall').props.disabled, true);
  }
});

test('immediate actions leave the unsaved scope untouched', async () => {
  const { store, settings, saves, flushEffects } = setup({ folderAccess: 'workspace' });
  store.supportsMethod = method => method.startsWith('gemini.space.');
  store.request = async () => ({ ok: true, state: 'shared-space', canIsolate: true });
  settings(); flushEffects(); await settle();
  get(settings(), 'folder-access').props.onChange({ target: { value: 'home' } });
  await get(settings(), 'space-isolate').props.onClick();
  assert.equal(get(settings(), 'folder-access').props.value, 'home');
  assert.equal(store.state.settings.platforms['gemini-desktop'].folderAccess, 'workspace');
  assert.equal(saves.length, 0);
});

test('quiet mode suppresses old authorization prompts in the current turn', () => {
  const { store, UI, R, expand } = setup({ folderAccess: 'workspace' });
  store.supportsMethod = () => true;
  store.request = async () => ({});
  store.state.runEvents = new Map();
  const run = { runId: 'one', backend: 'gemini-desktop', status: 'completed' };
  const { prepareTurns } = createTurnViews({ UI, store, Widgets: {} });
  const payload = { visionMode:'temp-view', folderAccess: { reason: 'not-authorized', suggest: ['/a'] } };
  const render = prepareTurns({ view: { latestRun: run }, runs: [run], state: useTurnState(R), refs: useTurnRefs(R),
    latestEvents: [{ type: 'delivery_warning', payload }] });
  assert.ok(findByTestId(expand(render()), 'agysub-folder-authorize'));
  assert.match(textOf(expand(render())), /不占用剪贴板/);
  payload.visionMode = 'paste';
  assert.match(textOf(expand(render())), /粘贴/);
  payload.folderAccess = { reason: 'unchecked', suggest: ['/a'] };
  assert.ok(!findByTestId(expand(render()), 'agysub-folder-authorize'));
  payload.folderAccess = { reason: 'not-authorized', suggest: ['/a'] };
  store.state.settings.platforms['gemini-desktop'].folderAccess = 'off';
  assert.ok(!findByTestId(expand(render()), 'agysub-folder-authorize'));
});

test('workspace guidance explains background viewing', () => {
  const {settings}=setup({folderAccess:'workspace'});
  assert.match(textOf(settings()),/不占用剪贴板/);
});

test('image settings explain albums without a nonexistent temporary image toggle', () => {
  const { settings } = setup({folderAccess:'workspace'});
  get(settings(),'image-folders-toggle').props.onClick();
  const tree = settings();
  assert.ok(get(tree,'relay-empty'));
  assert.doesNotMatch(textOf(tree), /关闭临时看图后|只在图片需要粘贴时有用/);
  assert.ok(textOf(tree).includes('允许 Gemini 在任务中请求补充图片，也支持分批查看图集。关闭后，只发送任务中明确指定的图片，最多 8 张。'));
});
