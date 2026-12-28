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
import { inheritanceReason } from '../src/ui/native/components/workspace-handoff.mjs';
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
  assert.match(textOf(panel()), /本轮改动 2.*通过.*仅带摘要继续.*未合并/);
  assert.doesNotMatch(textOf(panel()), jargon);
  const select = backend => findAll(panel(), n => n.type === 'select')[0].props.onChange({ target: { value: backend } });
  const inherit = () => findAll(panel(), n => n.props.type === 'radio')[1];
  select('gemini-desktop');
  assert.ok(inherit().props.disabled);
  select('codex');
  const submit = () => findAll(panel(), n => n.type === 'button' && textOf(n) === '立即交接启动')[0].props.onClick();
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
