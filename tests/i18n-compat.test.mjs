import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../src/core/event-bus.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { panelPreferences, panelSettings } from '../src/core/host-scope.mjs';
import { connect, dispose } from '../src/ui/web/panel.mjs';
import { getUiLocale, setUiPreference, setSystemLanguages } from '../src/i18n/ui.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

test('language uses versioned settings, with a bounded read-only projection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-language-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'settings.json');
  const store = new SettingsStore(path);
  const initial = store.get();
  assert.equal(initial.global.uiLanguage,'auto');
  assert.throws(() => store.update({global:{uiLanguage:'xx'}}, initial.version));
  const eventBus = new EventBus();
  const events = [];
  eventBus.subscribe(event => events.push(event));
  const router = new UiRpcRouter({ settingsStore: store, orchestrator: { eventBus } });
  const save = uiLanguage => router.invoke({
    method: 'settings.save', params: { patch: { global: { uiLanguage } }, expectedVersion: initial.version }
  });
  assert.equal((await save('en')).settings.global.uiLanguage, 'en');
  assert.equal((await save('auto')).code, 'settings-version-conflict');
  assert.deepEqual(events, [{ kind: 'ui_language', uiLanguage: 'en', settingsVersion: initial.version + 1 }]);
  const saved = new SettingsStore(path).get();
  assert.equal(saved.global.uiLanguage,'en');
  for (const project of [panelPreferences, panelSettings]) {
    assert.equal(project(saved,'codex').global.uiLanguage,'en');
    saved.global.uiLanguage = '/private/path';
    assert.equal(project(saved,'claude').global.uiLanguage,'auto');
    saved.global.uiLanguage = 'en';
  }
});

test('panel keeps the host locale on theme changes and ignores stale responses after a save', async ctx => {
  const host = {
    connect: async () => {},
    getHostContext: () => ({ locale: 'en-GB' }),
    getHostCapabilities: () => ({ serverResources: {} }),
    sendSizeChanged() {}
  };
  setSystemLanguages(['zh-CN']);
  setUiPreference('auto');
  const wire = [];
  const store = createRpcStore({ transport: line => wire.push(JSON.parse(line)) });
  ctx.after(() => { store.dispose(); dispose(); });
  store.hostScoped = true;
  await connect(host);
  host.onhostcontextchanged({ theme: 'dark' });
  assert.equal(getUiLocale().locale, 'en-GB');
  host.onhostcontextchanged({ locale: 'zh-Hant' });
  assert.equal(getUiLocale().language, 'zh');
  const initial = store.loadSettings();
  const status = store.loadStatus();
  store.receive(wire[1].id, { embedded: true, uiLanguage: 'en', settingsVersion: 3 });
  await status;
  store.receive(wire[0].id, { settings: { version: 2, global: { uiLanguage: 'auto' } } });
  await initial;
  assert.equal(store.state.settings.global.uiLanguage, 'en');
  assert.equal(getUiLocale().language, 'en');
  const next = store.loadStatus();
  store.receive(wire[2].id, { embedded: true, uiLanguage: 'auto', settingsVersion: 4 });
  await next;
  assert.equal(getUiLocale().language, 'zh');
});

test('1.4.0 settings round trip keeps permissions and concurrency when the old writer drops language', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  // 1.4.0 writes only known keys, and does so only on save.
  function saveLegacy(settings, maxConcurrent) {
    const { uiLanguage, ...global } = settings.global;
    writeFileSync(path, JSON.stringify({ ...settings, global: { ...global, maxConcurrent }, version: settings.version + 1 }));
  }
  const initial = new SettingsStore(path).get();
  initial.global.permissionCeiling = initial.global.defaultPermission = 'read-only';
  saveLegacy(initial, 13);
  const upgraded = new SettingsStore(path);
  assert.equal(upgraded.get().global.uiLanguage, 'zh-CN');
  assert.equal(upgraded.get().global.maxConcurrent, 13);
  upgraded.update({ global: { uiLanguage: 'en' } }, upgraded.get().version);
  assert.equal(new SettingsStore(path).get().global.uiLanguage, 'en');
  saveLegacy(upgraded.get(), 9);
  const restored = new SettingsStore(path);
  assert.equal(restored.checkDiskIntegrity(), true);
  assert.equal(restored.tamperedAlert, null);
  assert.deepEqual(restored.get().global, { ...initial.global, maxConcurrent: 9, uiLanguage: 'zh-CN' });
  assert.deepEqual(restored.get().platforms, initial.platforms);
});
