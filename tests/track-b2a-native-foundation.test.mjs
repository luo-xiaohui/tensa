import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertVerifiedNativeHelper,
  createNativeDriver,
  DEFAULT_NATIVE_HELPER,
  execHelper,
  NATIVE_SWIFT_SOURCE,
  spawnObserver,
  verifyNativeHelper
} from '../src/backends/gemini-desktop/native-driver.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function makeTempHelper(t, { stamp, source = 'let x = 1\n', binary = '#!/bin/sh\necho ran >> "$0.ran"\n' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-b2a-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'dist'), { recursive: true });
  const helper = join(root, 'dist', 'gemini-native-driver');
  writeFileSync(helper, binary);
  chmodSync(helper, 0o755);
  if (source !== null) {
    mkdirSync(join(root, 'src/backends/gemini-desktop'), { recursive: true });
    writeFileSync(join(root, 'src/backends/gemini-desktop/gemini-native-driver.swift'), source);
  }
  const good = {
    swiftVersion: 'test',
    flags: ['-Onone'],
    sourceSha256: sha256(Buffer.from(source ?? '')),
    binarySha256: sha256(Buffer.from(binary)),
    signing: { identity: 'adhoc', identifier: 'local.agy-subagents.gemini-native-driver' }
  };
  const value = typeof stamp === 'function' ? stamp(good) : stamp;
  if (value !== undefined) writeFileSync(`${helper}.stamp.json`, JSON.stringify(value));
  return helper;
}

const SIDEBAR = [
  '- [0] AXButton (Fix build [GD:t1], Ready) [id=sidebar.conversation.conv1 selected]',
  '- [1] AXButton (Other task) [id=sidebar.conversation.conv2]',
  '- [2] AXTextArea (Assign a task)'
].join('\n');

const AFTER_NEW = [
  '- [0] AXButton (New [GD:t2], In progress) [id=sidebar.conversation.conv3]',
  '- [1] AXButton (Fix build [GD:t1], Ready) [id=sidebar.conversation.conv1]',
  '- [2] AXButton (Stop response) [id=stop_button]'
].join('\n');

const snap = (md, extra = {}) => ({
  ok: true,
  md,
  complete: true,
  selectedConvId: (/id=sidebar\.conversation\.(\S+) selected/.exec(md) || [])[1] || '',
  hasStop: /stop_button/.test(md),
  draftLength: 0,
  attachments: 0,
  folders: 0,
  ...extra
});

const MAIN_CANDIDATE = {
  pid: 4242,
  windowId: 77,
  title: 'Gemini — Fix build [GD:t1]',
  width: 1280,
  height: 840,
  subrole: 'AXStandardWindow',
  minimized: false,
  main: true,
  focused: true,
  hasComposer: true,
  authSeen: false,
  connectorPageSeen: false,
  hasSidebar: true
};

test('B2a: built Swift binaries carry fixed ad-hoc codesign identifier (no .tmp.) and stamp signing metadata', {
  skip: (process.platform !== 'darwin' || !existsSync(DEFAULT_NATIVE_HELPER)) && 'requires built macOS Swift binaries'
}, () => {
  const targets = [
    { bin: resolve(ROOT, 'dist/gemini-native-driver'), id: 'io.tensa.gemini-native-driver' },
    { bin: resolve(ROOT, 'dist/gemini-ax-reader'), id: 'io.tensa.gemini-ax-reader' }
  ];
  for (const { bin, id } of targets) {
    assert.ok(existsSync(bin), `${bin} exists`);
    const stamp = JSON.parse(readFileSync(`${bin}.stamp.json`, 'utf8'));
    assert.deepEqual(stamp.signing, { identity: 'adhoc', identifier: id });
    assert.equal(stamp.binarySha256, sha256(readFileSync(bin)));
    let info = '';
    try {
      execFileSync('/usr/bin/codesign', ['-dvv', bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      info = `${err.stdout || ''}\n${err.stderr || ''}`;
    }
    if (!info) {
      const res = execFileSync('/usr/bin/codesign', ['-dvv', bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      info = res;
    }
    // codesign -dvv writes metadata to stderr even on exit 0; capture via sh redirection to be certain.
    const full = execFileSync('/bin/sh', ['-c', '/usr/bin/codesign -dvv "$1" 2>&1', '_', bin], { encoding: 'utf8' });
    assert.match(full, new RegExp(`^Identifier=${id.replace(/\./g, '\\.')}$`, 'm'));
    assert.doesNotMatch(full, /\.tmp\./);
  }
});

test('B2a: assertVerifiedNativeHelper, execHelper and spawnObserver refuse tampered or unstamped binaries while allowing legacy stamps without signing', async t => {
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  // Missing binary -> native-helper-failed
  assert.throws(
    () => assertVerifiedNativeHelper('/nonexistent/gemini-native-driver', { command: 'probe' }),
    { code: 'native-helper-failed' }
  );

  // Tampered binary -> native-helper-untrusted (never executed)
  const tampered = makeTempHelper(t, { stamp: g => ({ ...g, binarySha256: 'f'.repeat(64) }) });
  assert.throws(
    () => assertVerifiedNativeHelper(tampered, { command: 'observe' }),
    { code: 'native-helper-untrusted' }
  );
  await assert.rejects(execHelper(tampered, 'snapshot', {}), { code: 'native-helper-untrusted' });
  const tamperedIt = spawnObserver(tampered, {});
  await assert.rejects((async () => { for await (const _ of tamperedIt); })(), { code: 'native-helper-untrusted' });
  assert.equal(existsSync(`${tampered}.ran`), false, 'tampered helper must never execute');

  // Unstamped binary with source present -> native-helper-untrusted (never executed)
  const unstamped = makeTempHelper(t, { stamp: undefined });
  const unstampedIt = spawnObserver(unstamped, {});
  await assert.rejects((async () => { for await (const _ of unstampedIt); })(), { code: 'native-helper-untrusted' });
  assert.equal(existsSync(`${unstamped}.ran`), false, 'unstamped helper must never execute');

  // Legacy stamp without `signing` field still passes at runtime
  const legacy = makeTempHelper(t, {
    stamp: g => {
      const { signing: _omitted, ...rest } = g;
      return rest;
    }
  });
  assert.equal(verifyNativeHelper(legacy).ok, true);
  assert.equal(assertVerifiedNativeHelper(legacy, { command: 'probe' }).ok, true);
});

test('B2a: Swift source sets uiMutated = true strictly BEFORE setValue and stop AX write calls', () => {
  const swift = readFileSync(NATIVE_SWIFT_SOURCE, 'utf8');

  // setValue in send()
  const setValueIdx = swift.indexOf('AXUIElementSetAttributeValue(composer, kAXValueAttribute');
  assert.ok(setValueIdx > 0, 'AXUIElementSetAttributeValue call exists');
  const beforeSetValue = swift.slice(Math.max(0, setValueIdx - 300), setValueIdx);
  assert.match(beforeSetValue, /uiMutated\s*=\s*true/, 'uiMutated = true must precede AXUIElementSetAttributeValue');

  // stop() press
  const stopFnStart = swift.indexOf('func stop(_ a: [String: Any])');
  const stopFnEnd = swift.indexOf('func probe()');
  assert.ok(stopFnStart > 0 && stopFnEnd > stopFnStart);
  const stopBody = swift.slice(stopFnStart, stopFnEnd);
  const stopMutIdx = stopBody.indexOf('uiMutated = true');
  const stopPressIdx = stopBody.indexOf('press(t.elements[si])');
  assert.ok(stopMutIdx > 0 && stopPressIdx > stopMutIdx, 'uiMutated = true must precede press() in stop()');
});

test('B2a: Swift self-test covers AXHeading replyIdentityGate (positive & negative) and expectedStartUs rejects mismatched PID', {
  skip: !existsSync(DEFAULT_NATIVE_HELPER) && 'helper not built'
}, () => {
  const out = JSON.parse(execFileSync(DEFAULT_NATIVE_HELPER, ['self-test'], { encoding: 'utf8' }));
  assert.deepEqual(out.failures, []);
  assert.equal(out.ok, true);

  // Microsecond PID start-time mismatch -> gemini-window-not-found, before-send, uiMutated: false, fallbackSafe: true
  const mismatch = JSON.parse(execFileSync(
    DEFAULT_NATIVE_HELPER,
    ['snapshot'],
    { input: JSON.stringify({ pid: process.pid, windowId: 1, expectedStartUs: 12345 }), encoding: 'utf8' }
  ));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'gemini-window-not-found');
  assert.equal(mismatch.phase, 'before-send');
  assert.equal(mismatch.uiMutated, false);
  assert.equal(mismatch.fallbackSafe, true);
});

test('B2a: explicit runtime API allows listGeminiPids and performs native background launch', async () => {
  let foreignCalls = 0;
  const launchCalls = [];
  const preflightCalls = [];
  const fb = {
    autoLaunch: true,
    cachedWindow: null,
    launcherAppPath: '/Applications/Gemini.app',
    async withGuiLock(fn) { return fn(); },
    async ensureIpPreflight(o) {
      preflightCalls.push(o || {});
      return { ok: true, launcherAppPath: '/Applications/Gemini.app' };
    },
    async listGeminiPids() { return [4242]; },
    foreignMethod() { foreignCalls++; throw new Error('foreignMethod must not be called'); },
    findMainWindow() { foreignCalls++; throw new Error('findMainWindow must not be called'); }
  };

  let discoverCount = 0;
  const runHelper = async (cmd) => {
    if (cmd === 'discover') {
      discoverCount++;
      if (discoverCount === 1) {
        return { ok: false, code: 'gemini-not-running', candidates: [], windowCount: 0, phase: 'before-send', uiMutated: false, fallbackSafe: true };
      }
      return { ok: true, candidates: [MAIN_CANDIDATE], windowCount: 1 };
    }
    if (cmd === 'snapshot') {
      return discoverCount >= 2 ? snap(SIDEBAR) : snap(AFTER_NEW);
    }
    if (cmd === 'send') {
      return { ok: true, submitted: true, sendState: 'confirmed', started: true, uiMutated: true };
    }
    return { ok: true };
  };

  const d = createNativeDriver(fb, {

    runHelper,
    launchApp: async launcherPath => { launchCalls.push(launcherPath); },
    identityTimeoutMs: 20,
    identityIntervalMs: 1,
    launchTimeoutMs: 500,
    launchPollIntervalMs: 1,
    sleep: async () => {}
  });

  // listGeminiPids is explicitly exposed by the Native driver
  assert.deepEqual(await d.listGeminiPids(), [4242]);
  assert.equal(d.foreignMethod, undefined);
  assert.equal(d.findMainWindow, undefined);

  // dispatchNewTask triggers native background launch when discover reports gemini-not-running
  const res = await d.dispatchNewTask({ text: 'hello after launch', shortTag: 't2' });
  assert.equal(res.ok, true);
  assert.equal(res.backend, 'native');
  assert.deepEqual(launchCalls, ['/Applications/Gemini.app']);
  assert.ok(preflightCalls.some(p => p.force === true), 'ensureIpPreflight({ force: true }) was called');
  assert.equal(foreignCalls, 0);
});
