import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsStore, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';

function makeTempSettingsPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-gemini-driver-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, filePath: join(dir, 'settings.json') };
}

function buildLegacySettings(driverValue, { omitDriver = false } = {}) {
  const base = createDefaultSettings();
  base.version = 3;
  const gemini = base.platforms['gemini-desktop'];
  if (omitDriver) {
    delete gemini.desktopDriver;
  } else {
    gemini.desktopDriver = driverValue;
  }
  gemini.defaultPermission = 'workspace-write';
  gemini.permissionCeiling = 'workspace-exec';
  gemini.folderAccess = 'workspace';
  gemini.folderAccessReadOnly = true;
  gemini.autoImages = false;
  gemini.structuredDelivery = false;
  gemini.launchGuards = {
    launcherAppPath: '/Applications/Gemini.app',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/tensa-tz'
  };
  return base;
}

function assertPreservedGeminiFields(gemini) {
  assert.equal(gemini.defaultPermission, 'workspace-write');
  assert.equal(gemini.permissionCeiling, 'workspace-exec');
  assert.equal(gemini.folderAccess, 'workspace');
  assert.equal(gemini.folderAccessReadOnly, true);
  assert.equal(gemini.autoImages, false);
  assert.equal(gemini.structuredDelivery, false);
  assert.deepEqual(gemini.launchGuards, {
    launcherAppPath: '/Applications/Gemini.app',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/tensa-tz'
  });
}

test('createDefaultSettings uses native as default Gemini desktopDriver', () => {
  const defaults = createDefaultSettings();
  assert.equal(defaults.platforms['gemini-desktop'].desktopDriver, 'native');
});

for (const scenario of [
  { name: 'legacy auto', driverValue: 'auto', omitDriver: false },
  { name: 'legacy cua', driverValue: 'cua', omitDriver: false },
  { name: 'missing desktopDriver', driverValue: undefined, omitDriver: true }
]) {
  test(`SettingsStore loads ${scenario.name} as native without touching disk, then persists native on first save`, t => {
    const { dir, filePath } = makeTempSettingsPath(t);
    const seed = buildLegacySettings(scenario.driverValue, { omitDriver: scenario.omitDriver });
    const rawOnDisk = JSON.stringify(seed, null, 2) + '\n';
    writeFileSync(filePath, rawOnDisk, 'utf8');

    const store = new SettingsStore(filePath);
    const loaded = store.get();

    assert.equal(loaded.platforms['gemini-desktop'].desktopDriver, 'native');
    assert.equal(loaded.version, 3);
    assertPreservedGeminiFields(loaded.platforms['gemini-desktop']);

    // Disk bytes remain untouched; anti-tampering integrity stays intact.
    assert.equal(readFileSync(filePath, 'utf8'), rawOnDisk);
    assert.equal(store.tamperedAlert, null);
    assert.equal(store.checkDiskIntegrity(), true);
    assert.equal(readdirSync(dir).some(name => name.includes('.corrupt.')), false);

    // First normal save increments version once and persists canonical 'native'.
    const updated = store.update({ global: { maxConcurrent: 4 } }, loaded.version);
    assert.equal(updated.version, loaded.version + 1);
    assert.equal(updated.global.maxConcurrent, 4);
    assert.equal(updated.platforms['gemini-desktop'].desktopDriver, 'native');
    assertPreservedGeminiFields(updated.platforms['gemini-desktop']);

    const savedOnDisk = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(savedOnDisk.version, loaded.version + 1);
    assert.equal(savedOnDisk.platforms['gemini-desktop'].desktopDriver, 'native');
    assertPreservedGeminiFields(savedOnDisk.platforms['gemini-desktop']);
    assert.equal(store.checkDiskIntegrity(), true);
  });
}

test('SettingsStore.update normalizes legacy UI/RPC desktopDriver patches (auto / cua) to native', t => {
  const { filePath } = makeTempSettingsPath(t);
  const store = new SettingsStore(filePath);

  const afterAuto = store.update(
    { platforms: { 'gemini-desktop': { desktopDriver: 'auto', autoImages: false } } },
    store.get().version
  );
  assert.equal(afterAuto.platforms['gemini-desktop'].desktopDriver, 'native');
  assert.equal(afterAuto.platforms['gemini-desktop'].autoImages, false);
  assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).platforms['gemini-desktop'].desktopDriver, 'native');

  const afterCua = store.update(
    { platforms: { 'gemini-desktop': { desktopDriver: 'cua', structuredDelivery: false } } },
    afterAuto.version
  );
  assert.equal(afterCua.platforms['gemini-desktop'].desktopDriver, 'native');
  assert.equal(afterCua.platforms['gemini-desktop'].structuredDelivery, false);
  assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).platforms['gemini-desktop'].desktopDriver, 'native');
});

test('SettingsStore.update preserves CAS version conflict rejection', t => {
  const { filePath } = makeTempSettingsPath(t);
  const store = new SettingsStore(filePath);
  const currentVersion = store.get().version;

  assert.throws(
    () => store.update({ global: { maxConcurrent: 5 } }, currentVersion + 1),
    err => err && err.code === 'settings-version-conflict'
  );
  assert.equal(store.get().version, currentVersion);
});

for (const badDriver of ['bogus', '', 123, null]) {
  test(`SettingsStore rejects invalid desktopDriver (${JSON.stringify(badDriver)}) on load with corrupt backup and read-only fallback`, t => {
    const { dir, filePath } = makeTempSettingsPath(t);
    const seed = buildLegacySettings(badDriver);
    writeFileSync(filePath, JSON.stringify(seed, null, 2) + '\n', 'utf8');

    const store = new SettingsStore(filePath);
    const fallback = store.get();

    assert.ok(store.tamperedAlert, 'expected tamperedAlert to be set');
    assert.equal(readdirSync(dir).some(name => name.includes('.corrupt.')), true);
    assert.equal(fallback.global.defaultPermission, 'read-only');
    assert.equal(fallback.global.permissionCeiling, 'read-only');
    assert.equal(fallback.platforms['gemini-desktop'].defaultPermission, 'read-only');
    assert.equal(fallback.platforms['gemini-desktop'].permissionCeiling, 'read-only');
    assert.equal(fallback.platforms['gemini-desktop'].desktopDriver, 'native');
  });

  test(`SettingsStore.update rejects invalid desktopDriver (${JSON.stringify(badDriver)}) without mutating state`, t => {
    const { filePath } = makeTempSettingsPath(t);
    const store = new SettingsStore(filePath);
    const before = store.get();
    const diskBefore = readFileSync(filePath, 'utf8');

    assert.throws(
      () => store.update(
        { platforms: { 'gemini-desktop': { desktopDriver: badDriver, autoImages: false } } },
        before.version
      ),
      err => err && err.code === 'invalid-settings'
    );

    assert.deepEqual(store.get(), before);
    assert.equal(readFileSync(filePath, 'utf8'), diskBefore);
  });
}

test('validateSettings accepts native, auto, cua without mutating input and rejects invalid values', () => {
  for (const legacy of ['auto', 'cua', 'native']) {
    const candidate = createDefaultSettings();
    candidate.platforms['gemini-desktop'].desktopDriver = legacy;
    const res = validateSettings(candidate);
    assert.equal(res.ok, true, `expected ${legacy} to validate ok`);
    assert.deepEqual(res.errors, []);
    assert.equal(
      candidate.platforms['gemini-desktop'].desktopDriver,
      legacy,
      `validateSettings must not mutate caller input for ${legacy}`
    );
  }

  const omitted = createDefaultSettings();
  delete omitted.platforms['gemini-desktop'].desktopDriver;
  assert.deepEqual(validateSettings(omitted), { ok: true, errors: [] });

  for (const invalid of ['bogus', '', 123, null, {}]) {
    const candidate = createDefaultSettings();
    candidate.platforms['gemini-desktop'].desktopDriver = invalid;
    const res = validateSettings(candidate);
    assert.equal(res.ok, false, `expected ${JSON.stringify(invalid)} to fail validation`);
    assert.ok(res.errors.length > 0);
  }
});

test('legacy cua migration detects external permission escalation and restores the same version', t => {
  const { filePath } = makeTempSettingsPath(t);
  const seed = buildLegacySettings('cua');
  writeFileSync(filePath, JSON.stringify(seed));
  const store = new SettingsStore(filePath);
  const before = store.get();
  assert.equal(before.platforms['gemini-desktop'].desktopDriver, 'native');
  assert.equal(store.checkDiskIntegrity(), true);
  assert.equal(store.tamperedAlert, null);

  const gemini = seed.platforms['gemini-desktop'];
  gemini.defaultPermission = gemini.permissionCeiling = 'full-access';
  writeFileSync(filePath, JSON.stringify(seed));
  assert.equal(store.checkDiskIntegrity(), false);
  assert.ok(store.tamperedAlert);
  assert.deepEqual(store.get(), before);
  const restored = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(restored.version, seed.version);
  assertPreservedGeminiFields(restored.platforms['gemini-desktop']);
  assert.deepEqual(restored, before);
  assert.equal(store.checkDiskIntegrity(), true);
});
