import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';

function settingsPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'b4-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'settings.json');
}
const policy = settings => settings.platforms['gemini-desktop'];

test('fresh and damaged settings start quiet even with a leftover compatibility file', t => {
  for (const corrupt of [false, true]) {
    const file = settingsPath(t);
    writeFileSync(file + '.folder-access', '{"folderAccess":"home","folderAccessReadOnly":true}');
    if (corrupt) writeFileSync(file, '{');
    const store = new SettingsStore(file);
    assert.equal(policy(store.get()).folderAccess, 'off');
    assert.equal(policy(store.get()).folderAccessReadOnly, false);
    assert.equal(Boolean(store.tamperedAlert), corrupt);
    if (corrupt) assert.equal(policy(store.get()).permissionCeiling, 'read-only');
  }
});

test('old settings inherit the last saved scope, then the historical default, only committing on save', t => {
  for (const missingPlatform of [true, false]) {
    for (const kept of [undefined, 'off', 'workspace', 'home']) {
      const file = settingsPath(t);
      const raw = createDefaultSettings();
      if (missingPlatform) delete raw.platforms['gemini-desktop'];
      else {
        delete policy(raw).folderAccess;
        delete policy(raw).folderAccessReadOnly;
      }
      if (kept) writeFileSync(file + '.folder-access', JSON.stringify({ folderAccess: kept, folderAccessReadOnly: true }));
      const original = JSON.stringify(raw, null, 2);
      writeFileSync(file, original);
      const store = new SettingsStore(file);
      assert.equal(policy(store.get()).folderAccess, kept ?? 'workspace');
      assert.equal(policy(store.get()).folderAccessReadOnly, Boolean(kept));
      assert.equal(readFileSync(file, 'utf8'), original);
      store.update({}, store.get().version);
      assert.equal(policy(JSON.parse(readFileSync(file, 'utf8'))).folderAccess, kept ?? 'workspace');
    }
  }
});

test('explicit settings take precedence over compatibility data', t => {
  for (const folderAccess of ['off', 'workspace', 'home']) {
    const file = settingsPath(t);
    const raw = createDefaultSettings();
    policy(raw).folderAccess = folderAccess;
    writeFileSync(file, JSON.stringify(raw));
    writeFileSync(file + '.folder-access', '{"folderAccess":"home","folderAccessReadOnly":true}');
    assert.deepEqual(policy(new SettingsStore(file).get()), policy(raw));
  }
});
