import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { SETTINGS_STYLES } from '../src/ui/native/settings-styles.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { useGeminiSpace } from '../src/ui/native/components/gemini-space.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

const byClass = (tree, cls) => findAll(tree, node => node.props?.className?.split(' ').includes(cls));
const get = (tree, id) => findByTestId(tree, 'agysub-' + id);
const change = (node, value) => node.props.onChange({ target: { value } });

function setup(gemini = {}) {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const { store, saves } = createStore(gemini);
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const render = (page = 'backends') => {
    settingsPage.open(page);
    return expand(R.createElement(SettingsView));
  };
  const mount = async () => {
    render();
    flushEffects();
    await settle();
    return render();
  };
  return { render, mount, store, saves, flushEffects, unmount };
}

test('Gemini 模式卡分段说明限制、授权和前台行为，旧目录入口跟随直连模式', () => {
  const { render } = setup();
  const tree = render();
  const [relay, direct] = byClass(tree, 'asub-gemini-mode');
  assert.equal(byClass(relay, 'asub-setting-desc').length, 3);
  assert.equal(byClass(direct, 'asub-setting-desc').length, 3);
  assert.match(textOf(relay), /后台中转模式（默认）.*无需.*只读隔离.*8 张.*分批.*PDF.*未预传.*首次启动.*剪贴板.*前台/);
  assert.match(textOf(direct), /直连文件夹模式（可选）.*多模态.*不限数量.*新截图.*PDF.*目录菜单.*只读.*写入.*Gemini 桌面空间/);
  assert.equal(get(tree, 'gemini-image-folders-toggle'), null);
  get(tree, 'gemini-mode-connected').props.onChange();
  const connected = render();
  assert.equal(get(connected, 'gemini-folder-access').props.value, 'workspace');
  const row = byClass(connected, 'asub-setting-row').find(n => get(n, 'gemini-image-folders-toggle'));
  assert.match(textOf(row), /管理旧版图片目录/);
  assert.equal(get(connected,'gemini-desktop-driver'),null);
  assert.match(textOf(get(connected,'gemini-diag-driver')), /原生驱动/);
});

test('桌面空间单行显示标题和状态，忙碌和切换说明各占一行', async () => {
  const { render, mount, store } = setup({ folderAccess: 'workspace' });
  store.supportsMethod = m => m === 'gemini.space.status';
  store.request = async () => ({ ok: true, state: 'isolated-space', busy: true, autoSwoosh: false });
  assert.match(textOf(get(render(), 'gemini-space')), /检查中/);
  const space = get(await mount(), 'gemini-space');
  assert.equal(byClass(space, 'asub-inline-badge').length, 0);
  assert.doesNotMatch(textOf(space), /推荐搭配/);
  assert.equal(textOf(byClass(space, 'asub-space-heading')), 'Gemini 桌面空间立即生效独立桌面运行中');
  assert.deepEqual(byClass(space, 'asub-space-note').map(n => [n.type, textOf(n)]), [
    ['p', 'Gemini 正忙，请稍后刷新'], ['p', '切换应用时不会自动切到 Gemini 所在桌面']
  ]);
  assert.match(SETTINGS_STYLES, /\.asub-space-heading\{display:flex;flex-wrap:nowrap;align-items:center;justify-content:space-between;gap:12px/);
  assert.match(SETTINGS_STYLES, /\.asub-space-status\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap/);
});

test('Codex 历史缺省归组，四种模式即时解释并保存，保留已有分组名', async () => {
  const { render, saves } = setup();
  const select = () => get(render(), 'codex-history-mode');
  assert.equal(select().props.value, 'section');
  assert.deepEqual(select().children.map(textOf), ['归入 Tensa 分组（推荐）', '完成后自动归档', '不写入历史（无痕）', '按当前项目照常显示']);
  for (const [mode, hint] of [['archive', '移到归档'], ['ephemeral', '不保存'], ['normal', '一起显示'], ['section', '集中放在']]) {
    change(select(), mode);
    assert.equal(select().props.value, mode);
    const content = textOf(byClass(render(), 'asub-history-mode'));
    assert.ok(content.includes(hint));
    assert.doesNotMatch(content, /ephemeral|rollout|sqlite/i);
    get(render(), 'settings-save').props.onClick();
    await settle();
    assert.equal(saves.at(-1).platforms.codex.historyMode, mode);
  }
  const custom = setup();
  custom.store.state.settings.platforms.codex.historySectionName = '研究';
  assert.match(textOf(custom.render()), /归入 研究 分组/);
  change(get(custom.render(), 'codex-history-mode'), 'archive');
  get(custom.render(), 'settings-save').props.onClick();
  await settle();
  assert.equal(custom.saves[0].platforms.codex.historySectionName, '研究');
});

test('缺方法、查询失败、不可用或空历史时隐藏整理条', async () => {
  for (const info of [null, { ok: true, available: false, total: 9 }, { ok: true, available: true, total: 0 }, 'reject']) {
    const { store, mount } = setup();
    if (info) store.supportsMethod = m => m.startsWith('codex.history.');
    store.request = async () => {
      if (info === 'reject') throw new Error('offline');
      return info;
    };
    const tree = await mount();
    assert.ok(get(tree, 'codex-history-mode'));
    assert.equal(get(tree, 'codex-history-actions'), null);
  }
});

test('整理条按数量提供动作，拦截重复提交，完成后更新按钮并报告处理结果', async () => {
  const { store, mount, render, saves } = setup();
  const gate = Promise.withResolvers();
  const calls = [];
  const info = { ok: true, available: true, total: 6, ungroupedCount: 4, archivableCount: 2 };
  store.supportsMethod = m => m.startsWith('codex.history.');
  store.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'codex.history.inspect') return { ...info };
    if (params.action === 'move_to_section') return gate.promise;
    throw new Error('private failure');
  };
  const tree = await mount();
  const bar = () => get(render(), 'codex-history-actions');
  assert.match(textOf(bar()), /检测到 6 条 Tensa 历史对话.*移入 Tensa 分组.*归档已完成/);
  const move = get(tree, 'codex-history-move_to_section').props.onClick;
  const running = move();
  await move();
  assert.match(textOf(bar()), /整理中/);
  assert.equal(get(bar(), 'codex-history-archive_completed').props.disabled, true);
  info.ungroupedCount = 0;
  gate.resolve({ ok: true, action: 'move_to_section', processed: 3, skipped: 1, failed: 0 });
  await running;
  assert.match(textOf(bar()), /已处理 3 条，跳过 1 条，失败 0 条/);
  assert.equal(get(bar(), 'codex-history-move_to_section'), null);
  get(bar(), 'codex-history-archive_completed').props.onClick();
  assert.match(textOf(bar()), /确认归档/, 'the first click only asks');
  await get(bar(), 'codex-history-archive_completed').props.onClick();
  assert.match(textOf(bar()), /整理失败/);
  assert.equal(get(bar(), 'codex-history-archive_completed').props.disabled, false);
  assert.deepEqual(calls, [
    ['codex.history.inspect', {}], ['codex.history.organize', { action: 'move_to_section' }],
    ['codex.history.inspect', {}], ['codex.history.organize', { action: 'archive_completed' }]
  ]);
  assert.equal(saves.length, 0);
});

test('额度 0% 无最小宽度，过期保留数字和重置时间', () => {
  const { store, render } = setup();
  const quota = { windows: [
    { label: '5h', usedPercent: 100, resetLabel: '今天 18:30' },
    { label: '7d', usedPercent: 0 }, { label: '90m', usedPercent: 35 }
  ] };
  store.state.status = { backendHealth: { codex: { quota } } };
  const bars = () => byClass(get(render('health'), 'health-codex'), 'asub-health-bars')[0];
  assert.match(textOf(bars()), /5 小时剩 0%今天 18:30 重置.*7 天剩 100%.*90m/);
  assert.equal(bars().props.className, 'asub-health-bars asub-health-quotas');
  const rows = () => byClass(bars(), 'asub-health-quota-row');
  const cells = () => rows().map(row => row.children.map(cell => cell.type));
  const expected = Array.from({ length: 3 }, () => ['span', 'i', 'span', 'small']);
  assert.deepEqual(cells(), expected);
  assert.equal(textOf(rows()[1].children[3]), '');
  assert.equal(textOf(rows()[0].children[3]), '今天 18:30 重置');
  assert.match(SETTINGS_STYLES, /\.asub-health-quotas\{display:grid;grid-template-columns:auto minmax\(56px, 1fr\) auto auto;column-gap:8px;row-gap:6px;align-items:center;[^}]*font-variant-numeric:tabular-nums/);
  assert.match(SETTINGS_STYLES, /\.asub-health-quota-row\{display:grid;grid-column:1 \/ -1;grid-template-columns:subgrid;align-items:center/);
  assert.match(SETTINGS_STYLES, /\.asub-health-quotas>small\{grid-column:1 \/ -1/);
  assert.match(SETTINGS_STYLES, /\.asub-health-card\{[^}]*container:health-card \/ inline-size/);
  assert.match(SETTINGS_STYLES, /@container health-card \(width < 320px\)\{\s*\.asub-health-quotas\{grid-template-columns:auto minmax\(0,1fr\) auto\}[^@]*\.asub-health-quota-row small\{grid-column:1 \/ -1/);
  assert.match(SETTINGS_STYLES, /@container health-card \(width < 200px\)[^@]*\.asub-health-quota-row i\{grid-column:1 \/ -1;grid-row:2/);
  assert.match(bars().props['aria-label'], /5 小时.*7 天.*90 分钟/);
  assert.equal(bars().children[2].children[0].props.title, '90 分钟');
  assert.equal(findAll(bars(), n => n.type === 'b')[0].props.style.width, '0%');
  assert.match(SETTINGS_STYLES, /\.asub-health-bars b\{[^}]*min-width:0/);
  change(get(render('global'), 'select-quota-display-mode'), 'used');
  quota.stale = true;
  assert.match(textOf(bars()), /较早的数据.*今天 18:30.*7 天已用 0%/);
  assert.equal(bars().props['data-stale'], true);
  assert.deepEqual(cells(), expected);
  assert.equal(findAll(bars(), n => n.type === 'b')[1].props.style.width, '0%');
});

test('服务档位支持预设、自定义和保存，更新开关仅留在运行状态', async () => {
  const { store, render, saves } = setup();
  store.supportsMethod = m => m === 'update.status';
  assert.equal(get(render('global'), 'toggle-auto-check-daily'), null);
  const health = render('health');
  assert.equal(get(health, 'immediate-badge'), null);
  assert.match(textOf(health), /每日自动检查更新[\s\S]*Tensa[\s\S]*更新记录/);
  assert.ok(get(render('health'), 'toggle-auto-check-daily'));
  assert.match(textOf(render()), /实际不会超过「默认策略」里的全局上限/);
  assert.match(textOf(render()), /纯后台命令行运行/);
  const advanced = () => render('advanced');
  const tier = () => get(advanced(), 'codex-service-tier');
  const input = () => findAll(advanced(), n => n.props?.['aria-label'] === '自定义 Codex 服务档位')[0];
  assert.match(textOf(advanced()), /自动整理.*系统沙箱/);
  assert.equal(tier().type, 'select');
  assert.deepEqual(tier().children.map(n => n.props.value), ['', 'flex', 'priority', 'custom']);
  for (const value of ['priority', 'flex', '']) {
    change(tier(), value);
    assert.equal(tier().props.value, value);
    assert.equal(input(), undefined);
  }
  change(tier(), 'custom');
  change(input(), ' special ');
  get(advanced(), 'settings-save').props.onClick();
  await settle();
  assert.equal(saves[0].platforms.codex.serviceTier, 'special');
});

test('运行提示和后端配置使用统一的中文名称', () => {
  const { render, store } = setup();
  store.state.status = { buildDrift: true, slots: { isolated: [{ sessionId: 't1' }] } };
  const backends = render();
  assert.match(textOf(backends), /后台有新版本，重启后生效.*有未响应任务占着并发名额/);
  assert.match(textOf(backends), /打开前检查的代理网段/);
  assert.match(get(backends, 'hard-timeout-codex').props['aria-label'], /单次回复最长等待时间/);
  assert.match(textOf(render('global')), /显示宿主内置子代理/);
  const health = get(render('health'), 'daemon-status-strip');
  assert.doesNotMatch(textOf(health), /独立工作区与历史迁移备份仅支持手动清理/);
  assert.doesNotMatch([backends, health, render('global'), render('advanced')].map(textOf).join(''),
    /即时生效|子智能体|自动压缩|构建漂移|槽位隔离|无头 CLI|Seatbelt|虚拟网卡 IPv4 前缀|单轮硬超时/);
});

test('运行状态四张卡片双列等高、单列自适应，版本和操作置底', () => {
  const grid = byClass(setup().render('health'), 'asub-health-grid')[0];
  const cards = byClass(grid, 'asub-health-card');
  assert.equal(cards.length, 4);
  for (const card of cards) {
    const foot = card.children.at(-1);
    assert.equal(foot.props.className, 'asub-health-foot');
    assert.equal(byClass(foot, 'asub-health-ver').length, 1);
  }
  assert.match(SETTINGS_STYLES, /@container asub-page \(min-width:560px\)\{[^{}]*\.asub-health-grid\{grid-auto-rows:1fr/);
  assert.match(SETTINGS_STYLES, /@container asub-page \(max-width:559px\)\{[^{}]*\.asub-health-grid\{grid-auto-rows:auto/);
  assert.match(SETTINGS_STYLES, /\.asub-health-card\{display:flex;flex-direction:column;height:100%;box-sizing:border-box/);
  assert.match(SETTINGS_STYLES, /\.asub-health-foot\{margin-top:auto/);
});

test('四家额度各刷各的，一家在查不挡其他家', async () => {
  const { store, render } = setup();
  store.supportsMethod = m => m === 'backend.refreshQuota';
  const gates = {}, asked = [];
  store.refreshQuota = backend => { asked.push(backend); return (gates[backend] = Promise.withResolvers()).promise; };
  const button = backend => get(render('health'), 'health-refresh-quota-' + backend);
  const look = () => ['claude', 'codex', 'agy'].map(backend => [textOf(button(backend)), Boolean(button(backend).props.disabled)]);
  assert.match(button('gemini-desktop').props.title, /Gemini 会到前面闪一下/);
  const agy = button('agy').props.onClick(new Event('click'));
  assert.deepEqual(look(), [['刷新额度', false], ['刷新额度', false], ['刷新中…', true]]);
  const claude = button('claude').props.onClick(new Event('click'));
  void button('agy').props.onClick(new Event('click'));
  assert.deepEqual(asked, ['agy', 'claude']);
  gates.claude.resolve({ ok: true });
  await claude;
  assert.deepEqual(look(), [['刷新额度', false], ['刷新额度', false], ['刷新中…', true]]);
  const desktop = button('gemini-desktop').props.onClick(new Event('click'));
  assert.equal(asked.at(-1), 'gemini-desktop');
  gates['gemini-desktop'].resolve({ ok: true, skipped: true, code: 'settings-in-use' });
  await desktop;
  assert.doesNotMatch(textOf(render('health')), /额度已更新|刷新额度失败/);
  gates.agy.resolve({ ok: true });
  await agy;
  assert.deepEqual(look().map(row => row[1]), [false, false, false]);
});

test('Gemini 健康卡片只在进入时和操作后读状态，移动与召回均拦截冒泡和重复点击', async () => {
  const { store, render, flushEffects } = setup();
  store.refreshQuota = async () => {};
  store.supportsMethod = m => m.startsWith('gemini.space.') || m === 'backend.refreshQuota';
  const calls = [];
  let state = 'shared-space';
  const gates = { isolate: Promise.withResolvers(), recall: Promise.withResolvers() };
  store.request = async (method, params) => {
    assert.deepEqual(params, {});
    calls.push(method);
    if (method === 'gemini.space.status') {
      return { ok: true, state, canIsolate: state === 'shared-space', canRecall: state !== 'shared-space' };
    }
    return gates[method.split('.').at(-1)].promise;
  };
  const card = () => get(render('health'), 'health-gemini-desktop');
  const button = () => get(byClass(card(), 'asub-health-foot')[0], 'health-gemini-space');
  const row = () => byClass(card(), 'asub-health-space')[0];
  card();
  flushEffects();
  await settle();
  assert.equal(textOf(row()), '普通桌面');
  assert.equal(byClass(byClass(card(), 'asub-health-perm')[0], 'asub-health-space').length, 1, 'it ends the permission line');
  assert.equal(button().props.className, get(render('health'), 'health-refresh-quota-codex').props.className);
  flushEffects();
  assert.deepEqual(calls, ['gemini.space.status']);
  for (const [action, label, pending, next] of [
    ['isolate', '移到独立空间', '移动中…', 'isolated-fullscreen'],
    ['recall', '召回桌面', '召回中…', 'shared-space']
  ]) {
    const outer = card();
    const btn = button();
    assert.equal(textOf(btn), label);
    assert.equal(btn.props.disabled, false);
    const click = () => {
      const event = new Event('click', { bubbles: true, cancelable: true });
      const result = btn.props.onClick(event);
      if (!event.cancelBubble) outer.props.onClick();
      assert.equal(event.cancelBubble, true);
      assert.equal(event.defaultPrevented, true);
      assert.equal(settingsPage.id, 'health');
      return result;
    };
    const running = click();
    await click();
    assert.equal(textOf(button()), pending);
    assert.equal(button().props.disabled, true);
    state = next;
    gates[action].resolve({ ok: true });
    await running;
    assert.equal(settingsPage.id, 'health');
    assert.equal(textOf(row()), action === 'isolate' ? '独立桌面空间' : '普通桌面');
  }
  assert.deepEqual(calls, ['gemini.space.status', 'gemini.space.isolate', 'gemini.space.status',
    'gemini.space.recall', 'gemini.space.status']);
});

test('Gemini 健康卡片按能力和启用状态显示，失败时仅在卡内提示，离页后停止回查', async () => {
  const { store, render, flushEffects } = setup({ enabled: false });
  const calls = [];
  const gate = Promise.withResolvers();
  store.supportsMethod = m => m.startsWith('gemini.space.');
  store.request = async method => {
    calls.push(method);
    if (method === 'gemini.space.status') return { ok: true, state: 'isolated-space', canRecall: true };
    if (calls.length === 2) throw Object.assign(new Error('private'), { code: 'gemini-space-window-unreachable' });
    return gate.promise;
  };
  const card = () => get(render('health'), 'health-gemini-desktop');
  const recall = () => get(card(), 'health-gemini-space').props.onClick(new Event('click'));
  assert.equal(byClass(card(), 'asub-health-space').length, 0);
  flushEffects();
  store.state.settings.platforms['gemini-desktop'].enabled = true;
  store.supportsMethod = m => m === 'gemini.space.status';
  assert.equal(byClass(card(), 'asub-health-space').length, 0);
  flushEffects();
  assert.deepEqual(calls, []);
  store.supportsMethod = m => m.startsWith('gemini.space.');
  card();
  flushEffects();
  await settle();
  assert.equal(textOf(get(card(), 'health-gemini-space')), '召回桌面');
  await recall();
  const alert = byClass(card(), 'asub-health-space-error')[0];
  assert.equal(alert.props.role, 'alert');
  assert.match(textOf(alert), /点击一次主窗口/);
  assert.doesNotMatch(textOf(card()), /private/);
  const running = recall();
  render('global');
  flushEffects();
  gate.resolve({ ok: true });
  await running;
  assert.deepEqual(calls, ['gemini.space.status', 'gemini.space.recall', 'gemini.space.status', 'gemini.space.recall']);
});

test('历史整理卸载后完成时不再发起检查', async () => {
  const {store,mount,render,unmount} = setup();
  const gate = Promise.withResolvers();
  const calls = [];
  store.supportsMethod = m => m.startsWith('codex.history.');
  store.request = async m => {
    calls.push(m);
    return m.endsWith('inspect') ? {ok:true,available:true,total:1,archivableCount:1} : gate.promise;
  };
  get(await mount(),'codex-history-archive_completed').props.onClick();
  const pending = get(render(),'codex-history-archive_completed').props.onClick();
  unmount();
  gate.resolve({ok:true,processed:1,failed:0,skipped:0});
  await pending;
  assert.deepEqual(calls,['codex.history.inspect','codex.history.organize']);
});

test('Gemini 失去支持时重置反馈和忙碌态，忽略迟到的结果', async () => {
  const {R,expand,flushEffects} = createMiniReact();
  const gate = Promise.withResolvers();
  const store = {request: async m=>m.endsWith('recall') ? gate.promise : {ok:true,state:'shared-space'}};
  let state;
  function Probe({supported}) { state=useGeminiSpace(R,store,supported); return null; }
  const render = async supported=>{
    const node=R.createElement(Probe,{supported});
    expand(node); flushEffects(); await settle(); expand(node);
  };
  await render(true);
  await state.run('isolate');
  await render(true);
  assert.ok(state.feedback);
  await render(false);
  assert.equal(state.feedback,null);
  await render(true);
  const pending=state.run('recall');
  await render(true);
  assert.equal(state.busyAction,'recall');
  await render(false);
  gate.resolve({ok:true});
  await pending;
  await render(false);
  assert.equal(state.busyAction,'');
  assert.equal(state.feedback,null);
});

test('设置区分隔线、版本省略和禁用交互样式', () => {
  assert.match(SETTINGS_STYLES,/\.asub-history-mode\{[^}]*border-top:1px solid var\(--asub-hairline-soft\)/);
  assert.match(SETTINGS_STYLES,/gemini-desktop\] \.asub-health-ver\{[^}]*min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap/);
  assert.match(NATIVE_STYLES,/\.asub-daemon-chip-btn:disabled\{opacity:\.48;cursor:not-allowed/);
  assert.match(NATIVE_STYLES,/\.asub-daemon-chip-btn:hover:not\(:disabled\)/);
});

test('归档回执丢失单列未确认数量，剩余项显示为跳过',async()=>{
  const {store,mount,render}=setup();
  store.supportsMethod=m=>m.startsWith('codex.history.');
  store.request=async m=>m.endsWith('inspect')
    ? {ok:true,available:true,total:3,archivableCount:3}
    : {ok:true,processed:1,skipped:1,failed:0,uncertain:1};
  get(await mount(),'codex-history-archive_completed').props.onClick();
  await get(render(),'codex-history-archive_completed').props.onClick();
  assert.match(textOf(get(render(),'codex-history-actions')),/已处理 1 条，跳过 1 条，失败 0 条，1 条结果未确认，整理已停止/);
});
