import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { splitByDay } from '../src/ui/native/components/workspace-sidebar.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createSubmission } from '../src/ui/web/dispatch.mjs';
import { createHomeComposer } from '../src/ui/shared/home-composer.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const byClass = (tree, cls) => findAll(tree, n => n.props.className?.split(' ').includes(cls));
const rowNamed = (tree, text) => byClass(tree, 'asub-pick-row').find(n => textOf(n).startsWith(text));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(t, props = {}) {
  const harness = createMiniReact();
  const { R, expand, flushEffects } = harness;
  const UI = createUiKit({ React: R });
  const Widgets = createSharedWidgets(UI);
  const store = createRpcStore();
  t.after(() => store.dispose());
  const sent = [], opened = [];
  store.state.settings = createDefaultSettings();
  for (const p of Object.values(store.state.settings.platforms)) p.enabled = true;
  store.state.modelCatalog = { codex: [{ id: 'gpt-a', label: 'GPT A', efforts: ['low', 'high'] }, { id: 'gpt-b', label: 'GPT B', efforts: ['low', 'high'] }],
    claude: [{ id: 'opus', label: 'Opus', efforts: ['high'] }] };
  store.request = async (method, params) => {
    if (method === 'workspaces.recent') return { workspaces: [{ path: '/work/app', label: 'app' }, { path: '/work/lib', label: 'lib' }] };
    if (method === 'runs.start') { sent.push(params); return { sessionId: 's1', runId: 'r1' }; }
    return {};
  };
  store.loadStatus = store.loadProbes = store.loadSettings = store.refreshSessions = async () => {};
  const HomeComposer = createHomeComposer({ UI, Widgets });
  const memory = { getItem: () => null, setItem() {} };
  const once = extra => expand(R.createElement(HomeComposer, { store, surface: 'web', storage: memory,
    onSubmitted: r => opened.push(r.sessionId), ...props, ...extra }));
  const render = (extra = {}) => { once(extra); flushEffects(); return once(extra); };
  return { render, sent, opened, store, UI, Widgets, R, expand, ...harness };
}

const input = tree => byClass(tree, 'asub-home-input')[0];
const send = tree => byClass(tree, 'asub-home-send')[0];
const submit = tree => byClass(tree, 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });

test('home starts with the last folder and sends exactly what its pickers show', async t => {
  const { render, sent, opened } = setup(t);
  render(); await tick(); render(); render();
  assert.match(textOf(findByTestId(render(), 'agysub-home-cwd')), /app/);
  assert.equal(send(render()).props.disabled, true, 'nothing to send yet');

  findByTestId(render(), 'agysub-home-model').props.onClick();
  findAll(byClass(render(), 'asub-seg')[0], n => n.type === 'button' && textOf(n) === 'Codex')[0].props.onClick();
  rowNamed(render(), 'GPT B').props.onClick();
  findByTestId(render(), 'agysub-home-host').props.onClick();
  rowNamed(render(), 'Claude').props.onClick();
  findByTestId(render(), 'agysub-home-permission').props.onClick();
  rowNamed(render(), '只读').props.onClick();
  findByTestId(render(), 'agysub-home-worktree').props.onClick();
  input(render()).props.onChange({ target: { value: '检查登录流程' } });
  assert.match(textOf(findByTestId(render(), 'agysub-home-model')), /Codex · GPT B/);
  assert.match(textOf(findByTestId(render(), 'agysub-home-host')), /显示在 Claude/);
  assert.equal(send(render()).props.disabled, false);

  submit(render()); await tick();
  assert.deepEqual(sent, [{ backend: 'codex', cwd: '/work/app', permission: 'read-only', prompt: '检查登录流程',
    hostKind: 'claude', model: 'gpt-b', worktree: true }]);
  assert.deepEqual(opened, ['s1']);
  assert.equal(input(render()).props.value, '', 'the sent text is not kept');
});

test('sessions waiting for the user are listed and open on click', async t => {
  const opened = [];
  const { render } = setup(t, { attention: [{ id: 'x', backend: 'claude', title: '整理依赖', status: '待补充输入', time: '刚刚' }], onOpenSession: id => opened.push(id) });
  const list = byClass(render(), 'asub-home-list')[0];
  assert.match(textOf(list), /整理依赖.*待补充输入/);
  findAll(list, n => n.type === 'button')[0].props.onClick();
  assert.deepEqual(opened, ['x']);
  assert.equal(byClass(render({ attention: [] }), 'asub-home-list').length, 0);
});

test('the workbench keeps its sidebar in a session and leads back to the home page', async t => {
  const { UI, Widgets, R, expand, store } = setup(t);
  const adapter = { web: true, currentConversationId: () => '' };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
  const now = Date.now();
  store.state.sessions = [{ sessionId: 'a', backend: 'codex', hostKind: 'claude', title: '第一个', status: 'completed', latestRunId: 'r', updatedAt: now }];
  store.loadSessionDetail = async () => {}; store.loadRunEvents = async () => []; store.markSessionViewed = () => {};
  let settings = 0;
  const render = () => expand(R.createElement(SubagentWorkspaceView, { visible: true, mode: 'fullscreen',
    renderHome: extra => R.createElement('main', { 'data-testid': 'home', focus: extra.focusSignal }),
    shellNav: { onSettings: () => settings++, status: { text: '正在重连', ok: false } } }));
  assert.ok(findByTestId(render(), 'home'), 'opens on the home page, not in a session');
  assert.match(textOf(byClass(render(), 'asub-hist-side')[0]), /新建任务.*今天.*第一个/s);
  assert.equal(byClass(render(), 'asub-side-filters')[0].props.hidden, true);
  assert.match(textOf(byClass(render(), 'asub-side-foot')[0]), /设置.*正在重连/);
  findAll(byClass(render(), 'asub-side-foot')[0], n => n.type === 'button' && textOf(n) === '设置')[0].props.onClick();
  assert.equal(settings, 1);

  byClass(render(), 'asub-ov-row')[0].props.onClick();
  assert.equal(findByTestId(render(), 'home'), null);
  assert.equal(byClass(render(), 'asub-hist-side').length, 1, 'the sidebar stays');
  findByTestId(render(), 'agysub-new-run-btn').props.onClick();
  assert.ok(findByTestId(render(), 'home'));
});

test('finished sessions are grouped by calendar day', () => {
  const now = new Date(2026, 11, 23, 9).getTime(), hour = 3_600_000;
  const s = (id, ago) => ({ sessionId: id, updatedAt: now - ago });
  const groups = splitByDay([s('a', hour), s('b', 10 * hour), s('c', 80 * hour), s('d', 900 * hour)], now);
  assert.deepEqual(groups.map(([title, list]) => [title, list.map(x => x.sessionId)]),
    [['今天', ['a']], ['昨天', ['b']], ['近 7 天', ['c']], ['更早', ['d']]]);
});

test('a second form keeps its own draft and a late receipt cannot navigate after unmount', async t => {
  const reply = Promise.withResolvers();
  const calls = [];
  const submission = createSubmission({ request(_, data) { calls.push(data.prompt); return reply.promise; } });
  const a = setup(t, { submission }), b = setup(t, { submission });
  for (const [form, value] of [[a, 'A'], [b, 'B']]) {
    form.render();
    await tick();
    form.render();
    input(form.render()).props.onChange({ target: { value } });
    submit(form.render());
    await tick();
  }
  assert.match(textOf(b.render()), /另一个任务正在派发/);
  assert.equal(input(b.render()).props.value, 'B');
  assert.equal(send(b.render()).props.disabled, false);
  a.unmount();
  reply.resolve({ sessionId: 'old', runId: 'old' });
  await tick();
  assert.deepEqual(calls, ['A']);
  assert.deepEqual([...a.opened, ...b.opened], []);
  assert.equal(input(a.render()).props.value, '', 'accepted A is cleared even after unmount');
  a.unmount();
  assert.equal(input(b.render()).props.value, 'B');
  b.unmount();
});

test('a receipt for a previous edit leaves the new text and selection intact', async t => {
  const reply = Promise.withResolvers();
  const { render, opened, unmount } = setup(t, { submission: () => reply.promise });
  render(); await tick(); render();
  input(render()).props.onChange({ target: { value: 'first' } });
  submit(render());
  input(render()).props.onChange({ target: { value: 'next' } });
  reply.resolve({ sessionId: 'old', runId: 'old' });
  await tick();
  assert.equal(input(render()).props.value, 'next');
  unmount();
  assert.equal(input(render()).props.value, 'next', 'accepted A must not evict cached B');
  assert.deepEqual(opened, []);
  unmount();
});

test('goHome and homeSignal notify the host once per cleared session, never on initial empty mount', t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else delete globalThis.document;
  });
  const { UI, Widgets, R, store, expand, flushEffects, unmount } = setup(t);
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { web: true, currentConversationId: () => '' } });
  const seen = [];
  store.loadSessionDetail = async () => {};
  store.state.sessions = [{ sessionId: 's', backend: 'codex', title: 'test', status: 'completed', updatedAt: Date.now() }];
  const render = (homeSignal = 0) => {
    const tree = expand(R.createElement(SubagentWorkspaceView, { homeSignal, onSelectionChange: id => seen.push(id),
      renderHome: () => null, shellNav: { onSettings() {} } }));
    flushEffects();
    return tree;
  };
  render();
  assert.deepEqual(seen, []);
  byClass(render(), 'asub-ov-row')[0].props.onClick();
  findByTestId(render(), 'agysub-new-run-btn').props.onClick();
  byClass(render(), 'asub-ov-row')[0].props.onClick();
  render(); render(1); render(1);
  assert.deepEqual(seen, ['s', '', 's', '']);
  unmount();
});

test('panel home uses host recent folders, hides ownership changes and submits a fresh task', async t => {
  const {render,store,sent}=setup(t,{embedded:true});
  store.hostScoped=true;
  store.state.settings.hostKind='claude';
  store.state.status={supportedMethods:['workspaces.recent','runs.start']};
  render(); await tick(); render(); render();
  assert.ok(!findByTestId(render(),'agysub-home-host'));
  assert.match(textOf(render()),/显示在 Claude/);
  input(render()).props.onChange({target:{value:'check'}});
  submit(render()); await tick();
  assert.equal(sent[0].cwd,'/work/app');
  assert.ok(!('hostKind' in sent[0]));
});

test('home composer isolates drafts by conversation key and adopts initial empty-to-bound draft', async t => {
  const { render, unmount } = setup(t, { embedded: true });
  render({ draftKey: '' }); await tick(); render({ draftKey: '' });
  input(render({ draftKey: '' })).props.onChange({ target: { value: 'draft-first' } });
  render({ draftKey: '' });

  // First empty -> conv_a keeps the in-progress draft and adopts it under conv_a
  assert.equal(input(render({ draftKey: 'conv_a' })).props.value, 'draft-first');

  // Switching conv_a -> conv_b starts fresh without leaking conv_a draft
  assert.equal(input(render({ draftKey: 'conv_b' })).props.value, '');
  input(render({ draftKey: 'conv_b' })).props.onChange({ target: { value: 'draft-b' } });
  render({ draftKey: 'conv_b' });

  // Switching conv_b -> '' (no conversation) must not leak draft-first or draft-b
  assert.equal(input(render({ draftKey: '' })).props.value, '');
  input(render({ draftKey: '' })).props.onChange({ target: { value: 'draft-unbound' } });
  render({ draftKey: '' });

  // Switching back to conv_a restores conv_a's draft; conv_b still has its own
  assert.equal(input(render({ draftKey: 'conv_a' })).props.value, 'draft-first');
  assert.equal(input(render({ draftKey: 'conv_b' })).props.value, 'draft-b');
  unmount();
});

test('template list refresh during in-flight submit does not swallow success or error, while unmount still guards state', async t => {
  // Success path: capabilitiesRevalidating flips while submit is in flight
  const okReply = Promise.withResolvers();
  const a = setup(t, { submission: () => okReply.promise });
  a.store.state.capabilities = { templatesV1: true };
  a.store.request = async method => {
    if (method === 'workspaces.recent') return { workspaces: [{ path: '/work/app', label: 'app' }] };
    if (method === 'templates.list') return { templates: [] };
    return {};
  };
  a.render(); await tick(); a.render();
  input(a.render()).props.onChange({ target: { value: 'run with refresh' } });
  submit(a.render());
  a.store.state.capabilitiesRevalidating = true;
  a.render();
  a.store.state.capabilitiesRevalidating = false;
  a.render();
  okReply.resolve({ sessionId: 's_ok', runId: 'r_ok' });
  await tick();
  assert.deepEqual(a.opened, ['s_ok']);
  assert.equal(input(a.render()).props.value, '');
  a.unmount();

  // Failure path: capabilitiesRevalidating flips while submit rejects
  const errReply = Promise.withResolvers();
  const b = setup(t, { submission: () => errReply.promise });
  b.store.state.capabilities = { templatesV1: true };
  b.store.request = async method => {
    if (method === 'workspaces.recent') return { workspaces: [{ path: '/work/app', label: 'app' }] };
    if (method === 'templates.list') return { templates: [] };
    return {};
  };
  b.render(); await tick(); b.render();
  input(b.render()).props.onChange({ target: { value: 'run will fail' } });
  submit(b.render());
  b.store.state.capabilitiesRevalidating = true;
  b.render();
  errReply.reject(new Error('派发被拒绝'));
  await tick();
  assert.match(textOf(b.render()), /派发被拒绝/);
  b.unmount();

  // Unmount path: unmounting while submit rejects must not write state or navigate
  const lateErr = Promise.withResolvers();
  let closedAfterUnmount = 0;
  const c = setup(t, { submission: () => lateErr.promise, onClose: () => { closedAfterUnmount++; } });
  c.render(); await tick(); c.render();
  input(c.render()).props.onChange({ target: { value: 'will unmount' } });
  submit(c.render());
  c.unmount();
  lateErr.reject(new Error('late failure'));
  await tick();
  assert.deepEqual(c.opened, []);
  assert.equal(closedAfterUnmount, 0);
});
