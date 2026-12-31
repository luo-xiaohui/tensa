import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { scopeMcpRequest, panelSettings } from '../src/core/host-scope.mjs';
import { settingsDestination } from '../src/ui/web/panel-api.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { SETTINGS_PAGES,settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createMiniReact,createStore,findByTestId,textOf,findAll } from './gemini-settings-harness.mjs';

const peer={hostKind:'codex',ownerKey:'codex'};
test('usage scope is fixed at the authenticated host and administration cannot be invoked',async()=>{
  const args={hostKind:'claude',ownerKey:'claude',days:7,backend:'agy'};
  const view=await scopeMcpRequest({},peer,'panel.read',{method:'usage.insights',params:args});
  assert.deepEqual(view.params,{days:7,backend:'agy',hostKind:'codex'});
  for(const method of ['settings.save','settings.update','claude.wake.set','gemini.authorizeFolder','daemon.restartIfIdle',
    'slots.releaseIsolated','backend.clearCooldown','storage.cleanupWorktrees','storage.cleanupBackups','usage.prices']){
    await assert.rejects(scopeMcpRequest({},peer,'panel.read',{method,params:{}}));
    await assert.rejects(scopeMcpRequest({},peer,'panel.write',{action:{method}}));
  }
});
test('display settings keep policies but exclude paths, credentials and unknown fields',()=>{
  const settings=createDefaultSettings();
  settings.platforms.codex.allowedMcpServers=['SECRET'];
  settings.platforms['gemini-desktop'].visionFolders=['/SECRET'];
  settings.global.token='SECRET';
  const value=panelSettings(settings,'codex');
  assert.equal(value.platforms.claude.strictSeatbelt,settings.platforms.claude.strictSeatbelt);
  assert.equal(value.global.allowCallerModelOverride,settings.global.allowCallerModelOverride);
  assert.doesNotMatch(JSON.stringify(value),/SECRET/);
  assert.equal(settingsDestination(9000,'usage'),'http://127.0.0.1:9000/console?tab=settings&section=usage');
  assert.ok(!settingsDestination(9000,'usage&ticket=x').includes('ticket'));
});
function checkReadOnly(node) {
  if (Array.isArray(node)) return node.forEach(checkReadOnly);
  if (!node || typeof node !== 'object' || node.props?.disabled) return;
  assert.ok(!['input','select','textarea'].includes(node.type), node.props?.['data-testid'] || node.type);
  checkReadOnly(node.children);
}

test('all six shared settings pages offer a workbench link and no save action',async t=>{
  const harness=createMiniReact(),{store}=createStore({});
  store.hostScoped=true;
  store.state.probes=null;
  store.state.status={logPath:'/fixture/log',refreshableBackends:['codex','claude'],backendHealth:{codex:{state:'ok'},agy:{state:'ok'}}};
  store.refreshQuota=async()=>({ok:true});
  store.request=async()=>({});
  store.supportsMethod=m=>['backend.refreshQuota','usage.insights','settings.get'].includes(m);
  const {SettingsView}=createSettingsView({UI:createUiKit({React:harness.R}),store,adapter:{embedded:true,web:true}});
  t.after(()=>{harness.unmount();settingsPage.open('health');});
  const opened=[];
  for(const {id} of SETTINGS_PAGES){
    settingsPage.open(id);
    const render=()=>harness.expand(harness.R.createElement(SettingsView,{onOpenWorkbench:page=>opened.push(page)}));
    render(); harness.flushEffects(); await new Promise(resolve=>setImmediate(resolve));
    const tree=render();
    findByTestId(tree,'agysub-panel-open-settings').props.onClick();
    assert.equal(opened.at(-1),id);
    assert.ok(!findByTestId(tree,'agysub-settings-save'));
    for(const button of findAll(tree,n=>n.type==='button'&&!n.props.disabled))
      assert.doesNotMatch(textOf(button), /复制日志路径|重启后台|安装钩子|立即清理/);
    if(id==='backends')assert.equal(findByTestId(tree,'agysub-codex-history-mode')?.props.disabled,true);
    if(id==='health')assert.doesNotMatch(textOf(findByTestId(tree,'agysub-health-codex')), /待探测|等待探测结果/);
    if(id==='usage')assert.ok(findByTestId(tree,'agysub-usage-panel'));
    if(id==='health'){
      assert.ok(findByTestId(tree,'agysub-health-refresh-quota-codex'));
      assert.ok(findByTestId(tree,'agysub-health-refresh-quota-claude'));
      assert.equal(findByTestId(tree,'agysub-health-refresh-quota-agy'),null);
    }
    if(id==='storage')assert.equal(findAll(findByTestId(tree,'agysub-storage'),n=>n.type==='button').length,0);
    if(id!=='usage') checkReadOnly(tree);

  }
});

test('panel projections keep other hosts’ cooldowns and private configuration out of incidental replies', async()=>{
  const {hostResult}=await import('../src/core/host-scope.mjs');
  const list={sessions:[],backendHealth:{claude:{lastRunId:'foreign'}},platformSummary:{heldSlots:5}};
  const view=(method,result)=>hostResult(peer,'panel.read',result,{method});
  assert.deepEqual(view('sessions.list',list),{sessions:[]});
  assert.equal(view('panel.preferences',{firstList:list}).firstList.backendHealth,undefined);
  assert.ok(list.backendHealth);
  const template={id:'tpl_test',name:'test',instructions:'never export source /fixture/secret'};
  assert.equal(view('templates.list',{templates:[template]}).templates[0].instructions,undefined);
  assert.equal(view('templates.resolve',template).instructions,undefined);
  const settings=createDefaultSettings();
  settings.platforms['gemini-desktop'].launchGuards.launcherAppPath='/private/SECRET';
  const projection=panelSettings(settings,'codex');
  assert.equal(projection.platforms['gemini-desktop'].launchGuards.launcherAppPath,'已配置');
  assert.doesNotMatch(JSON.stringify(projection),/SECRET/);
});

test('settings opened during handshake wait for the negotiated panel and its probes', async () => {
  const { createPanelCall } = await import('../src/ui/web/panel-api.mjs');
  const pending = Promise.withResolvers(), reads = [];
  const call = createPanelCall({
    getHostContext: () => ({}), getHostCapabilities: () => ({ serverResources: {} }),
    readServerResource: async ({ uri }) => {
      const { method } = JSON.parse(Buffer.from(uri.split('/').pop(), 'base64url'));
      reads.push(method);
      const data = method === 'panel.status' ? await pending.promise : { probes: { codex: { available: true } } };
      return { contents: [{ text: JSON.stringify(data) }] };
    }
  });
  const status = call('status.get'), settings = call('settings.get');
  pending.resolve({ supportedMethods: ['panel.settings'] });
  await status;
  assert.equal((await settings).probes.codex.available, true);
  assert.deepEqual(reads, ['panel.status', 'panel.settings']);
});

test('quick preferences carry the quota direction on first panel render', async () => {
  const { panelPreferences } = await import('../src/core/host-scope.mjs');
  const settings = createDefaultSettings();
  settings.global.quotaDisplayMode = 'used';
  assert.equal(panelPreferences(settings, 'claude').global.quotaDisplayMode, 'used');
});

test('workbench default policies place the Codex reminder next to Claude and apply directly', async t => {
  const harness = createMiniReact(), { store } = createStore({});
  settingsPage.open('global');
  t.after(() => { harness.unmount(); settingsPage.open('health'); });
  const calls = [];
  store.supportsMethod = m => ['claude.wake.set', 'codex.remind.set'].includes(m);
  store.request = async (method, params) => { calls.push([method, params]); return { ok: true, enabled: params.enabled === true }; };
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: harness.R }), store, adapter: { web: true } });
  const render = () => harness.expand(harness.R.createElement(SettingsView, {}));
  render(); harness.flushEffects(); await new Promise(resolve => setImmediate(resolve));
  const tree = render();
  assert.match(textOf(tree), /做完后自动叫醒 Claude.*工作中提醒 Codex.*hooks.json.*信任.*空闲/s);
  const toggle = findByTestId(tree, 'agysub-codex-remind');
  assert.equal(toggle.props['aria-checked'], false);
  toggle.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ['codex.remind.set', { enabled: true }]);
  assert.equal(findByTestId(render(), 'agysub-codex-remind').props['aria-checked'], true);
  await assert.rejects(scopeMcpRequest({}, peer, 'panel.write', { action: { method: 'codex.remind.set' } }));
});
