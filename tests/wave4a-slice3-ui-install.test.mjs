import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { manage, servicePlist } from '../scripts/universal.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

function setupEnv(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-w4a3-'));
  const paths = getDataPaths(join(home, 'data'));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex/config.toml'), '# keep\n');
  writeFileSync(join(home, '.claude.json'), '{"permissions":["keep"]}');
  let loaded = false;
  const calls = [];
  const opt = {
    home,
    paths,
    ctl(action) {
      calls.push(action);
      if (action === 'print' && !loaded) throw Error('not registered');
      if (action === 'bootstrap') loaded = true;
      if (action === 'bootout') loaded = false;
      return '';
    }
  };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, opt, calls, run: (...args) => manage(args, opt) };
}

test('Wave 4A-8: corrupted unrelated claude-desktop config does not crash --doctor or --upgrade', async t => {
  const { home, run } = setupEnv(t);
  await run('--install', '--codex');
  const brokenDesktop = join(home, 'Library/Application Support/Claude/claude_desktop_config.json');
  mkdirSync(join(home, 'Library/Application Support/Claude'), { recursive: true });
  writeFileSync(brokenDesktop, '{ broken json');

  const doc = await run('--doctor');
  assert.equal(doc.configs['claude-desktop'].corrupted, true);
  assert.equal(doc.configs.codex.registered, true);
  assert.deepEqual(doc.problems, []);

  const up = await run('--upgrade');
  assert.equal(up.installed, true);
});

test('Wave 4A-8: rollback restores applied files even if bootout throws and retries bootstrap', async t => {
  const { home, paths, opt, run } = setupEnv(t);
  await run('--install', '--codex');
  const codexSkill = join(home, '.agents/skills/tensa/SKILL.md');
  const beforeSkill = readFileSync(codexSkill, 'utf8');
  const customSkill = join(home, 'new-skill.md');
  writeFileSync(customSkill, '# updated skill\n');

  let bootouts = 0;
  let bootstraps = 0;
  const origCtl = opt.ctl;
  // Trigger a reload failure by forcing plist change + throwing on bootstrap after reload
  const plist = join(home, 'Library/LaunchAgents/io.tensa.daemon.plist');
  const priorPlist = readFileSync(plist, 'utf8');
  opt.ctl = (action, ...rest) => {
    if (action === 'bootout') {
      bootouts++;
      return origCtl(action, ...rest);
    }
    if (action === 'bootstrap') {
      bootstraps++;
      // Fail all 16 forward attempts; succeed on rollback attempt 2
      if (bootstraps <= 17) throw Error('transient launchctl failure');
      return origCtl(action, ...rest);
    }
    return origCtl(action, ...rest);
  };
  // Use serviceProxyEnv in settings to force plist change (reload=true)
  mkdirSync(paths.stateDir, { recursive: true });
  writeFileSync(paths.settingsJson, JSON.stringify({ global: { serviceProxyEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' } } }));

  await assert.rejects(
    manage(['--upgrade'], { ...opt, skillSource: customSkill, bootstrapRetryDelayMs: 10 }),
    /transient launchctl failure/
  );
  assert.equal(readFileSync(codexSkill, 'utf8'), beforeSkill, 'skill file must be restored on rollback');
  assert.equal(readFileSync(plist, 'utf8'), priorPlist, 'plist must be restored on rollback');
  assert.ok(bootouts >= 1 && bootstraps >= 18, 'rollback must retry bootstrap without masking original error');
});

test('Wave 4A-8: --upgrade --force refreshes modified managed skill while bare --upgrade still refuses', async t => {
  const { home, run } = setupEnv(t);
  await run('--install', '--codex');
  const codexSkill = join(home, '.agents/skills/tensa/SKILL.md');
  const orig = readFileSync(codexSkill, 'utf8');
  writeFileSync(codexSkill, orig + '\n# manual edit\n');

  await assert.rejects(run('--upgrade'), /File conflict/);
  const forced = await run('--upgrade', '--force');
  assert.equal(forced.installed, true);
  assert.equal(readFileSync(codexSkill, 'utf8'), orig);
});

test('Wave 4A-8: servicePlist preserves prior loopback proxy when upgrading from non-proxy shell and prefers settings', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-plist-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const prevEnv = {};
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    prevEnv[k] = process.env[k];
    delete process.env[k];
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const existing = '<key>EnvironmentVariables</key><dict><key>HTTP_PROXY</key><string>http://127.0.0.1:7890</string></dict>';
  const preserved = servicePlist({ label: 'local.agy-subagents', home, dataDir: join(home, 'data'), existingPlist: existing });
  assert.match(preserved, /<key>HTTP_PROXY<\/key><string>http:\/\/127\.0\.0\.1:7890<\/string>/);

  const settingsPath = join(home, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ global: { serviceProxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:9999' } } }));
  const fromSettings = servicePlist({ label: 'local.agy-subagents', home, dataDir: join(home, 'data'), existingPlist: existing, settingsPath });
  assert.match(fromSettings, /<key>HTTPS_PROXY<\/key><string>http:\/\/127\.0\.0\.1:9999<\/string>/);
  assert.doesNotMatch(fromSettings, /7890/);
});

test('Wave 4A-7: Web main.mjs wires onNavigateSession and Native index.mjs wires unconfirmed receipt recovery bar', () => {
  const webMain = readFileSync(join(process.cwd(), 'src/ui/web/main.mjs'), 'utf8');
  assert.match(webMain, /SettingsView,\{onBack:leaveSettings[\s\S]*?onNavigateSession:/);
  assert.match(webMain, /onSelectionChange:id=>\{if\(id\)setCreating\(false\);selection\.remember\(id\);select\(id\|\|''\);\}/);

  const nativeIdx = readFileSync(join(process.cwd(), 'src/ui/native/index.mjs'), 'utf8');
  assert.match(nativeIdx, /nativeSubmission\.unconfirmed\(\)/);
  assert.match(nativeIdx, /agysub-native-receipts/);
  assert.match(nativeIdx, /draft:\s*newRunDraft/);
});
