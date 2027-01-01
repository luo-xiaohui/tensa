import test from 'node:test';
import assert from 'node:assert/strict';
import React, {createElement as h} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getUiLocale, setUiPreference, t } from '../src/i18n/ui.mjs';
import { createSettingsIndex } from '../src/ui/shared/settings-index.mjs';
import { renderQuotaStrip } from '../src/ui/native/components/quota-strip.mjs';
import { createNewRunDialog, createNewRunForm, verifyPanel, verifyToggle } from '../src/ui/shared/new-run-dialog.mjs';
import { parseVerifyCommands } from '../src/ui/shared/verify-commands.mjs';
import { usageChart } from '../src/ui/shared/usage-insights-model.mjs';
import { createTurnViews, useTurnRefs, useTurnState } from '../src/ui/native/components/workspace-turn.mjs';
import { createWorkspaceSidebar } from '../src/ui/native/components/workspace-sidebar.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createSubmission } from '../src/ui/web/dispatch.mjs';
import { createReceiptLedger } from '../src/ui/shared/receipt.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createMiniReact, createStore, findByTestId, textOf, findAll } from './gemini-settings-harness.mjs';
import { explainFailure, knownFailureCodes } from '../src/shared/failure-guide.mjs';
import { displayFailure } from '../src/i18n/legacy.mjs';

test('English navigation, quota, usage and verification command errors', () => {
  setUiPreference('en');
  const nav = renderToStaticMarkup(h(createSettingsIndex(React)));
  for (const label of ['Status','Usage','Defaults','Backends','Storage','Advanced']) assert.ok(nav.includes(label),label);
  const quota = renderToStaticMarkup(renderQuotaStrip(h, {backendHealth: {codex:{quota:{windows:[
    {label:'5h',usedPercent:36,resetLabel:'明天 13:30'}
  ]}}}}));
  assert.match(quota,/64% left/);
  assert.match(quota,/tomorrow 13:30/i);
  const chart = usageChart([{day:'2027-01-01',backend:'codex',runs:2}], 'runs','2027-01-01');
  assert.equal(chart.bars[0].title,'Jan 1');
  const form = {verifyCommands:[],verifyText:'npm test\n\na && b',verifyOpen:true};
  form.verifyError = parseVerifyCommands(form.verifyText).error;
  const verify = renderToStaticMarkup(h('div',null,verifyToggle(h,form),verifyPanel(h,form)));
  assert.match(verify,/Line 3/);
  assert.doesNotMatch(nav+quota+verify,/\p{Script=Han}/u);
  setUiPreference('zh-CN');
  assert.equal(parseVerifyCommands(form.verifyText).error,'第 3 行包含 &&，请拆成多行，每行写一条命令。');
});

test('sidebar keeps session ids, titles, status marks, and history controls', () => {
  const UI = createUiKit({ React });
  const { renderSidebar } = createWorkspaceSidebar({UI,store:{state:{}},adapter:{embedded:true}});
  function render(title, count) {
    const list = [{sessionId:'s',title,backend:'codex',latestRunStatus:'completed'}];
    return renderToStaticMarkup(renderSidebar({
      filters:{search:'',searchHidden:true}, pages:{filteredSessions:list, recent:{}, archive:{}},
      groups:{}, scroll:{}, drawer:{histPanelIdRef:{current:'a'}},
      archiveAction:{batch:{},renderArchiveError:()=>null},
      keyboard:{sections:[{key:'已结束',title:'已结束',list}],ids:['s']},
      embeddedSweep:{sweptCount:count,canSweep:true}
    }));
  }
  setUiPreference('zh-CN');
  const zh = render('Review',1);
  setUiPreference('en');
  const en = render('Review',1);
  assert.match(zh,/显示收起的 1 个历史会话/);
  assert.match(en,/Show 1 hidden session"/);
  assert.doesNotMatch(en,/\p{Script=Han}/u);
  const controls = /(?:data-testid|data-kind|id|aria-selected)="[^"]*"/g;
  assert.deepEqual(en.match(controls),zh.match(controls));
  const mixed = render("确认归档", 2);
  assert.match(mixed, /确认归档/);
  assert.match(mixed, /Show 2 hidden sessions/);
});

test('cached turns and failure advice translate, model and external text stay intact', () => {
  const UI = createUiKit({React});
  const store = {state:{runEvents:new Map()},getRunEventsGeneration:()=>1};
  const Widgets = {NativeMarkdownView:({markdown})=>h('pre',null,markdown)};
  const {prepareTurns} = createTurnViews({UI,Widgets,store});
  const runs = [
    {runId:'old',turn:17,backend:'codex',status:'completed',permission:'read-only',finalText:'Answer'},
    {runId:'new',turn:18,backend:'codex',status:'failed',errorCode:'codex-turn-failed',errorMessage:'External'}
  ];
  function Turns() {
    return prepareTurns({view:{latestRun:runs[1]},runs,latestEvents:[],state:useTurnState(React),refs:useTurnRefs(React),recovery:'retry'})();
  }
  setUiPreference('zh-CN');
  const zh = renderToStaticMarkup(h(Turns));
  assert.match(zh,/第 17 轮/);
  setUiPreference('en');
  const en = renderToStaticMarkup(h(Turns));
  assert.match(en,/Turn 17/);
  assert.match(en,/Edit &amp; retry/);
  assert.doesNotMatch(en,/\p{Script=Han}/u);
  runs[0].finalText = '已完成推理\n```\n剩 50%\n```';
  runs[1].errorMessage = '5 分钟后重试';
  const mixed = renderToStaticMarkup(h(Turns));
  for (const run of runs) assert.ok(mixed.includes(run.finalText || run.errorMessage));
  for (const code of knownFailureCodes()) {
    for (const sent of ['sent','unknown','not-sent','followup-not-sent']) {
      const raw = explainFailure({backend:'gemini-desktop',status:'failed',errorCode:code},
        [{type:'delivery_warning',payload:{code:'failure-evidence',sent,textWritten:true}}]);
      const shown = displayFailure(raw,t);
      for (const key of ['action','sent','retrySafe']) assert.equal(shown[key],raw[key]);
      assert.doesNotMatch(shown.what + shown.next + (shown.sentText || ''),/\p{Script=Han}/u,code);
    }
  }
});

test('usage renders loaded chart, table and both All filters with the same choices', async () => {
  const {R,expand,flushEffects} = createMiniReact();
  const cells = ['claude','codex'].map(backend=>({day:'2027-01-01',backend,model:'Test',runs:1,completed:1,
    unfinished:0,stopped:0,durationMs:135*60000,totalTokens:50,inputTokens:10,cacheReadTokens:10,cacheCreateTokens:0,costUsd:0.0032}));
  cells[0].model = 'active';
  cells[1].model = 'claude-opus-4';
  const Panel = createUsageInsightsPanel({R,h:R.createElement,store:{request:async()=>({cells,range:{untilDay:cells[0].day,days:2}})}});
  const render = () => expand(R.createElement(Panel));
  setUiPreference('zh-CN');
  render();
  flushEffects();
  await Promise.resolve();
  findByTestId(render(), 'agysub-usage-sort-name').props.onClick();
  const zh = render();
  setUiPreference('en');
  const en = render();
  const visible = textOf(en) + findAll(en,n=>!!n.props).map(n=>n.props.title || n.props['aria-label']).join('');
  assert.doesNotMatch(visible,/\p{Script=Han}/u);
  assert.match(visible,/Jan 1/);
  assert.match(visible,/Daily tokens/);
  assert.equal(textOf(findByTestId(en,'agysub-usage-range-all')),'All time');
  assert.equal(textOf(findByTestId(en,'agysub-usage-only-all')),'All');
  const buttons = tree => findAll(tree,n=>n.type==='button').map(n=>[n.props['data-testid'],n.props['aria-pressed'],n.props.disabled]);
  assert.deepEqual(buttons(en),buttons(zh));
  const order = tree => findAll(tree, n => n.type === 'tr').map(n => n.props.key);
  assert.deepEqual(order(en), order(zh));
  const plot = () => findAll(render(), n => n.props?.className === 'asub-usage-plot')[0];
  assert.equal(plot().props.tabIndex, 0);
  plot().props.onFocus({ currentTarget: { matches: () => true } });
  const tip = () => textOf(findByTestId(render(), 'agysub-usage-tip'));
  const first = tip();
  plot().props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  assert.notEqual(tip(), first);
  plot().props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(tip(), first);
});

test('save in Defaults, keep the draft and reuse an unconfirmed receipt across locales', async ctx => {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({React:R});
  const store = createRpcStore({transport:line=>{
    const {id,method,params}=JSON.parse(line);
    assert.equal(method,'settings.save');
    store.receive(id,{settings:{...params.patch,version:params.expectedVersion+1}});
  }});
  ctx.after(()=>{ store.dispose(); settingsPage.open('health'); setUiPreference('zh-CN'); });
  Object.assign(store.state,createStore().store.state);
  store.state.settings.global.uiLanguage = 'auto';
  const {SettingsView} = createSettingsView({UI,store});
  settingsPage.open('global');
  setUiPreference('zh-CN');
  const view = () => expand(R.createElement(SettingsView));
  const useForm = createNewRunForm({React:R});
  const requests = [];
  const ledger = createReceiptLedger({scope:'test'});
  const submission = createSubmission({
    async request(method, params) {
      requests.push({ method, params });
      throw Object.assign(Error('Unknown'), { code: 'outcome-unknown' });
    }
  }, { ledger });
  let form;
  function Probe() {
    form = useForm({ store, draft: { backend: 'codex', cwd: '/Users/测试/全部' }, submission });
    return null;
  }
  const render = () => expand(R.createElement(Probe));
  render();
  form.editPrompt('确认归档');
  form.editVerifyText('git status');
  render();
  await form.handleSubmit();
  const select = findByTestId(view(),'agysub-ui-language');
  assert.equal(textOf(select),'跟随系统简体中文English');
  select.props.onChange({target:{value:'en'}});
  assert.equal(getUiLocale().language,'zh');
  findByTestId(view(),'agysub-settings-save').props.onClick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(getUiLocale().language,'en');
  assert.equal(textOf(findByTestId(view(),'agysub-settings-page-global')),'Defaults');
  render();
  assert.equal(form.prompt,'确认归档');
  assert.equal(form.verifyText,'git status');
  assert.match(form.error, /Task submission unconfirmed/);
  await form.handleSubmit();
  assert.equal(requests.length,2);
  assert.deepEqual(requests[0],requests[1]);
  assert.equal(requests[0].method, 'runs.start');
  assert.equal(requests[0].params.cwd, '/Users/测试/全部');
  assert.ok(requests[0].params.idempotencyKey);
  assert.equal(submission.unconfirmed().length, 1);
  assert.equal(submission.unconfirmed()[0].prompt, '确认归档');
  assert.equal(submission.unconfirmed()[0].verifyText, 'git status');
  assert.doesNotMatch(JSON.stringify(requests), /uiLanguage|locale/i);
  store.hostScoped = true;
  assert.equal(findByTestId(view(),'agysub-ui-language').props.disabled,true);
  store.handlePush({kind:'ui_language',uiLanguage:'zh-CN',settingsVersion:3});
  assert.equal(textOf(findByTestId(view(),'agysub-settings-page-global')),'默认策略');
});

test('dialog translates buttons and labels while preserving custom data', () => {
  const {store} = createStore();
  const Dialog = createNewRunDialog({React});
  setUiPreference('en');
  const render = draft => renderToStaticMarkup(h(Dialog,{store,draft}));
  for (const backend of Object.keys(store.state.settings.platforms)) {
    const html = render({ backend, cwd: '/project', verifyText: 'npm test' });
    assert.doesNotMatch(html, /\p{Script=Han}/u, backend);
  }
  const review = render({ activeTemplate: { id: 'cross-review', name: '跨家审查' } });
  assert.match(review, /Cross-review/);
  store.state.modelCatalog = { codex: [{ id: 'custom', label: '取消' }] };
  const mixed = render({ backend: 'codex', cwd: '/Users/测试/全部', prompt: '确认归档',
    activeTemplate: { id: 'custom', name: '运行状态' } });
  for (const text of ['Cancel', '确认归档', '取消 (custom)', '运行状态', '/Users/测试/全部']) assert.ok(mixed.includes(text), text);
});

test('a visible form error follows the language of the open dialog', async () => {
  const { R, expand } = createMiniReact();
  const { store } = createStore();
  const useForm = createNewRunForm({ React: R });
  let form;
  function Probe() {
    form = useForm({ store, draft: { backend: 'codex', cwd: '/project' } });
    return null;
  }
  const render = () => expand(R.createElement(Probe));
  setUiPreference('zh-CN');
  render();
  await form.handleSubmit();
  render();
  assert.equal(form.error, '请填写任务内容。');
  setUiPreference('en');
  render();
  assert.equal(form.error, 'Enter a prompt.');
});

test('weekly quota has a short English label and full reset time in the tip', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const render = () => renderToStaticMarkup(renderQuotaStrip(h, { backendHealth: { claude: { quota: { windows: [
    { id: 'primary', label: '5h', usedPercent: 10 },
    { label: '7d', usedPercent: 95, resetLabel: '明天 12:34' }
  ] } } } }));
  setUiPreference('en');
  const en = render();
  assert.match(en, /<small>7d · tomorrow 12:34<\/small>/);
  assert.match(en, /asub-hover-tip[^>]*>[^<]*Resets tomorrow 12:34/);
  setUiPreference('zh-CN');
  assert.match(render(), /<small>7 天 · 明天 12:34 重置<\/small>/);
});

test('failure cards follow the header diagnostics entry and preserve external details and send warnings', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const UI = createUiKit({ React });
  const store = { state: { runEvents: new Map() } };
  const { prepareTurns, renderError } = createTurnViews({ UI, Widgets: {}, store });
  const run = { runId: 'r', turn: 1, backend: 'codex', status: 'failed', errorCode: 'backend-error' };
  function Turns({ diagnosticsInMenu }) {
    return prepareTurns({ view: { latestRun: run, diagnosticsInMenu }, runs: [run], latestEvents: [],
      state: useTurnState(React), refs: useTurnRefs(React) })();
  }
  for (const language of ['zh-CN', 'en']) {
    setUiPreference(language);
    for (const diagnosticsInMenu of [false, true]) {
      const expected = language === 'en'
        ? diagnosticsInMenu ? /Diagnostics.*…/ : /Diagnostics.*top right/
        : diagnosticsInMenu ? /在「…」菜单打开运行诊断/ : /点右上角「诊断」看原因/;
      for (const errorCode of ['backend-error', 'native-helper-failed', 'codex-not-found']) {
        run.errorCode = errorCode;
        const card = renderToStaticMarkup(h(Turns, { diagnosticsInMenu }));
        const action = renderToStaticMarkup(renderError({ code: errorCode }, '', { diagnosticsInMenu }));
        for (const html of [card, action]) {
          assert.match(html, expected);
          assert.doesNotMatch(html, /tensa doctor/);
        }
      }
    }
  }
  Object.assign(run, { backend: 'gemini-desktop', errorCode: 'backend-error', errorMessage: 'External: tensa doctor' });
  const uncertain = renderToStaticMarkup(h(Turns));
  assert.match(uncertain, /External: tensa doctor/);
  assert.doesNotMatch(uncertain, /Diagnostics/);
});

for (const dirty of [false, true]) test(`language push refreshes full settings and preserves ${dirty ? 'edited' : 'clean'} drafts`, async ctx => {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const remote = createStore().store.state.settings;
  remote.global.uiLanguage = 'zh-CN';
  const saves = [];
  const store = createRpcStore({ transport(line) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'settings.save') saves.push(params);
    store.receive(id, { settings: structuredClone(remote) });
  } });
  ctx.after(() => { unmount(); store.dispose(); settingsPage.open('health'); setUiPreference('zh-CN'); });
  await store.loadSettings();
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  settingsPage.open('global');
  const view = () => { const tree = expand(R.createElement(SettingsView)); flushEffects(); return tree; };
  const field = () => findByTestId(view(), 'agysub-global-max-concurrent');
  const edit = () => field().props.onChange({ target: { value: '9' } });
  const save = () => findByTestId(view(), 'agysub-settings-save').props.onClick();
  view();
  await new Promise(resolve => setImmediate(resolve));
  view();
  if (dirty) edit();
  remote.version++;
  remote.global.uiLanguage = 'en';
  remote.global.defaultBackend = 'claude';
  if (dirty) remote.global.maxConcurrent = 5;
  remote.platforms.codex.defaultModel = 'remote';
  store.handlePush({ kind: 'ui_language', uiLanguage: 'en', settingsVersion: remote.version });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.state.settings, remote);
  view();
  if (dirty) {
    assert.equal(field().props.value, '9');
    assert.match(textOf(view()), /just changed elsewhere/, 'a number still being typed counts as an edit');
  } else edit();
  save();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].expectedVersion, remote.version);
  assert.deepEqual(saves[0].patch.global, { ...remote.global, maxConcurrent: 9 });
  assert.equal(saves[0].patch.platforms.codex.defaultModel, 'remote');
});

for (const clash of [false, true]) test(`a save that lost the race ${clash ? 'asks when both changed one value' : 'goes through by itself'}`, async ctx => {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const remote = createStore().store.state.settings;
  remote.global.uiLanguage = 'zh-CN';
  const saves = [];
  const store = createRpcStore({ transport(line) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'settings.save') {
      saves.push(params);
      if (params.expectedVersion !== remote.version) return store.receive(id, { error: 'conflict', code: 'settings-version-conflict' });
      Object.assign(remote, structuredClone(params.patch), { version: remote.version + 1 });
    }
    store.receive(id, { settings: structuredClone(remote) });
  } });
  ctx.after(() => { unmount(); store.dispose(); settingsPage.open('health'); });
  await store.loadSettings();
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  settingsPage.open('global');
  const view = () => { const tree = expand(R.createElement(SettingsView)); flushEffects(); return tree; };
  const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise(resolve => setImmediate(resolve)); view(); } };
  view();
  await settle();
  findByTestId(view(), 'agysub-global-max-concurrent').props.onChange({ target: { value: '9' } });
  // Another window saves without this one hearing of it.
  remote.version++;
  remote.global.defaultBackend = 'claude';
  if (clash) remote.global.maxConcurrent = 5;
  findByTestId(view(), 'agysub-settings-save').props.onClick();
  await settle();
  if (clash) {
    assert.equal(remote.global.maxConcurrent, 5);
    assert.match(textOf(view()), /刚在别处改过/);
    findByTestId(view(), 'agysub-settings-save').props.onClick();
    await settle();
  }
  assert.equal(saves.length, 2);
  assert.equal(remote.global.maxConcurrent, 9);
  assert.equal(remote.global.defaultBackend, 'claude');
});

/** Two windows share `remote`. Replies to a save wait until the test releases them. */
function settingsWindow(ctx) {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const remote = createStore().store.state.settings;
  remote.global.uiLanguage = 'zh-CN';
  remote.worktree = { ...remote.worktree, copyDependencies: ['old'] };
  const held = [], saves = [];
  const store = createRpcStore({ transport(line) {
    const { id, method, params } = JSON.parse(line);
    if (method !== 'settings.save') return store.receive(id, { settings: structuredClone(remote) });
    saves.push(params);
    held.push(() => {
      if (params.expectedVersion !== remote.version) return store.receive(id, { error: 'conflict', code: 'settings-version-conflict' });
      Object.assign(remote, structuredClone(params.patch), { version: remote.version + 1 });
      store.receive(id, { settings: structuredClone(remote) });
    });
  } });
  ctx.after(() => { unmount(); store.dispose(); settingsPage.open('health'); setUiPreference('zh-CN'); });
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  settingsPage.open('global');
  const view = () => { const tree = expand(R.createElement(SettingsView)); flushEffects(); return tree; };
  const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise(resolve => setImmediate(resolve)); view(); } };
  const max = () => findByTestId(view(), 'agysub-global-max-concurrent').props;
  return { remote, store, saves, view, settle, max,
    type: value => max().onChange({ target: { value } }),
    save: () => findByTestId(view(), 'agysub-settings-save').props.onClick(),
    reply: async () => { held.shift()(); await settle(); },
    push: async change => { change(remote); remote.version++;
      store.handlePush({ kind: 'ui_language', uiLanguage: remote.global.uiLanguage, settingsVersion: remote.version }); await settle(); } };
}

test('a push between a save and its refusal does not hide what the other window changed', async ctx => {
  const w = settingsWindow(ctx);
  await w.store.loadSettings(); await w.settle();
  w.type('9'); w.save();
  await w.push(remote => Object.assign(remote.global, { uiLanguage: 'en', defaultBackend: 'claude', maxConcurrent: 5 }));
  await w.reply();
  assert.equal(w.saves.length, 1, 'both changed the same value, so the user decides');
  assert.match(textOf(w.view()), /just changed elsewhere/);
  w.save(); await w.reply();
  assert.deepEqual([w.remote.global.uiLanguage, w.remote.global.defaultBackend, w.remote.global.maxConcurrent], ['en', 'claude', 9]);
});

test('what is typed while a save is on its way stays and can be saved next', async ctx => {
  const w = settingsWindow(ctx);
  await w.store.loadSettings(); await w.settle();
  w.type('9'); w.save(); await w.settle();
  w.type('12'); w.view();
  await w.reply();
  assert.equal(String(w.max().value), '12');
  w.save(); await w.reply();
  assert.equal(w.remote.global.maxConcurrent, 12);
  assert.equal(findByTestId(w.view(), 'agysub-settings-save'), null, 'nothing is left to save');
});

test('two clicks in a row save once', async ctx => {
  const w = settingsWindow(ctx);
  await w.store.loadSettings(); await w.settle();
  w.type('9');
  const button = findByTestId(w.view(), 'agysub-settings-save').props;
  button.onClick(); button.onClick();
  assert.equal(w.saves.length, 1);
  await w.reply();
  assert.equal(findByTestId(w.view(), 'agysub-settings-save'), null);
});

test('leaving the field keeps the clash notice, and a list being typed counts as an edit', async ctx => {
  const w = settingsWindow(ctx);
  await w.store.loadSettings(); await w.settle();
  w.type('9');
  await w.push(remote => { remote.global.uiLanguage = 'en'; remote.global.maxConcurrent = 5; });
  w.max().onBlur?.({ target: { value: '9' } });
  assert.match(textOf(w.view()), /just changed elsewhere/);
  w.save(); await w.reply();
  const list = () => { let found; const walk = n => { if (Array.isArray(n)) return n.forEach(walk); if (n?.props?.placeholder?.startsWith?.('.env.local')) found = n; if (n?.props) walk(n.props.children ?? n.children); }; walk(w.view()); return found.props; };
  list().onChange({ target: { value: 'old, ' } });
  await w.push(remote => { remote.global.uiLanguage = 'zh-CN'; remote.worktree.copyDependencies = ['new']; });
  assert.match(textOf(w.view()), /刚在别处改过/);
  assert.equal(list().value, 'old, ');
});

test('old settings servers omit the language field in Defaults and on save', async ctx => {
  const { R, expand } = createMiniReact();
  const { store, saves } = createStore();
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  settingsPage.open('global');
  ctx.after(() => settingsPage.open('health'));
  const view = () => expand(R.createElement(SettingsView));
  assert.ok(!findByTestId(view(), 'agysub-ui-language'));
  findByTestId(view(), 'agysub-global-max-concurrent').props.onChange({ target: { value: '7' } });
  findByTestId(view(), 'agysub-settings-save').props.onClick();
  assert.equal(saves[0].global.maxConcurrent, 7);
  assert.ok(!Object.hasOwn(saves[0].global, 'uiLanguage'));
});

import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createUnifiedModelPicker } from '../src/ui/shared/unified-model-picker.mjs';

test('trial run reuses both title and prompt only for a matching unconfirmed request', async ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const ledger = createReceiptLedger({ scope: 'trial' });
  const requests = [];
  async function trial(language, cwd) {
    setUiPreference(language);
    const { R, expand } = createMiniReact();
    const { store } = createStore();
    Object.assign(store.state, { sessions: [], sessionsLoaded: true, details: new Map(), runEvents: new Map(), queuedBySession: new Map() });
    const { SubagentWorkspaceView } = createWorkspaceView({ UI: createUiKit({ React: R }), Widgets: {}, store,
      adapter: { web: true, currentConversationId: () => '' } });
    let draft, form;
    const tree = expand(R.createElement(SubagentWorkspaceView, { mode: 'fullscreen', onOpenNewRunDraft: d => { draft = d; } }));
    findByTestId(tree, 'agysub-ws-trial-run').props.onClick();
    const submission = createSubmission({ request: async (_, payload) => { requests.push(payload); throw Error('lost'); } }, { ledger });
    const useForm = createNewRunForm({ React: R });
    function Probe() { form = useForm({ store, draft: { ...draft, cwd }, submission }); return null; }
    expand(R.createElement(Probe));
    await form.handleSubmit();
  }
  await trial('en', '/repo');
  await trial('zh-CN', '/repo');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.doesNotMatch(requests[0].title + requests[0].prompt, /\p{Script=Han}/u);
  await trial('zh-CN', '/elsewhere');
  assert.equal(requests[2].title, '只读试跑');
  assert.match(requests[2].prompt, /^只读自检/);
});

test('model picker preserves custom IDs with a backend prefix', () => {
  const { UnifiedModelPicker } = createUnifiedModelPicker({ UI: createUiKit({ React }), Widgets: {} });
  const form = { backend: 'claude', isCustomModel: true, customModel: 'Claude 实验', modelOptions: [], profile: {} };
  for (const workspace of [true, false]) {
    assert.match(renderToStaticMarkup(h(UnifiedModelPicker, { form, workspace })), /Claude 实验/);
  }
});

import { useArchivePreview } from '../src/ui/native/history.mjs';
import { hoverTipEvents } from '../src/ui/shared/hover-tip.mjs';

test('empty archive preview reports a stable reason', async () => {
  const { R, expand } = createMiniReact();
  let preview;
  function Probe() {
    preview = useArchivePreview(R, { request: async () => ({ eligibleCount: 0 }) }, '', 'all');
    return null;
  }
  expand(R.createElement(Probe));
  await assert.rejects(preview.activate(), { code: 'no-archivable-sessions' });
});

test('an open tip closes once something scrolls', ctx => {
  let scroll, open = false;
  const old = { addEventListener: globalThis.addEventListener, innerWidth: globalThis.innerWidth };
  ctx.after(() => Object.assign(globalThis, old));
  Object.assign(globalThis, { innerWidth: 320, addEventListener: (type, fn) => { if (type === 'scroll') scroll = fn; } });
  const tip = { style: {}, matches: () => open, showPopover() { open = true; }, hidePopover() { open = false; },
    getBoundingClientRect: () => ({ width: 100, height: 24 }) };
  const cell = { left: 180, width: 40, top: 60, bottom: 100 };
  hoverTipEvents.onPointerEnter({ currentTarget: { querySelector: () => tip, getBoundingClientRect: () => cell } });
  assert.equal(tip.style.left, '150px');
  scroll();
  assert.equal(open, false);
});

test('jump from status focuses the backend title without undoing the scroll', ctx => {
  const old = globalThis.document;
  ctx.after(() => { globalThis.document = old; settingsPage.open('health'); });
  const { R, expand, flushEffects, unmount } = createMiniReact();
  ctx.after(unmount);
  const { store } = createStore();
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  settingsPage.open('health');
  const view = () => { const tree = expand(R.createElement(SettingsView)); flushEffects(); return tree; };
  findByTestId(view(), 'agysub-health-codex').props.onClick();
  const calls = [];
  const heading = { focus: opts => calls.push(opts), scrollIntoView: opts => calls.push(opts.block) };
  globalThis.document = { querySelector: sel => sel.includes('codex') ? { querySelector: () => heading } : null };
  view();
  assert.deepEqual(calls, ['center', { preventScroll: true }]);
});
