import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { HANDOFF_ERROR_CODES, HANDOFF_ORIGIN_EVENT_ID } from '../src/shared/handoff-contract.mjs';
import { failureHint } from '../src/shared/failure-guide.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { buildRunSegments, createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { sameTurnProps } from '../src/ui/native/components/workspace-helpers.mjs';
import { resetCrossBackendHandoffParams } from '../src/ui/native/components/handoff-params.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { inheritanceReason, renderWorkspaceHandoff } from '../src/ui/native/components/workspace-handoff.mjs';
import { createNewRunForm, createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';

const source = { backend: 'claude', sessionId: 's', runId: 'r', prompt: '任务', cwd: '/project', worktree: true,
  permission: 'workspace-write', worktreeBase: 'head', includeUntracked: ['private'], snapshotHash: 'a'.repeat(40),
  model: 'old', effort: 'high', mcpProfile: 'minimal', cacheTtl: '5m', allowWebSearch: true };
const profile = { options: ['read-only', 'workspace-write', 'workspace-exec'] };
const inherited = resetCrossBackendHandoffParams(source, 'codex', profile, true);
const jargon = /worktree|baseSha|snapshotHash|S → E|B → T|refs\/tensa-init|cancel_unconfirmed|handoffV1/i;

test('new backend uses target defaults and only passes reviewed inheritance fields', () => {
  assert.deepEqual(inherited, { backend: 'codex', permission: 'read-only', cwd: '/project', prompt: '任务',
    allowWebSearch: false, worktree: true, inheritWorktree: true, worktreeFromSessionId: 's',
    worktreeFromRunId: 'r', expectedSnapshotHash: source.snapshotHash });
  const gemini = resetCrossBackendHandoffParams(inherited, 'gemini-desktop', profile, true);
  assert.equal(gemini.inheritWorktree, false);
  assert.equal(gemini.worktree, false);
  assert.doesNotMatch(JSON.stringify(gemini), /worktreeFrom|expectedSnapshotHash/);
  assert.equal(resetCrossBackendHandoffParams(source, 'agy', profile, false).permission, 'read-only');
  assert.equal(source.model, 'old');
});

test('UI filters system records, refreshes memoized turn and explains all failures', () => {
  for (const field of ['canHandoff', 'handoffBusy']) assert.equal(sameTurnProps({}, { [field]: true }), true);
  assert.deepEqual(buildRunSegments([{ type: 'user_steer', itemId: HANDOFF_ORIGIN_EVENT_ID, payload: { text: 'secret' } }]), []);
  for (const code of HANDOFF_ERROR_CODES) {
    assert.match(failureHint(code), /[\u4e00-\u9fa5]/);
    assert.doesNotMatch(failureHint(code), jargon);
  }
  for (const status of ['running', 'cancel_unconfirmed']) {
    const reason = inheritanceReason({ canInheritWorktree: true, snapshotHash: source.snapshotHash }, 'codex', false, status);
    assert.ok(reason);
    assert.doesNotMatch(reason, jargon);
  }
  assert.doesNotMatch(readFileSync(new URL('../src/ui/native/components/workspace-handoff.mjs', import.meta.url), 'utf8'),
    /innerHTML|window\.confirm|backdrop-filter|node:|⚠/);
});

test('handoff loader gates legacy daemons independently from quota operations', async t => {
  const store = createRpcStore({ transport: line => {
    const { id, method, params } = JSON.parse(line);
    store.receive(id, { method, params });
  } });
  t.after(() => store.dispose());
  const args = { sessionId: 's', runId: 'r', mode: 'handoff' };
  await assert.rejects(store.loadHandoffPackage(args), e => e.code === 'handoff-backend-incompatible' && !/限额/.test(e.message));
  store.state.status = { supportedMethods: ['runs.handoff', 'sessions.handoffSummary'] };
  assert.deepEqual(await store.loadHandoffPackage(args), { method: 'sessions.handoffSummary', params: { ...args, offset: 0, limit: 16384 } });
  assert.equal((await store.loadHandoffPackage({ runId: 'r' })).method, 'runs.handoff');
});

test('dialog shows inheritance, submits triple, permanently drops it on Gemini switch', async () => {
  const { R, expand } = createMiniReact();
  const store = { state: { settings: createDefaultSettings() } };
  for (const platform of Object.values(store.state.settings.platforms)) platform.enabled = true;
  const submitted = [];
  const props = { store, draft: inherited, submission: async p => { submitted.push(p); return { runId: 'next', sessionId: 'new' }; } };
  const Dialog = createNewRunDialog({ React: R });
  assert.match(textOf(expand(R.createElement(Dialog, props))), /继承改动/);
  const useForm = createNewRunForm({ React: R });
  let form;
  function Probe() { form = useForm(props); return null; }
  const render = () => expand(R.createElement(Probe));
  render();
  await form.handleSubmit();
  assert.deepEqual([submitted[0].worktreeFromSessionId, submitted[0].worktreeFromRunId, submitted[0].expectedSnapshotHash],
    ['s', 'r', source.snapshotHash]);
  for (const target of ['gemini-desktop', 'codex']) {
    form.chooseBackend(target);
    render();
    await form.handleSubmit();
    assert.equal(submitted.at(-1).backend, target);
    assert.doesNotMatch(JSON.stringify(submitted.at(-1)), /worktree|expectedSnapshotHash/);
  }
});

test('workbench renders one reviewed handoff and submits a fresh receipt', async t => {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const session = { ...source, latestRunId: 'r', status: 'completed', worktreePath: '/isolated' };
  const other = { ...session, sessionId: 'other', latestRunId: 'other-run', title: '其他会话' };
  store.state.sessions = [session, other];
  store.state.details.set('other', { session: other, runs: [{ runId: 'other-run', status: 'completed' }] });
  store.state.settings = createDefaultSettings();
  store.state.status = { supportedMethods: ['runs.handoff', 'sessions.handoffSummary'] };
  const runs = ['interrupted', 'failed', 'paused_quota', 'completed'].map((status, i) => ({ runId: i === 3 ? 'r' : 'r' + i, status }));
  store.state.details.set('s', { session, runs });
  store.loadSessionDetail = async id => store.state.details.get(id);
  store.refreshSessions = async () => {};
  store.loadHandoffPackage = async ({ runId, sessionId }) => ({ runId, sessionId, summaryPrompt: '核对改动', canInheritWorktree: true,
    changes: { changedFileCount: 2 }, verification: { status: 'passed' }, snapshotHash: source.snapshotHash });
  let submitted;
  store.request = async (_, p) => { submitted = p; return { runId: 'next', sessionId: 'new' }; };
  const adapter = { currentConversationId: () => '' };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, store, adapter, Widgets: createSharedWidgets(UI) });
  const render = () => expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 's', renderHome: () => null }));
  const actions = () => findAll(render(), n => n.props['data-testid'] === 'agysub-route-preview');
  const panel = () => findByTestId(render(), 'agysub-workspace-handoff');
  assert.equal(actions().length, 1);
  const input = () => findAll(render(), n => n.props.className === 'asub-input no-focus-ring')[0];
  const switchSession = () => findAll(render(), n => n.props.role === 'option' && !n.props['aria-selected'])[0].props.onClick();
  const original = store.loadHandoffPackage;
  const late = Promise.withResolvers();
  store.loadHandoffPackage = () => late.promise;
  input().props.onChange({ target: { value: '留在原会话的草稿', style: {} } });
  const loading = actions()[0].props.onClick();
  switchSession();
  assert.equal(input().props.value, '');
  switchSession();
  late.resolve(await original({ sessionId: 's', runId: 'r0' }));
  await loading;
  assert.equal(panel(), null);
  assert.equal(input().props.value, '留在原会话的草稿');
  store.loadHandoffPackage = original;
  await actions().at(-1).props.onClick();
  assert.match(textOf(panel()), /2 个文件改动 · 验证通过.*仅带摘要继续.*继承未合并改动（独立工作区）/);
  assert.doesNotMatch(textOf(panel()), jargon);
  const select = backend => findAll(panel(), n => n.type === 'select')[0].props.onChange({ target: { value: backend } });
  const inherit = () => findAll(panel(), n => n.props.type === 'radio')[1];
  const risk = () => findAll(panel(), n => n.props.className === 'asub-handoff-warning');
  assert.equal(risk().length, 1);
  assert.match(textOf(risk()), /未合并的改动/);
  inherit().props.onChange();
  assert.equal(risk().length, 0);
  select('gemini-desktop');
  assert.ok(inherit().props.disabled);
  assert.equal(inherit().props.checked, false);
  assert.match(textOf(panel()), /Gemini 桌面端只能带摘要继续。/);
  assert.equal(risk().length, 1);
  select('codex');
  const submit = () => findAll(panel(), n => n.type === 'button' && textOf(n) === '开始新会话')[0].props.onClick();
  const deliver = store.request;
  const keys = [];
  store.request = async (_, params) => {
    keys.push(params.idempotencyKey);
    throw Object.assign(new Error('网络中断'), { code: 'outcome-unknown' });
  };
  await submit();
  await submit();
  assert.equal(keys[0], keys[1]);
  select('agy');
  await submit();
  assert.notEqual(keys[0], keys[2]);
  select('codex');
  inherit().props.onChange();
  store.request = deliver;
  await submit();
  assert.notEqual(submitted.idempotencyKey, keys[0]);
  assert.ok(submitted.idempotencyKey);
  assert.equal(submitted.worktreeFromRunId, 'r');
  assert.equal(submitted.backend, 'codex');
  assert.equal(submitted.expectedSnapshotHash, source.snapshotHash);
  assert.equal(submitted.retryOfSessionId, undefined);
  adapter.embedded = true;
  assert.equal(actions().length, 0);
});

function handoffView({ pkg = {}, isolated = false, busy = false, status, cancel, dialog, submit } = {}) {
  const { R, expand } = createMiniReact();
  return expand(renderWorkspaceHandoff(createUiKit({ React: R }), {
    draft: {
      mode: 'handoff', turn: 3, pkg, text: '已审阅的任务', targetBackend: 'claude',
      source: { ...source, worktree: isolated, isolated, permission: 'full-access' }
    },
    settings: createDefaultSettings(), busy, status, cancel, dialog, submit
  }));
}

test('shared handoff omits unavailable choices and empty stats, folds routine notes, preserves read-only lock', () => {
  let launch, configuration;
  const tree = handoffView({
    pkg: {
      changes: { changeCount: 0, mixedOwnership: true }, hasImages: true, requiresOriginal: true, incomplete: true,
      warnings: ['shared-workspace'], continuation: { canStartWritable: false, canInheritWorktree: false }
    },
    submit: params => { launch = params; }, dialog: params => { configuration = params; }
  });
  const card = findByTestId(tree, 'agysub-workspace-handoff');
  assert.equal(card.props.role, 'dialog');
  assert.equal(card.props['aria-modal'], 'true');
  assert.equal(card.props.className, 'asub-dialog-card asub-handoff-dialog');
  assert.deepEqual(card.children.map(c => c.props.className), ['asub-dialog-head', 'asub-handoff-body', 'asub-dialog-foot']);
  assert.match(textOf(card.children[0]), /第 3 轮交接只读×/);
  assert.equal(textOf(card.children[2]), '更多配置取消开始新会话');
  assert.equal(findAll(card, n => n.props.type === 'radio').length, 0);
  assert.doesNotMatch(textOf(card), /独立工作区|暂无|验证情况|改动统计|个文件改动/);
  assert.doesNotMatch(textOf(card), jargon);
  const notes = findAll(card, n => n.type === 'details');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].props.className, 'asub-handoff-notes');
  assert.ok(!notes[0].props.open);
  assert.equal(textOf(notes[0].children[0]), '交接前注意（4 项）');
  assert.match(textOf(notes), /其他任务.*记录不完整.*摘要只含文字.*部分内容已隐藏/);
  assert.equal(findAll(card, n => n.props.className === 'asub-handoff-warning').length, 0);
  const start = findByTestId(card, 'agysub-workspace-handoff-submit');
  assert.equal(start.props.className, 'primary');
  start.props.onClick();
  findByTestId(card, 'agysub-workspace-handoff-dialog').props.onClick();
  assert.equal(launch.permission, 'read-only');
  assert.equal(configuration.lockPermission, 'read-only');
  assert.deepEqual(configuration, { ...launch, lockPermission: 'read-only' });
});

test('only active, unconfirmed or unmerged sources show one direct warning', () => {
  for (const status of ['running', 'cancel_unconfirmed', 'completed']) {
    const tree = handoffView({ status, isolated: true, pkg: { changes: { changeCount: 0 } } });
    assert.equal(findAll(tree, n => n.type === 'details').length, 0);
    assert.equal(findAll(tree, n => n.props.type === 'radio').length, 2);
    const warnings = findAll(tree, n => n.props.className === 'asub-handoff-warning');
    assert.equal(warnings.length, status === 'completed' ? 0 : 1);
    assert.doesNotMatch(textOf(tree), jargon);
  }
  const tree = handoffView({ status: 'running', isolated: true, pkg: { changes: { changeCount: 1 } } });
  const warnings = findAll(tree, n => n.props.className === 'asub-handoff-warning');
  assert.equal(warnings.length, 1);
  assert.match(textOf(warnings), /仍在运行.*未合并/);
});

test('handoff closes on plain Escape, backdrop or close controls only while idle', () => {
  for (const busy of [true, false]) {
    let closes = 0;
    const shade = handoffView({ busy, cancel: () => closes++ });
    const card = shade.children[0];
    const esc = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
    card.props.onKeyDown({ ...esc, isComposing: true });
    shade.props.onClick({ target: card, currentTarget: shade });
    assert.equal(closes, 0);
    card.props.onKeyDown(esc);
    shade.props.onClick({ target: shade, currentTarget: shade });
    for (const button of findAll(card, n => n.type === 'button' && ['×', '取消'].includes(textOf(n)))) {
      assert.equal(button.props.disabled, busy);
      button.props.onClick();
    }
    assert.equal(closes, busy ? 0 : 4);
  }
});

test('handoff keeps header and footer outside the flexible scrolling body', () => {
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-(?:handoff|transfer)\{|\.asub-handoff[^{}]*\{[^}]*max-height:36vh/);
  assert.match(NATIVE_STYLES, /\.asub-handoff-dialog\{[^}]*width:min\(94vw,560px\)[^}]*display:flex;flex-direction:column;overflow:hidden/);
  assert.match(NATIVE_STYLES, /\.asub-handoff-body\{flex:1 1 auto;min-height:0;[^}]*overflow-y:auto/);
  assert.match(NATIVE_STYLES, /\.asub-handoff-body textarea\{[^}]*min-height:170px;flex:1 1 auto/);
  for (const file of ['workspace-handoff', 'handoff-dialog', 'context-handoff', 'workspace-composer']) {
    assert.doesNotMatch(readFileSync(new URL('../src/ui/native/components/' + file + '.mjs', import.meta.url), 'utf8'),
      /innerHTML|window\.confirm|backdrop-filter|node:|⚠/);
  }
});
