import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/db/schema.mjs';
import { ensureBuilt, manage } from '../scripts/universal.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function makeTmp(t, prefix = 'agy-pre-b3-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakePluginRoot(t, {
  includeLauncher = true,
  includeDriver = true,
  includeSource = true,
  stamp = 'valid'
} = {}) {
  const root = makeTmp(t, 'agy-pre-b3-plugin-');
  mkdirSync(join(root, 'dist'), { recursive: true });
  mkdirSync(join(root, 'sidecars', 'core'), { recursive: true });
  mkdirSync(join(root, 'skills'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });

  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin/tensa.mjs'), 'export {};');
  writeFileSync(join(root, 'dist/mcp-server.mjs'), 'export {};\n');
  writeFileSync(join(root, 'sidecars/core/main.mjs'), 'export {};\n');
  writeFileSync(join(root, 'dist/peercred.node'), 'fake-addon');
  writeFileSync(join(root, 'skills/universal.md'), '---\nname: tensa\n---\n# Universal\n');
  writeFileSync(join(root, 'assets/Tensa.icns'), 'icns-placeholder');

  if (includeLauncher) {
    const launcherPath = join(root, 'dist/tensa-launcher');
    writeFileSync(launcherPath, '#!/bin/sh\nexit 0\n');
    chmodSync(launcherPath, 0o755);
  }

  const sourceText = 'let nativeDriver = 1\n';
  if (includeSource) {
    mkdirSync(join(root, 'src/backends/gemini-desktop'), { recursive: true });
    writeFileSync(join(root, 'src/backends/gemini-desktop/gemini-native-driver.swift'), sourceText);
  }

  const driverBin = '#!/bin/sh\nexit 0\n';
  if (includeDriver) {
    const driverPath = join(root, 'dist/gemini-native-driver');
    writeFileSync(driverPath, driverBin);
    chmodSync(driverPath, 0o755);
    if (stamp === 'valid') {
      writeFileSync(`${driverPath}.stamp.json`, JSON.stringify({
        swiftVersion: 'Apple Swift version test',
        flags: ['-Onone'],
        sourceSha256: sha256(Buffer.from(sourceText)),
        binarySha256: sha256(Buffer.from(driverBin))
      }, null, 2));
    } else if (stamp === 'stale') {
      writeFileSync(`${driverPath}.stamp.json`, JSON.stringify({
        swiftVersion: 'Apple Swift version test',
        flags: ['-Onone'],
        sourceSha256: '0'.repeat(64),
        binarySha256: sha256(Buffer.from(driverBin))
      }, null, 2));
    } else if (stamp === 'invalid-json') {
      writeFileSync(`${driverPath}.stamp.json`, '{ not valid json');
    }
  }

  return root;
}

// ============================================================================
// 1. Real SQLite DatabaseSync: submission-unknown idempotent migration repair
// ============================================================================

test('DB migration: repairs latest submission-unknown run and session, preserves newer normal input_required, and is idempotent', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  // Initialize schema to CURRENT_SCHEMA_VERSION
  runMigrations(db);

  const now = Date.now();
  const insertSession = db.prepare(`
    INSERT INTO sessions (
      session_id, backend, role, title, conversation_id, cwd, effective_cwd,
      model, effort, permission, backend_session_id, start_fingerprint_json,
      worktree_path, status, turn_count, created_at, updated_at, latest_status_phase
    ) VALUES (?, 'gemini-desktop', 'reviewer', ?, '', '/tmp', '/tmp',
      'pro', 'high', 'read-only', '', '{}', '', ?, ?, ?, ?, ?)
  `);
  const insertRun = db.prepare(`
    INSERT INTO runs (
      run_id, session_id, turn, backend, status, prompt_summary, permission,
      error_code, error_message, created_at, started_at, ended_at
    ) VALUES (?, ?, ?, 'gemini-desktop', ?, 'prompt', 'read-only', ?, ?, ?, ?, ?)
  `);

  // Case 1: latest turn is input_required + submission-unknown
  insertSession.run('sess_latest_unknown', 'Latest unknown', 'input_required', 1, now, now, 'input_required');
  insertRun.run('run_latest_1', 'sess_latest_unknown', 1, 'input_required', 'submission-unknown', 'dispatch unconfirmed', now, now, now);

  // Case 2: turn 1 is submission-unknown, but latest turn 2 is a genuine input_required without submission-unknown
  insertSession.run('sess_newer_input', 'Newer valid input', 'input_required', 2, now, now, 'input_required');
  insertRun.run('run_newer_1', 'sess_newer_input', 1, 'input_required', 'submission-unknown', 'old unconfirmed', now, now, now);
  insertRun.run('run_newer_2', 'sess_newer_input', 2, 'input_required', null, null, now + 10, now + 10, now + 10);

  // First migration pass repairs legacy rows
  runMigrations(db);

  const readState = () => ({
    sessLatest: { ...db.prepare('SELECT status, latest_status_phase FROM sessions WHERE session_id = ?').get('sess_latest_unknown') },
    runLatest: { ...db.prepare('SELECT status, error_code FROM runs WHERE run_id = ?').get('run_latest_1') },
    sessNewer: { ...db.prepare('SELECT status, latest_status_phase FROM sessions WHERE session_id = ?').get('sess_newer_input') },
    runNewer1: { ...db.prepare('SELECT status, error_code FROM runs WHERE run_id = ?').get('run_newer_1') },
    runNewer2: { ...db.prepare('SELECT status, error_code FROM runs WHERE run_id = ?').get('run_newer_2') }
  });

  const afterFirst = readState();
  assert.deepEqual(afterFirst.runLatest, { status: 'failed', error_code: 'submission-unknown' });
  assert.deepEqual(afterFirst.sessLatest, { status: 'failed', latest_status_phase: 'error' });

  assert.deepEqual(afterFirst.runNewer1, { status: 'failed', error_code: 'submission-unknown' });
  assert.deepEqual(afterFirst.runNewer2, { status: 'input_required', error_code: null });
  assert.deepEqual(afterFirst.sessNewer, { status: 'input_required', latest_status_phase: 'input_required' });

  // Second consecutive migration pass is completely idempotent
  runMigrations(db);
  const afterSecond = readState();
  assert.deepEqual(afterSecond, afterFirst);
});

// ============================================================================
// 2. scripts/universal.mjs: ensureBuilt() and --doctor hardening
// ============================================================================

test('universal.mjs ensureBuilt() checks dist/tensa-launcher, dist/gemini-native-driver, and stamp on darwin', async t => {
  const complete = makeFakePluginRoot(t);
  assert.equal(ensureBuilt({ pluginRoot: complete, platform: 'darwin' }), true);

  const missingLauncher = makeFakePluginRoot(t, { includeLauncher: false });
  assert.throws(
    () => ensureBuilt({ pluginRoot: missingLauncher, platform: 'darwin' }),
    /Build the plugin first.*dist\/tensa-launcher/
  );
  // Non-darwin does not require macOS-only binaries
  assert.equal(ensureBuilt({ pluginRoot: missingLauncher, platform: 'linux' }), true);

  const missingDriver = makeFakePluginRoot(t, { includeDriver: false });
  assert.throws(
    () => ensureBuilt({ pluginRoot: missingDriver, platform: 'darwin' }),
    /Build the plugin first.*dist\/gemini-native-driver/
  );

  const missingStamp = makeFakePluginRoot(t, { stamp: 'none' });
  assert.throws(
    () => ensureBuilt({ pluginRoot: missingStamp, platform: 'darwin' }),
    /Build the plugin first.*dist\/gemini-native-driver\.stamp\.json/
  );

  const staleStamp = makeFakePluginRoot(t, { stamp: 'stale' });
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.throws(
      () => ensureBuilt({ pluginRoot: staleStamp, platform: 'darwin' }),
      /Build the plugin first.*source-mismatch/
    );
  } finally {
    console.warn = origWarn;
  }

  // Binary-only distribution (no .swift source) without stamp still succeeds
  const binaryOnly = makeFakePluginRoot(t, { includeSource: false, stamp: 'none' });
  assert.equal(ensureBuilt({ pluginRoot: binaryOnly, platform: 'darwin' }), true);

  // manage('--install') fails fast via ensureBuilt() before staging files
  const home = makeTmp(t, 'agy-pre-b3-home-');
  const paths = getDataPaths(join(home, 'data'));
  await assert.rejects(
    manage(['--install', '--codex'], {
      home,
      paths,
      pluginRoot: missingLauncher,
      platform: 'darwin',
      ctl() { throw Error('not registered'); }
    }),
    /Build the plugin first.*dist\/tensa-launcher/
  );
});

test('universal.mjs --doctor reports missing/mismatched gemini-native-driver and non-existent configured launchGuards.launcherAppPath', async t => {
  const home = makeTmp(t, 'agy-pre-b3-doc-');
  const paths = getDataPaths(join(home, 'data'));
  mkdirSync(paths.stateDir, { recursive: true });
  const ctl = () => { throw Error('not registered'); };

  // 1) Healthy plugin root + default settings -> no problems
  const goodRoot = makeFakePluginRoot(t);
  const cleanDoc = await manage(['--doctor'], { home, paths, pluginRoot: goodRoot, platform: 'darwin', ctl });
  assert.equal(cleanDoc.nativeHelper?.ok, true);
  assert.deepEqual(cleanDoc.problems, []);

  // 2) Missing dist/gemini-native-driver -> warning on default --doctor, problem when --gemini-host is requested
  const missingDriverRoot = makeFakePluginRoot(t, { includeDriver: false });
  const missingDriverDoc = await manage(['--doctor'], { home, paths, pluginRoot: missingDriverRoot, platform: 'darwin', ctl });
  assert.equal(missingDriverDoc.nativeHelper?.ok, false);
  assert.equal(missingDriverDoc.nativeHelper?.reason, 'missing');
  assert.ok(missingDriverDoc.warnings.some(w => w.includes('dist/gemini-native-driver') && w.includes('missing')));
  assert.equal(missingDriverDoc.problems.some(p => p.includes('dist/gemini-native-driver')), false);

  const missingDriverStrictDoc = await manage(['--doctor', '--gemini-host'], { home, paths, pluginRoot: missingDriverRoot, platform: 'darwin', ctl });
  assert.ok(missingDriverStrictDoc.problems.some(p => p.includes('dist/gemini-native-driver') && p.includes('missing')));

  // 3) Stale stamp -> warning on default --doctor, problem when --gemini-host is requested
  const staleRoot = makeFakePluginRoot(t, { stamp: 'stale' });
  const origWarn = console.warn;
  console.warn = () => {};
  let staleDoc;
  let staleStrictDoc;
  try {
    staleDoc = await manage(['--doctor'], { home, paths, pluginRoot: staleRoot, platform: 'darwin', ctl });
    staleStrictDoc = await manage(['--doctor', '--gemini-host'], { home, paths, pluginRoot: staleRoot, platform: 'darwin', ctl });
  } finally {
    console.warn = origWarn;
  }
  assert.equal(staleDoc.nativeHelper?.ok, false);
  assert.equal(staleDoc.nativeHelper?.reason, 'source-mismatch');
  assert.ok(staleDoc.warnings.some(w => w.includes('dist/gemini-native-driver') && w.includes('source-mismatch')));
  assert.equal(staleDoc.problems.some(p => p.includes('dist/gemini-native-driver')), false);
  assert.ok(staleStrictDoc.problems.some(p => p.includes('dist/gemini-native-driver') && p.includes('source-mismatch')));

  // 4) Explicitly configured but non-existent launchGuards.launcherAppPath -> recorded in report.problems
  const settings = createDefaultSettings();
  const missingLauncherPath = join(home, 'Applications', 'Missing Custom Gemini.app');
  settings.platforms['gemini-desktop'].launchGuards.launcherAppPath = missingLauncherPath;
  writeFileSync(paths.settingsJson, JSON.stringify(settings, null, 2));

  const badLauncherDoc = await manage(['--doctor'], { home, paths, pluginRoot: goodRoot, platform: 'darwin', ctl });
  assert.equal(Object.hasOwn(badLauncherDoc.paths, 'geminiLauncher'), false);
  assert.ok(
    badLauncherDoc.problems.some(p => p.includes('launchGuards.launcherAppPath') && p.includes(missingLauncherPath)),
    `Expected missing launcherAppPath problem, got: ${JSON.stringify(badLauncherDoc.problems)}`
  );

  // 5) Once that custom launcher exists, the problem clears and paths.geminiLauncher is reported
  mkdirSync(missingLauncherPath, { recursive: true });
  const okLauncherDoc = await manage(['--doctor'], { home, paths, pluginRoot: goodRoot, platform: 'darwin', ctl });
  assert.equal(okLauncherDoc.paths.geminiLauncher, missingLauncherPath);
  assert.deepEqual(okLauncherDoc.problems, []);
});

// ============================================================================
// 3. Documentation de-personalization & v7.24.0 alignment regression guard
// ============================================================================

test('Docs de-personalization: SKILL.md and rules/AGENTS.md contain no personal paths or hardcoded guards', () => {
  const forbidden = ['/Users/alice', 'Custom Gemini.app', '198.18.0.1', '~/.config/ai-tz'];
  const targets = [
    ['skills/tensa/SKILL.md', readFileSync(resolve(ROOT, 'skills/tensa/SKILL.md'), 'utf8')],
    ['rules/AGENTS.md', readFileSync(resolve(ROOT, 'rules/AGENTS.md'), 'utf8')],
    ['README.md', readFileSync(resolve(ROOT, 'README.md'), 'utf8')],
    ['README.zh-CN.md', readFileSync(resolve(ROOT, 'README.zh-CN.md'), 'utf8')],
    ['skills/universal.md', readFileSync(resolve(ROOT, 'skills/universal.md'), 'utf8')]
  ];

  for (const [rel, text] of targets) {
    for (const token of forbidden) {
      assert.equal(text.includes(token), false, `${rel} must not contain personal/hardcoded token: ${token}`);
    }
    assert.doesNotMatch(text, /\b(?:cua-driver|verify:cua)\b/i, `${rel} must not reference legacy cua-driver/verify:cua`);
  }

  const skill = targets[0][1];
  const rules = targets[1][1];

  // SKILL.md documents generic launchGuards, v7.23.0+ native Swift driver, and Codex account/quotaSync metadata
  assert.match(skill, /\/Applications\/Gemini\.app/);
  assert.match(skill, /platforms\.gemini-desktop\.launchGuards/);
  assert.match(skill, /launcherAppPath/);
  assert.match(skill, /requireTunPrefix/);
  assert.match(skill, /timezoneFile/);
  assert.match(skill, /dist\/gemini-native-driver/);
  assert.match(skill, /backendHealth\.codex\.account/);
  assert.match(skill, /\bfp8\b/);
  assert.match(skill, /\bswitchedAt\b/);
  assert.match(skill, /\bquotaSync\b/);

  // rules/AGENTS.md keeps generic launchGuards rule and protected-path red line
  assert.match(rules, /launchGuards/);
  assert.match(rules, /protected config paths as `cwd` to `gemini-desktop`\/`agy`/);
});
