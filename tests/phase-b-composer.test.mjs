import assert from 'node:assert/strict';
import test from 'node:test';
import { createSubmission } from '../src/ui/web/dispatch.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createHomeComposer } from '../src/ui/shared/home-composer.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { DEFINITIVE_REFUSALS } from '../src/ui/shared/receipt.mjs';
import { parseVerifyCommands } from '../src/ui/shared/verify-commands.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const byClass = (tree, cls) => findAll(tree, n => n.props.className?.split(' ').includes(cls));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function makeStore(t, overrides = {}) {
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.state.settings = createDefaultSettings();
  for (const p of Object.values(store.state.settings.platforms)) p.enabled = true;
  store.state.modelCatalog = {
    codex: [{ id: 'gpt-a', label: 'GPT A', efforts: ['low', 'high'] }],
    claude: [{ id: 'opus', label: 'Opus', efforts: ['high'] }]
  };
  if (overrides.templatesV1) {
    store.state.status = { ...(store.state.status || {}), capabilities: { templatesV1: true } };
  }
  const calls = [];
  const sent = [];
  let templates = overrides.templates || [
    { id: 'cross-review', builtin: true, name: '跨家审查', whenToUse: '让另一家模型只读检查改动' },
    { id: 'tpl_1', builtin: false, name: '文档校对', whenToUse: '检查文档错别字与结构', backend: 'claude', permission: 'read-only', worktree: false }
  ];
  store.request = async (method, params) => {
    calls.push({ method, params });
    if (overrides.request) {
      const custom = await overrides.request(method, params, { templates, setTemplates: next => { templates = next; } });
      if (custom !== undefined) return custom;
    }
    if (method === 'workspaces.recent') return { workspaces: [{ path: '/work/app', label: 'app' }] };
    if (method === 'workspaces.gitStatus') return overrides.gitStatus || { isRepo: true, dirtyTracked: 0, untracked: 0 };
    if (method === 'templates.list') return { templates };
    if (method === 'templates.resolve') {
      if (params.id === 'cross-review') {
        return {
          backend: 'codex', model: 'gpt-a', effort: 'high', permission: 'read-only',
          worktree: false, isolateMemory: true, instructions: '请逐行审查变更并指出风险。'
        };
      }
      return {
        backend: 'claude', model: 'opus', effort: 'high', permission: 'read-only',
        worktree: false, isolateMemory: false, instructions: '请检查文档表述是否清晰。'
      };
    }
    if (method === 'templates.save') {
      const created = { id: 'tpl_new', builtin: false, ...params };
      templates = [...templates, created];
      return { template: created };
    }
    if (method === 'templates.remove') {
      templates = templates.filter(item => item.id !== params.id);
      return { removed: true };
    }
    if (method === 'runs.start') {
      sent.push(params);
      return { sessionId: 's1', runId: 'r1' };
    }
    return {};
  };
  store.loadStatus = store.loadProbes = store.loadSettings = store.refreshSessions = async () => {};
  return { store, calls, sent };
}

function setupHome(t, overrides = {}) {
  const harness = createMiniReact();
  const { R, expand, flushEffects } = harness;
  const UI = createUiKit({ React: R });
  const Widgets = createSharedWidgets(UI);
  const { store, calls, sent } = makeStore(t, overrides);
  const HomeComposer = createHomeComposer({ UI, Widgets });
  const memory = { getItem: () => null, setItem() {} };
  const once = extra => expand(R.createElement(HomeComposer, {
    store, surface: 'web', storage: memory, ...overrides.props, ...extra
  }));
  const render = (extra = {}) => { once(extra); flushEffects(); return once(extra); };
  return { render, store, calls, sent, HomeComposer, ...harness };
}

function setupDialog(t, overrides = {}) {
  const harness = createMiniReact();
  const { R, expand, flushEffects } = harness;
  const { store, calls, sent } = makeStore(t, overrides);
  const NewRunDialog = createNewRunDialog({ React: R });
  const memory = { getItem: () => null, setItem() {} };
  const once = extra => expand(R.createElement(NewRunDialog, {
    store, surface: 'web', storage: memory, autoFocus: false, onClose() {}, ...overrides.props, ...extra
  }));
  const render = (extra = {}) => { once(extra); flushEffects(); return once(extra); };
  return { render, store, calls, sent, ...harness };
}

test('parseVerifyCommands splits shell-quoted argv and rejects shell syntax and >8 commands', () => {
  assert.deepEqual(parseVerifyCommands('  \n\n  '), { ok: true, commands: [], error: '' });
  const ok = parseVerifyCommands(`npm test\nnode --test "tests/my file.test.mjs" 'arg with space'`);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.commands, [
    { argv: ['npm', 'test'] },
    { argv: ['node', '--test', 'tests/my file.test.mjs', 'arg with space'] }
  ]);

  for (const bad of [
    'npm test | head',
    'npm test > out.txt',
    'cat < in.txt',
    'npm test && echo ok',
    'npm test; echo ok',
    'echo `whoami`',
    'echo $HOME',
    'echo "$HOME"',
    'node -e "unclosed',
    'npm test ""'
  ]) {
    const res = parseVerifyCommands(bad);
    assert.equal(res.ok, false, `should reject: ${bad}`);
    assert.match(res.error, /[\u4e00-\u9fa5]/, `error should be Chinese for: ${bad}`);
  }

  const nine = Array.from({ length: 9 }, (_, i) => `echo ${i}`).join('\n');
  const tooMany = parseVerifyCommands(nine);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /8/);
});

test('DEFINITIVE_REFUSALS includes dirty-source-requires-choice, verify-invalid-input and all template-* codes', () => {
  for (const code of [
    'dirty-source-requires-choice',
    'verify-invalid-input',
    'template-not-found',
    'template-invalid',
    'template-name-taken',
    'template-limit',
    'template-builtin',
    'template-on-resume',
    'template-locked',
    'template-no-reviewer',
    'template-family-unknown',
    'template-on-resume'
  ]) {
    assert.equal(DEFINITIVE_REFUSALS.has(code), true, `missing definitive refusal: ${code}`);
  }
});

test('HomeComposer hides template button without templatesV1 and places it left of model picker when enabled', async t => {
  const withoutCap = setupHome(t, { templatesV1: false });
  withoutCap.render(); await tick();
  assert.equal(findByTestId(withoutCap.render(), 'agysub-home-template'), null);

  const withCap = setupHome(t, { templatesV1: true });
  withCap.render(); await tick();
  const tree = withCap.render();
  const bar = byClass(tree, 'asub-home-bar')[0];
  const testIds = findAll(bar, n => n.props?.['data-testid']).map(n => n.props['data-testid']);
  assert.equal(testIds.indexOf('agysub-home-template') >= 0, true);
  assert.equal(testIds.indexOf('agysub-home-template') < testIds.indexOf('agysub-home-model'), true);
});

test('HomeComposer applies cross-review template, locks read-only + isolateMemory, keeps instructions separate, and persists in draft', async t => {
  const { render, calls, sent, unmount } = setupHome(t, { templatesV1: true });
  render(); await tick(); render();

  // Open template menu
  findByTestId(render(), 'agysub-home-template').props.onClick();
  await tick();
  const menuTree = render();
  const menuText = textOf(menuTree);
  assert.match(menuText, /内置/);
  assert.match(menuText, /我的模板/);
  assert.match(menuText, /让另一家模型只读检查改动/);

  // Pick cross-review
  const crossBtn = findAll(menuTree, n => n.type === 'button' && n.props['data-testid'] === 'agysub-template-item-cross-review')[0];
  crossBtn.props.onClick();
  await tick();
  const afterResolve = render();
  assert.ok(calls.some(c => c.method === 'templates.resolve' && c.params.id === 'cross-review'));
  assert.match(textOf(findByTestId(afterResolve, 'agysub-home-template')), /模板：跨家审查/);
  assert.equal(findByTestId(afterResolve, 'agysub-home-permission').props.disabled, true);
  assert.match(textOf(afterResolve), /只读.*隔离|隔离.*只读/);

  // Type prompt and test draft persistence across unmount/remount
  byClass(afterResolve, 'asub-home-input')[0].props.onChange({ target: { value: '\n  检查登录鉴权逻辑\n补充边界用例' } });
  render();
  unmount();
  assert.equal(byClass(render(), 'asub-home-send')[0].props.disabled, true, 'wait for template list');
  await tick();
  const remounted = render();
  assert.match(textOf(findByTestId(remounted, 'agysub-home-template')), /模板：跨家审查/);

  // Submit
  byClass(remounted, 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].template, undefined, 'UI must not pass template param');
  assert.equal(sent[0].title, undefined);
  assert.equal(sent[0].instructions, '请逐行审查变更并指出风险。');
  assert.equal(sent[0].isolateMemory, true);
  assert.equal(sent[0].permission, 'read-only');
  assert.equal(sent[0].prompt, '\n  检查登录鉴权逻辑\n补充边界用例');

  // Clear template ("不用模板") unlocks permission
  findByTestId(render(), 'agysub-home-template').props.onClick();
  await tick();
  findByTestId(render(), 'agysub-template-clear').props.onClick();
  assert.equal(findByTestId(render(), 'agysub-home-permission').props.disabled, false);
  assert.match(textOf(findByTestId(render(), 'agysub-home-template')), /^模板$/);
});

test('HomeComposer saves current settings as template without verifyCommands and deletes user template with two-step confirm', async t => {
  const { render, calls } = setupHome(t, { templatesV1: true });
  render(); await tick(); render();

  // Add a verify command to ensure it is NOT sent to templates.save
  findByTestId(render(), 'agysub-verify-toggle').props.onClick();
  findByTestId(render(), 'agysub-verify-input').props.onChange({ target: { value: 'npm test' } });

  // Open template menu -> Save as template
  findByTestId(render(), 'agysub-home-template').props.onClick();
  await tick();
  findByTestId(render(), 'agysub-template-save-open').props.onClick();
  const modal = findByTestId(render(), 'agysub-save-template-modal');
  assert.ok(modal, 'save template modal should open');

  const nameInput = findAll(modal, n => n.type === 'input' && n.props.name === 'templateName')[0];
  const whenInput = findAll(modal, n => n.type === 'input' && n.props.name === 'whenToUse')[0];
  const instrInput = findAll(modal, n => n.type === 'textarea' && n.props.name === 'instructions')[0];
  nameInput.props.onChange({ target: { value: '安全巡检' } });
  whenInput.props.onChange({ target: { value: '上线前检查' } });
  instrInput.props.onChange({ target: { value: '重点检查鉴权与注入风险' } });

  findByTestId(render(), 'agysub-save-template-modal').props.onSubmit({ preventDefault() {} });
  await tick();
  const saveCall = calls.find(c => c.method === 'templates.save');
  assert.ok(saveCall);
  assert.equal(saveCall.params.name, '安全巡检');
  assert.equal(saveCall.params.whenToUse, '上线前检查');
  assert.equal(saveCall.params.instructions, '重点检查鉴权与注入风险');
  assert.equal('verifyCommands' in saveCall.params, false, 'must not include verifyCommands');
  assert.equal(findByTestId(render(), 'agysub-save-template-modal'), null, 'modal closes after save');

  // Two-step delete confirmation for user template tpl_1
  findByTestId(render(), 'agysub-home-template').props.onClick();
  await tick();
  findByTestId(render(), 'agysub-template-delete-tpl_1').props.onClick();
  assert.equal(calls.some(c => c.method === 'templates.remove'), false, 'first click must not delete');
  findByTestId(render(), 'agysub-template-delete-confirm-tpl_1').props.onClick();
  await tick();
  assert.ok(calls.some(c => c.method === 'templates.remove' && c.params.id === 'tpl_1'));
});

test('HomeComposer renders plain Chinese errors for template-* error codes', async t => {
  const { render } = setupHome(t, {
    templatesV1: true,
    request: async method => {
      if (method === 'templates.resolve') {
        throw Object.assign(new Error('template-no-reviewer'), { code: 'template-no-reviewer' });
      }
      return undefined;
    }
  });
  render(); await tick(); render();
  findByTestId(render(), 'agysub-home-template').props.onClick();
  await tick();
  findByTestId(render(), 'agysub-template-item-cross-review').props.onClick();
  await tick();
  assert.match(textOf(render()), /没有可用的其他后端|没有不同家/);
  assert.equal(findAll(render(), n => n.props.role === 'alert').length, 1);
  findByTestId(render(), 'agysub-template-clear').props.onClick();
  assert.equal(findAll(render(), n => n.props.role === 'alert').length, 0);
});

test('HomeComposer validates verify commands and enforces dirty-repo worktree choice including submit-time fallback', async t => {
  let startCount = 0;
  const { render, sent } = setupHome(t, {
    gitStatus: { isRepo: true, dirtyTracked: 2, untracked: 1 },
    request: async (method, params) => {
      if (method === 'runs.start') {
        startCount++;
        sent.push(params);
        return { sessionId: 's1', runId: 'r1' };
      }
      return undefined;
    }
  });
  render(); await tick(); render();
  byClass(render(), 'asub-home-input')[0].props.onChange({ target: { value: '修复登录' } });

  // Verify commands collapsed by default
  assert.equal(findByTestId(render(), 'agysub-verify-input'), null);
  findByTestId(render(), 'agysub-verify-toggle').props.onClick();
  findByTestId(render(), 'agysub-verify-input').props.onChange({ target: { value: 'npm test | cat' } });
  byClass(render(), 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.equal(startCount, 0, 'invalid verify command blocks submit');
  assert.match(textOf(findByTestId(render(), 'agysub-verify-error')), /管道/);

  // Fix verify command
  findByTestId(render(), 'agysub-verify-input').props.onChange({ target: { value: 'npm test\nnode --test "a b.test.mjs"' } });

  // Enable worktree -> dirty choice appears
  findByTestId(render(), 'agysub-home-worktree').props.onClick();
  render(); await tick();
  const dirtyTree = render();
  const dirtyBox = findByTestId(dirtyTree, 'agysub-dirty-worktree-choice');
  assert.ok(dirtyBox, 'dirty worktree choice should appear');
  assert.match(textOf(dirtyBox), /新文件不会带过去/);

  // Cannot submit before choosing worktreeBase
  byClass(dirtyTree, 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.equal(startCount, 0, 'must choose worktreeBase before submitting');

  // Choose snapshot and submit
  findByTestId(render(), 'agysub-worktree-base-snapshot').props.onClick();
  byClass(render(), 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.equal(startCount, 1);
  assert.equal(sent[0].worktree, true);
  assert.equal(sent[0].worktreeBase, 'snapshot');
  assert.deepEqual(sent[0].verifyCommands, [
    { argv: ['npm', 'test'] },
    { argv: ['node', '--test', 'a b.test.mjs'] }
  ]);
});

test('HomeComposer expands dirty-repo choice in-place when runs.start returns dirty-source-requires-choice', async t => {
  let attempts = 0;
  const { render, sent } = setupHome(t, {
    gitStatus: { isRepo: true, dirtyTracked: 0, untracked: 0 },
    request: async (method, params) => {
      if (method === 'runs.start') {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('dirty'), { code: 'dirty-source-requires-choice' });
        }
        sent.push(params);
        return { sessionId: 's2', runId: 'r2' };
      }
      return undefined;
    }
  });
  render(); await tick(); render();
  byClass(render(), 'asub-home-input')[0].props.onChange({ target: { value: '补测试' } });
  findByTestId(render(), 'agysub-home-worktree').props.onClick();
  await tick();
  assert.equal(findByTestId(render(), 'agysub-dirty-worktree-choice'), null);

  // First submit hits dirty-source-requires-choice
  byClass(render(), 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.ok(findByTestId(render(), 'agysub-dirty-worktree-choice'), 'choice should expand in-place');

  // Pick head ("不带") and resubmit
  findByTestId(render(), 'agysub-worktree-base-head').props.onClick();
  byClass(render(), 'asub-home-card')[0].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].worktreeBase, 'head');
});

test('NewRunDialog supports verify commands and dirty-repo choice without duplicating template menu', async t => {
  const { render, sent } = setupDialog(t, {
    templatesV1: true,
    gitStatus: { isRepo: true, dirtyTracked: 1, untracked: 0 },
    props: { draft: { cwd: '/work/app', prompt: '跑回归', worktree: true } }
  });
  render(); await tick();
  const tree = render();
  assert.equal(findByTestId(tree, 'agysub-home-template'), null, 'NewRunDialog must not duplicate template menu');
  assert.ok(findByTestId(tree, 'agysub-dirty-worktree-choice'), 'NewRunDialog shows dirty worktree choice');
  assert.match(textOf(findByTestId(tree, 'agysub-dirty-worktree-choice')), /新文件不会带过去/);

  // Expand verify commands in NewRunDialog
  assert.equal(findByTestId(tree, 'agysub-verify-input'), null);
  findByTestId(tree, 'agysub-verify-toggle').props.onClick();
  findByTestId(render(), 'agysub-verify-input').props.onChange({ target: { value: 'npm run lint' } });
  findByTestId(render(), 'agysub-worktree-base-head').props.onClick();

  findByTestId(render(), 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].worktreeBase, 'head');
  assert.deepEqual(sent[0].verifyCommands, [{ argv: ['npm', 'run', 'lint'] }]);
});

async function composer(t, options = {}) {
  const h = setupHome(t, { templatesV1: true, ...options });
  const { render } = h;
  const get = key => findByTestId(render(), 'agysub-' + key);
  const click = key => get(key).props.onClick({ stopPropagation() {} });
  const input = () => byClass(render(), 'asub-home-input')[0];
  const submit = async () => { byClass(render(), 'asub-home-card')[0].props.onSubmit({ preventDefault() {} }); await tick(); };
  const pick = async (key = 'cross-review') => { click('home-template'); click('template-item-' + key); await tick(); render(); };
  const row = name => byClass(render(), 'asub-pick-row').find(x => textOf(x).startsWith(name)).props.onClick();
  render(); await tick(); render();
  input().props.onChange({ target: { value: '原任务' } });
  return { ...h, get, click, input, pick, submit, row };
}

for (const review of [false, true]) test('lost receipt restores exact submission and locks, review=' + review, async t => {
  const requests = [];
  const submission = createSubmission({ async request(method, params) {
    requests.push(params);
    if (requests.length === 1) throw Error('timeout');
    return { runId: 'r', sessionId: 's' };
  } });
  const h = await composer(t, { props: { submission }, request: (m, p) =>
    !review && m === 'templates.resolve' ? { backend: 'codex', permission: 'workspace-exec', instructions: '先测试' } : undefined });
  await h.pick(review ? 'cross-review' : 'tpl_1');
  const raw = "npm test\r\nnode 'a b'";
  if (!review) {
    h.click('verify-toggle');
    h.get('verify-input').props.onChange({ target: { value: raw } });
  }
  await h.submit();
  const [draft] = submission.unconfirmed();
  const d = setupDialog(t, { templatesV1: true, props: { submission, draft } });
  d.render(); await tick();
  const tree = d.render();
  if (review) assert.equal(findAll(tree, n => n.props.name === 'permission')[0].props.disabled, true);
  else assert.equal(findByTestId(tree, 'agysub-verify-input')?.props.value, raw);
  assert.equal(draft.prompt, '原任务');
  assert.equal(draft.activeTemplate.id, review ? 'cross-review' : 'tpl_1');
  findByTestId(tree, 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
  await tick();
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(submission.unconfirmed().length, 0);
});

test('resolve blocks shortcuts and ignores a reply after cancel or directory change', async t => {
  for (const cancel of [true,false]) {
    const gate = Promise.withResolvers();
    const h = await composer(t, { request: m => m === 'templates.resolve' ? gate.promise : undefined });
    await h.pick();
    h.input().props.onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
    await tick();
    assert.equal(h.sent.length, 0);
    if (cancel) h.click('template-clear');
    else {
      h.click('home-cwd');
      findAll(h.render(), n => n.props['aria-label'] === '工作目录路径')[0].props.onChange({ target: { value: '/B' } });
    }
    gate.resolve({ backend: 'claude', instructions: 'stale' }); await tick();
    await h.submit();
    assert.equal(h.sent[0].backend, 'codex');
    assert.equal(h.sent[0].instructions, undefined);
  }
});

test('workbench review explains routing, scoped review freezes host and backend, verification needs execution', async t => {
  const h = await composer(t);
  await h.pick();
  assert.match(textOf(h.render()), /没有主代理，按默认后端选/);
  h.click('home-template'); h.click('template-clear');
  h.click('home-host'); h.row('Claude');
  h.click('home-model'); h.row('GPT A');
  await h.pick();
  assert.deepEqual(h.calls.filter(c => c.method === 'templates.resolve').at(-1).params, { id: 'cross-review', hostKind: 'claude' });
  assert.ok(h.get('home-host').props.disabled);
  h.click('home-model');
  assert.ok(findAll(byClass(h.render(),'asub-seg')[0], n => n.type === 'button').every(n => n.props.disabled));
  h.click('verify-toggle');
  h.get('verify-input').props.onChange({ target: { value: 'npm test' } });
  await h.submit();
  assert.equal(h.sent.length, 0);
  assert.match(textOf(h.render()), /编辑与命令/);
});

test('cancel restores the original profile across templates, empty backend chooses default', async t => {
  const h = await composer(t, { request: (m,p) => m === 'templates.resolve' && p.id === 'tpl_1'
    ? { backend: '', permission: 'workspace-exec', worktree: false } : undefined });
  h.click('home-model'); h.row('GPT A');
  h.click('home-worktree');
  await h.pick();
  h.unmount(); h.render(); await tick(); h.render();
  h.click('home-model');
  findAll(byClass(h.render(),'asub-seg')[0], n => n.type === 'button' && textOf(n) === 'Claude')[0].props.onClick();
  await h.pick('tpl_1');
  assert.match(textOf(h.get('home-model')), /Codex/);
  h.click('home-template'); h.click('template-clear');
  await h.submit();
  assert.equal(h.sent[0].model, 'gpt-a');
  assert.equal(h.sent[0].permission, 'workspace-exec');
  assert.equal(h.sent[0].worktree, true);
});

test('Gemini Desktop cannot enable a worktree', async t => {
  const h = await composer(t);
  h.click('home-model');
  findAll(byClass(h.render(),'asub-seg')[0], n => n.props.title?.startsWith('Gemini Desktop'))[0].props.onClick();
  assert.ok(!h.get('home-worktree') || h.get('home-worktree').props.disabled);
});

test('deleted template and missing capability clear stale draft but keep user text', async t => {
  for (const old of [false, true]) {
    let removed = false;
    const h = await composer(t, { request: m => m === 'templates.list' && removed ? { templates: [] } : undefined });
    await h.pick('tpl_1'); h.unmount(); removed = true;
    if (old) h.store.state.status = { capabilities: {} };
    h.render(); await tick(); h.render();
    assert.match(textOf(h.render()), /已删除|不支持模板/);
    await h.submit();
    assert.equal(h.sent[0].prompt, '原任务');
    assert.equal(h.sent[0].instructions, undefined);
  }
});

test('a dirty folder cannot provide choices for the next folder while loading', async t => {
  const gate = Promise.withResolvers();
  const h = await composer(t, { request: (m,p) => m === 'workspaces.gitStatus'
    ? p.cwd === '/B' ? gate.promise : { isRepo:true, dirtyTracked: 1 } : undefined });
  h.click('home-worktree'); h.render(); await tick();
  assert.ok(h.get('dirty-worktree-choice'));
  h.click('home-cwd');
  findAll(h.render(),n => n.props['aria-label'] === '工作目录路径')[0].props.onChange({ target: { value: '/B' } });
  assert.equal(h.get('dirty-worktree-choice'), null);
  gate.resolve({ isRepo:true, dirtyTracked:0 }); await tick();
  await h.submit();
  assert.equal(h.sent[0].worktreeBase, undefined);
});

test('escaping, CRLF, invalid Unicode, and byte limits', () => {
  assert.deepEqual(parseVerifyCommands("echo x\\ \r\n\r\nnode \"a\\\"b\"").commands,
    [{ argv: ['echo','x '] }, { argv: ['node','a"b'] }]);
  for (const input of ['echo \ud800','a '.repeat(65),'a'.repeat(4097),('中'.repeat(4000)+' ').repeat(3)])
    assert.equal(parseVerifyCommands(input).ok, false);
});

test('delete confirmation is cancelled on closing the picker', async t => {
  const h = await composer(t);
  h.click('home-template'); h.click('template-delete-tpl_1');
  assert.ok(h.get('template-delete-confirm-tpl_1'));
  h.click('home-template'); h.render(); h.click('home-template');
  assert.equal(h.get('template-delete-confirm-tpl_1'), null);
});

test('a late backend change invalidates template resolution', async t => {
  const gate = Promise.withResolvers();
  const h = await composer(t, { request: m => m === 'templates.resolve' ? gate.promise : undefined });
  await h.pick();
  h.click('home-model');
  findAll(byClass(h.render(), 'asub-seg')[0], n => n.type === 'button' && textOf(n) === 'Claude')[0].props.onClick();
  gate.resolve({ backend: 'codex', instructions: 'old' }); await tick();
  await h.submit();
  assert.equal(h.sent[0].backend, 'claude');
  assert.equal(h.sent[0].instructions, undefined);
});

test('Escape cancels deletion first and save dialog focuses name then returns to trigger', async t => {
  const h = await composer(t);
  const esc = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
  h.click('home-template'); h.click('template-delete-tpl_1');
  byClass(h.render(), 'asub-tpl-menu')[0].props.onKeyDown(esc);
  assert.ok(h.get('template-delete-tpl_1'));
  const focus = [];
  h.get('home-template').props.ref.current = { focus: () => focus.push('trigger') };
  h.click('template-save-open');
  const tree = h.expand(h.R.createElement(h.HomeComposer, { store: h.store, surface: 'web' }));
  findByTestId(tree, 'agysub-save-template-modal').props.ref.current = {
    querySelector: selector => ({ focus: () => focus.push(selector) })
  };
  h.flushEffects();
  h.get('save-template-modal').props.onKeyDown(esc); h.render();
  assert.deepEqual(focus, ['[name="templateName"]', 'trigger']);
});

test('a renamed template stops sidebar dispatch and keeps the task text', async t => {
  let renamed = false;
  const h = await composer(t, { props: { embedded: true }, request: method => method === 'templates.list' && renamed
    ? { templates: [{ id: 'tpl_1', name: '新名称' }] } : undefined });
  await h.pick('tpl_1');
  renamed = true;
  await h.submit();
  assert.equal(h.sent.length, 0);
  assert.match(textOf(h.render()), /改名|更名/);
  assert.equal(h.input().props.value, '原任务');
});

test('another window deleting the active template aborts submit even without remount', async t => {
  let removed = false;
  const h = await composer(t, { request: method => method === 'templates.list' && removed ? { templates: [] } : undefined });
  await h.pick('tpl_1');
  removed = true;
  await h.submit();
  assert.equal(h.sent.length, 0);
  assert.match(textOf(h.render()), /已删除/);
  assert.equal(h.input().props.value, '原任务');
});

test('late dirty status from the previous directory is ignored', async t => {
  const gate = Promise.withResolvers();
  const h = await composer(t, { request: (m, p) => m === 'workspaces.gitStatus'
    ? p.cwd === '/B' ? { isRepo: true, dirtyTracked: 0 } : gate.promise : undefined });
  h.click('home-worktree'); h.render();
  h.click('home-cwd');
  findAll(h.render(), n => n.props['aria-label'] === '工作目录路径')[0].props.onChange({ target: { value: '/B' } });
  h.render(); await tick();
  gate.resolve({ isRepo: true, dirtyTracked: 1 }); await tick();
  assert.equal(h.get('dirty-worktree-choice'), null);
});

test('accepted UI review with a lost reply reuses one SQLite run and one instruction prefix', async t => {
  const { fixture, until } = await import('./m1-harness.mjs');
  const { UiRpcRouter } = await import('../src/core/ui-router.mjs');
  const launches = [];
  const { orch, cwd, finish } = await fixture(t, ctx => { launches.push(ctx); });
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore: orch.settingsStore });
  const rpc = async (method, params) => {
    const reply = await router.invoke({ method, params }, { hostKind: 'workbench' });
    if (reply.error) throw Object.assign(new Error(reply.error), { code: reply.code });
    return reply;
  };
  const accepted = [];
  const submission = createSubmission({ async request(method, params) {
    const reply = await rpc(method, params);
    accepted.push(reply);
    if (accepted.length === 1) throw Error('lost response after acceptance');
    return reply;
  } });
  const options = { templatesV1: true, props: { submission }, request: (method, params) =>
    method === 'workspaces.recent' ? { workspaces: [{ path: cwd }] } : rpc(method, params) };
  const h = await composer(t, options);
  await h.pick();
  await h.submit();
  await until(() => submission.unconfirmed().length);
  const [draft] = submission.unconfirmed();
  const row = await finish(accepted[0]);
  assert.equal(row.promptSummary, '原任务');
  assert.equal(row.permission, 'read-only');
  assert.equal(row.memoryIsolated, true);
  const d = setupDialog(t, { ...options, props: { submission, draft } });
  d.render(); await tick();
  findByTestId(d.render(), 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
  await until(() => accepted.length === 2);
  assert.equal(accepted[1].runId, accepted[0].runId);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].prompt, draft.instructions + '\n\n---\n\n原任务');
});

test('cancel keeps what was changed after the template was chosen', async t => {
  const h = await composer(t, { request: (m, p) => m === 'templates.resolve' && p.id === 'tpl_1'
    ? { backend: 'claude', permission: 'workspace-exec', worktree: false } : undefined });
  await h.pick('tpl_1');
  h.click('home-permission'); h.row('只读');
  h.click('home-template'); h.click('template-clear');
  await h.submit();
  assert.equal(h.sent[0].backend, 'codex');
  assert.equal(h.sent[0].permission, 'read-only');
});
