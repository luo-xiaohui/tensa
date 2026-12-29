import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnectorSetup } from '../src/backends/gemini-desktop/connector-setup.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver, selectNativeMainWindow, NATIVE_SWIFT_SOURCE } from '../src/backends/gemini-desktop/native-driver.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { Sessions } from '../src/mac-agent-host/sessions.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createDaemonLogger } from '../src/shared/daemon-log.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SUPPORTED_UI_RPC_METHODS, UiRpcRouter, isMutation } from '../src/core/ui-router.mjs';

const ready = { ok: true, phase: 'awaiting-user' };
const host = { ok: true, mode: 'builtin', connectorId: 'tensa-host', bridgeCommand: '/bin/node /tmp/bridge.mjs',
  bridgeEpoch: 'A', armed: true, armedSource: 'live', bridgeInitializations: 1 };
const setup = (options = {}) => createConnectorSetup({
  getDriver: () => ({ prepareConnector: async () => ready }), isBusy: () => false, snapshot: () => ({ ...host }),
  pollMs: 4, handoffMs: 500, ...options
});

test('only healthy builtin snapshots are eligible and the busy gate runs before any driver call', () => {
  for (const patch of [{ mode: 'external' }, { ok: false }, { connectorId: '@id' }, { bridgeCommand: '' },
    { bridgeCommand: 'bad\ncommand' }]) {
    const flow = setup({ snapshot: () => ({ ...host, ...patch }), getDriver: () => assert.fail() });
    assert.equal(flow.start().code, 'host-unavailable');
    assert.equal(flow.active, false);
  }
  assert.equal(setup({ isBusy: () => true, snapshot: () => assert.fail() }).start().code, 'busy');
});

test('single flight, abort of pending preparation, waiter cancellation and late result isolation', async () => {
  const late = Promise.withResolvers();
  let captured;
  const flow = setup({ getDriver: () => ({ prepareConnector: args => { captured = args; return late.promise; } }) });
  assert.equal(flow.start().state.phase, 'preparing');
  assert.equal(flow.start().code, 'in-progress');
  const waiter = new AbortController();
  const waiting = flow.whenIdle(waiter.signal);
  waiter.abort();
  await waiting;
  assert.ok(flow.active);
  assert.equal(captured.command, host.bridgeCommand);
  assert.equal(captured.connectorName, host.connectorId);
  assert.equal((await flow.cancel()).state.code, 'cancelled');
  assert.ok(captured.signal.aborted);
  late.resolve(ready);
  await delay(1);
  assert.equal(flow.active, false);
  assert.equal(flow.status().code, 'cancelled');
});

test('timeouts bound the native step as well as the human handoff', async () => {
  for (const options of [{ handoffMs: 12 }, { prepareMs: 10,
    getDriver: () => ({ prepareConnector: () => new Promise(() => {}) }) }]) {
    const flow = setup(options);
    flow.start();
    await delay(35);
    assert.equal(flow.status().code, 'connector-timeout');
    assert.equal(flow.active, false);
  }
});

test('handshake after handoff is required even on an already live host, excluding diagnostics and stale instances', async () => {
  const sessions = new Sessions({ instanceId: 'A' });
  sessions.create({ instanceId: 'A' });
  const flow = setup({ snapshot: () => ({ ...host, bridgeInitializations: sessions.bridgeInitializations }) });
  flow.start();
  sessions.create({ instanceId: 'A' }); // Before handoff
  await delay(10);
  sessions.create({ instanceId: 'A', arm: false });
  sessions.create({ instanceId: 'B' });
  sessions.create({});
  await delay(15);
  assert.equal(flow.status().phase, 'awaiting-user');
  assert.equal(sessions.bridgeInitializations, 2);
  sessions.create({ instanceId: 'A' });
  await delay(12); // The production poll intentionally does not keep Node alive.
  assert.deepEqual(flow.status(), { phase: 'done', ok: true, result: 'connected' });
});

test('a replacement host or an inherited ready state never confirms setup', async () => {
  const current = { ...host, armedSource: 'persisted' };
  const flow = setup({ snapshot: () => ({ ...current }) });
  flow.start();
  await delay(10);
  current.bridgeInitializations++;
  await delay(10);
  assert.equal(flow.status().phase, 'awaiting-user');
  current.bridgeEpoch = 'B';
  await delay(12);
  assert.equal(flow.status().code, 'host-changed');
});

test('native failure codes fall back without replay, leaking command text or retaining the task gate', async () => {
  for (const code of ['connector-tab-timeout', 'connector-already-exists', 'connector-form-unsupported', 'connector-form-not-empty',
    'connector-prefill-unverified', 'ax-not-trusted', 'window-identity-mismatch']) {
    let calls = 0;
    const flow = setup({ getDriver: () => ({ prepareConnector() {
      calls++;
      if (code === 'ax-not-trusted') throw Object.assign(new Error(host.bridgeCommand), { code });
      return { ok: false, code, error: host.bridgeCommand };
    } }) });
    flow.start();
    await flow.whenIdle();
    assert.equal(calls, 1);
    assert.deepEqual(flow.status(), { phase: 'done', ok: false, code });
    assert.equal(flow.active, false);
  }
});

test('local workbench and native Antigravity accept zero arguments, embed and external panels are denied', async () => {
  const calls = [];
  const methods = ['gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup'];
  const store = createRpcStore();
  for (const method of methods) assert.equal(store.supportsMethod(method), false);
  store.state.status = { supportedMethods: methods };
  for (const method of methods) assert.equal(store.supportsMethod(method), true);
  store.dispose();
  const backend = Object.fromEntries(methods.map(method => [method.slice(7), (...args) => {
    calls.push([method, args]);
    return { ok: true };
  }]));
  const router = new UiRpcRouter({ orchestrator: { backends: { 'gemini-desktop': backend } } });
  const consoleScope = { isConsoleSession: true, hostKind: 'workbench' };
  for (const method of methods) {
    assert.ok(SUPPORTED_UI_RPC_METHODS.includes(method));
    assert.equal(isMutation(method), method !== methods[1]);
    for (const params of [{ command: 'x' }, { selector: 'Delete' }, { connectorName: 'x' }, [], null]) {
      assert.equal((await router.invoke({ method, params }, consoleScope)).code, 'invalid-params');
    }
    for (const scope of [{ isConsoleSession: false }, { ...consoleScope, isConsoleSession: false },
      { hostKind: 'antigravity', isConsoleSession: false }, { hostKind: 'claude' }, { hostKind: 'codex' }]) {
      assert.equal((await router.invoke({ method }, scope)).code, 'forbidden-method');
    }
    for (const scope of [consoleScope, {}, { hostKind: 'antigravity' }, { hostKind: 'agy' }]) {
      assert.ok((await router.invoke({ method }, scope)).ok);
    }
  }
  assert.deepEqual(calls, methods.flatMap(m => Array.from({ length: 4 }, () => [m, []])));
  const proxy = new UiRpcRouter({ remote: async (rpc, body) => {
    assert.equal(rpc, 'ui.rpc');
    assert.ok(['workbench', 'antigravity'].includes(body.hostKind));
    return router.invoke(body, { hostKind: body.hostKind });
  } });
  for (const method of methods) {
    assert.ok((await proxy.invoke({ method }, consoleScope)).ok);
    assert.ok((await proxy.invoke({ method })).ok);
    assert.equal((await proxy.invoke({ method, hostKind: 'workbench' }, { hostKind: 'claude' })).code, 'forbidden-method');
  }
  assert.equal(calls.length, 6 * methods.length);
});

test('configuration selects fresh details window under lock without teaching chat to accept it', async () => {
  const target = { pid: 42, windowId: 2, startUs: 123456, width: 1200, height: 800, subrole: 'AXStandardWindow',
    connectorPageSeen: true, hasSidebar: true, minimized: false };
  assert.equal(selectNativeMainWindow([target]).win, null);
  const calls = [];
  const runtime = { cachedWindow: { pid: 1, windowId: 1 },
    async withGuiLock(fn) { calls.push('lock'); return fn(); },
    async ensureIpPreflight() { calls.push('preflight'); } };
  const disc = { ok: true, candidates: [target], appCount: 1, discoveryComplete: true };
  const driver = createNativeDriver(runtime, { runHelper: async (cmd, args, options) => {
    calls.push(cmd);
    if (cmd === 'discover') return disc;
    assert.equal(options.timeoutMs, 26000);
    assert.deepEqual(args, { pid: 42, windowId: 2, expectedStartUs: 123456, timeoutMs: 22000,
      command: host.bridgeCommand, connectorName: host.connectorId, description: 'Tensa local tools for Gemini' });
    return ready;
  } });
  const flow = setup({ getDriver: () => driver });
  flow.start();
  await delay(10);
  assert.equal(flow.status().phase, 'awaiting-user');
  await flow.cancel();
  assert.deepEqual(calls, ['lock', 'preflight', 'discover', 'prepare-connector']);
  assert.equal(runtime.cachedWindow, null);
  disc.candidates.push({ ...target, windowId: 3 });
  flow.start();
  await flow.whenIdle();
  assert.equal(flow.status().code, 'connector-window-unavailable');
  assert.equal(calls.at(-1), 'discover');
  disc.candidates = [target];
  disc.blocked = true;
  flow.start();
  await flow.whenIdle();
  assert.equal(flow.status().code, 'connector-window-unavailable');
  assert.equal(calls.at(-1), 'discover');
});

test('backend protects pending work, space operations, folder authorization and queue during handoff', async t => {
  const root = mkdtempSync(join(tmpdir(), 'connector-'));
  const previous = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    process.env.HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const driver = { prepareConnector: async () => ready, isolateSpace: () => assert.fail() };
  const backend = createGeminiDesktopBackend({ paths: getDataPaths(join(root, 'data')), driver, hostController: { snapshot: () => host },
    thinkingReader: null, isScreenLocked: async () => false, notify() {} });
  backend.holdRecoveredRun('busy', {});
  assert.equal(backend.prepareConnector().code, 'busy');
  backend.releaseIsolatedRun('busy');
  const gate = Promise.withResolvers();
  driver.checkFolder = () => gate.promise;
  assert.equal(backend.authorizeFolder(process.env.HOME).ok, true);
  assert.equal(backend.prepareConnector().code, 'busy');
  gate.resolve({ ok: true, authorized: true });
  await delay(1);
  assert.equal(backend.prepareConnector().ok, true);
  t.after(() => backend.cancelConnectorSetup());
  assert.equal(backend.hasPendingWork(), true);
  assert.equal((await backend.isolateSpace()).code, 'gemini-busy');
  assert.equal(backend.authorizeFolder(process.env.HOME).code, 'gemini-busy');
  const ac = new AbortController();
  const lines = [];
  const task = backend.execute({ sessionId: 'gd', runId: 'r', turn: 1, prompt: 'x', permission: 'read-only', model: 'neon',
    effectiveCwd: root, images: [], signal: ac.signal, settings: { platforms: { 'gemini-desktop': {} } },
    registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {}, onEvent() {},
    onStatusLine: text => lines.push(text) }).catch(error => error);
  for (let i = 0; i < 100 && !lines.length; i++) await delay(5);
  ac.abort();
  await backend.cancelConnectorSetup();
  await task;
  assert.ok(lines.some(line => line.includes('等待 Gemini 本机工具配置')), JSON.stringify(lines));
  assert.equal(backend.hasPendingWork(), false);
});

test('Swift limits navigation to five main-window actions and retries only Connectors', () => {
  const source = readFileSync(NATIVE_SWIFT_SOURCE, 'utf8');
  const body = source.slice(source.indexOf('func prepareConnector('), source.indexOf('func testConnector('));
  assert.equal(body.match(/\bpress\(/g)?.length, 1);
  assert.match(body, /guard action\.matches\(current\)/);
  assert.deepEqual([...body.matchAll(/try navigate\(\.(\w+)/g)].map(m => m[1]),
    ['expand', 'customize', 'back', 'connectors', 'create']);
  assert.match(body, /guard dialog == nil, hits\.count == 1/);
  assert.match(body, /wait-connectors-tab".*addingTimeInterval\(5\).*pair: sameConnectorTab/s);
  assert.match(body, /let selectEnd = min\(end, Date\(\)\.addingTimeInterval\(7\)\)/);
  const retry = body.slice(body.indexOf('for attempt in 0...2'), body.indexOf('let listEnd'));
  assert.deepEqual([...retry.matchAll(/try navigate\(\.(\w+)/g)].map(m => m[1]), ['connectors']);
  assert.match(retry, /if tree\.nodes\[tab\]\.selected .*navigate\(\.connectors, tree, until: selectEnd\)/s);
  assert.equal(retry.match(/waitFor\(until: min\(selectEnd,/g)?.length, 2);
  assert.match(retry, /catch DriverError\.code\("connector-tab-timeout".*where attempt < 2.*pair: sameConnectorTab.*customize_tab_skills/s);
  assert.doesNotMatch(retry, /sameConnectorTab\(tree,/);
  assert.match(body, /let listEnd = min\(end, Date\(\)\.addingTimeInterval\(5\)\).*waitFor\(until: listEnd, connectorListReady\)/s);
  assert.doesNotMatch(body.slice(body.indexOf('let dialogEnd')), /try navigate|\bpress\(/);
});

test('only Customize tolerates -25205 and -25200 and a restored details page gets one Back press', () => {
  const source = readFileSync(NATIVE_SWIFT_SOURCE, 'utf8');
  const accept = source.slice(source.indexOf('func connectorPressAccepted('), source.indexOf('func press(_ e: AXUIElement, for action: ConnectorNav)'));
  assert.match(accept, /error == \.success \|\| \(action == \.customize && \(error == \.attributeUnsupported \|\| error == \.failure\)\)/);
  assert.match(source, /guard press\(el, for: action\) else/);
  const open = source.slice(source.indexOf('ctx.connectorStage = "open-customize"'), source.indexOf('ctx.connectorStage = "select-connectors"'));
  assert.match(open, /!tree\.nodes\.contains\(where: ConnectorNav\.back\.matches\).*navigate\(\.customize, tree\)/s);
  assert.match(open, /navigate\(\.customize, tree\).*waitFor\(until: Date\(\)\.addingTimeInterval\(5\).*connectorTab\(\$0\) != nil \|\| \$0\.contains\(where: ConnectorNav\.back\.matches\)/s);
  assert.match(open, /if connectorTab\(tree.nodes\) == nil && tree.nodes.contains\(where: ConnectorNav.back.matches\).*navigate\(\.back, tree\).*pair: sameConnectorTab/s);
  assert.equal(open.match(/navigate\(\.back,/g)?.length, 1);
});

test('Name, Description and Command each use one field-editor insertion with no direct AXValue write', () => {
  const source = readFileSync(NATIVE_SWIFT_SOURCE, 'utf8');
  const body = source.slice(source.indexOf('func prepareConnector('), source.indexOf('func testConnector('));
  const writes = [...body.matchAll(/AXUIElementSetAttributeValue\(\w+, (\w+) as CFString/g)].map(m => m[1]);
  assert.deepEqual(writes, ['kAXFocusedAttribute', 'rangeKey', 'kAXSelectedTextAttribute']);
  assert.equal(body.match(/AXUIElementSetAttributeValue\(/g)?.length, 3);
  assert.doesNotMatch(body, /kAXValueAttribute as CFString|attr\(\w+, kAXFocusedAttribute\)|commandOffset/);
  assert.doesNotMatch(body, /NSPasteboard|CGEvent|keyCode|AXUIElementPerformAction|AXConfirm|AXShowMenu/);
  const preflight = body.slice(body.indexOf('func emptyField('), body.indexOf('for offset in values.indices'));
  assert.match(preflight, /connectorForm\(tree.nodes, values: values, written: offset\)/);
  assert.match(preflight, /for index in offset\.\.<form\.fields\.count.*requireEmpty\(el, connectorFields\[index\].*guard writable\(el, kAXFocusedAttribute/s);
  assert.doesNotMatch(preflight, /kAXSelectedText(?:Range)?Attribute/);
  assert.match(body, /let values = \[name, description, command\]/);
  assert.match(body, /let fillStages = \["fill-name", "fill-description", "fill-command"\]/);
  const loop = body.slice(body.indexOf('for offset in values.indices'), body.indexOf('ctx.connectorStage = "verify-next"'));
  assert.match(loop, /fillStages\[offset\].*if offset > 0 .*waitFor.*emptyField\(tree, offset: offset\).*kAXFocusedAttribute as CFString/s);
  assert.match(loop, /addingTimeInterval\(0\.6\).*waitForFieldEditor\(until: editorEnd\).*waitFor\(until: editorEnd.*emptyField\(fresh, offset: offset.*writable\(field, kAXSelectedTextAttribute/s);
  assert.match(loop, /kAXSelectedTextRangeAttribute.*checkFocus.*writable\(el, kAXSelectedTextAttribute.*connectorRangeAtStart.*requireEmpty\(el, connectorFields\[offset\]\)/s);
  assert.match(loop, /kAXSelectedTextAttribute as CFString, values\[offset\] as CFString\) == \.success.*elementsEqual\(values\[offset\]\.utf8\).*addingTimeInterval\(1\).*written: offset \+ 1/s);
  assert.doesNotMatch(loop, /\b(?:continue|repeat|while)\b/);
  assert.match(body, /verifyEnd.*addingTimeInterval\(2\).*pair:.*connectorForm\(.*written: values.count\).ready/s);
  assert.match(source, /testConnector\(check\)/);
  assert.match(source, /func waitForFieldEditor.*interval: TimeInterval = 0\.05/s);
  assert.match(source, /connector-late-field-editor/);
});

test('Settings alone is ineligible and a transient startup window is polled without pressing it', async () => {
  const main = { pid: 51, windowId: 12, startUs: 234567, width: 900, height: 600, subrole: 'AXStandardWindow' };
  const discovered = candidate => ({ ok: true, appCount: 1, discoveryComplete: true, candidates: [candidate] });
  const splash = discovered({ ...main, subrole: 'AXUnknown', windowId: 11 });
  const missing = { ok: false, code: 'gemini-not-running' };
  const calls = [];
  let frames, now = 1;
  const runtime = { async withGuiLock(fn) { return fn(); },
    async ensureIpPreflight() { return { launcherAppPath: '/test/launcher' }; } };
  const driver = createNativeDriver(runtime, {
    now: () => now, launchTimeoutMs: 20, launchPollIntervalMs: 5, sleep: async ms => { now += ms; },
    launchApp: async () => calls.push('launch'),
    runHelper: async (cmd, args) => {
      if (cmd === 'discover') return frames.length > 1 ? frames.shift() : frames[0];
      calls.push([cmd, args.windowId]);
      return ready;
    }
  });
  const flow = setup({ getDriver: () => driver });
  for (const title of ['Settings', 'Gemini — Preferences', 'Gemini - 设置']) {
    frames = [discovered({ ...main, title })];
    flow.start();
    await flow.whenIdle();
    assert.equal(flow.status().code, 'connector-window-unavailable');
  }
  assert.deepEqual(calls, []);
  frames = [missing, splash];
  flow.start();
  await flow.whenIdle();
  assert.equal(flow.status().code, 'gemini-launch-timeout');
  frames = [missing, discovered({ ...splash.candidates[0], minimized: null }), splash, discovered(main)];
  flow.start();
  await delay(5);
  assert.equal(flow.status().phase, 'awaiting-user');
  assert.deepEqual(calls, ['launch', 'launch', ['prepare-connector', main.windowId]]);
  await flow.cancel();
});

test('first unrelated settings save preserves the handoff, changes to a known host and shutdown cancel it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'connector-shutdown-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = getDataPaths(root);
  const backend = createGeminiDesktopBackend({ paths, driver: { prepareConnector: async () => ready },
    hostController: { snapshot: () => host }, thinkingReader: null });
  const orchestrator = new Orchestrator({ paths, eventBus: { async flush() {} }, backends: { 'gemini-desktop': backend } });
  t.after(() => orchestrator.shutdown());
  assert.ok(backend.prepareConnector().ok);
  await delay(1);
  backend.onSettingsUpdated({ global: { notifications: false } });
  await delay(1);
  assert.equal(backend.connectorSetupStatus().phase, 'awaiting-user');
  backend.onSettingsUpdated({ platforms: { 'gemini-desktop': { hostConnectorId: 'another-host' } } });
  await delay(1);
  assert.equal(backend.connectorSetupStatus().code, 'cancelled');
  assert.ok(backend.prepareConnector().ok);
  await delay(1);
  assert.equal(backend.hasPendingWork(), true);
  await orchestrator.shutdown();
  assert.equal(backend.connectorSetupStatus().code, 'cancelled');
  assert.equal(backend.hasPendingWork(), false);
});

test('Swift stages survive the native wrapper, backend and daemon logger without copying helper payloads', async t => {
  const root = mkdtempSync(join(tmpdir(), 'connector-log-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logPath = join(root, 'daemon.log');
  const logger = createDaemonLogger({ logPath });
  const target = { pid: 42, windowId: 2, startUs: 123456, width: 1000, height: 800, subrole: 'AXStandardWindow' };
  let receipt;
  const runtime = { async withGuiLock(fn) { return fn(); }, async ensureIpPreflight() {} };
  const driver = createNativeDriver(runtime, { runHelper: async (cmd, args) => {
    if (cmd === 'discover') return { ok: true, candidates: [target], appCount: 1, discoveryComplete: true };
    return { ...args, ok: false, uiMutated: true, error: host.bridgeCommand, title: 'private-title', ...receipt };
  } });
  const backend = createGeminiDesktopBackend({ paths: getDataPaths(root), driver, logger,
    hostController: { snapshot: () => host }, thinkingReader: null });
  const stages = ['init', 'activate', 'open-customize', 'wait-connectors-tab', 'select-connectors',
    'wait-connectors-list', 'open-dialog', 'wait-dialog', 'fill-name', 'fill-description',
    'focus-command', 'fill-command', 'verify-next'];
  for (const stage of stages) {
    const code = stage === 'activate' ? 'window-inventory-incomplete' : 'connector-prefill-unverified';
    receipt = { code, stage };
    assert.equal(backend.prepareConnector().ok, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(backend.connectorSetupStatus(), { phase: 'done', ok: false, code, stage });
  }
  const lines = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(row => row.stage), stages);
  for (const { ts, level, buildId, epoch, ...row } of lines) {
    assert.equal(level, 'info');
    assert.ok(Number.isSafeInteger(row.durationMs) && row.durationMs >= 0);
    assert.deepEqual(row, { event: 'connector_setup_finished', ok: false, stage: row.stage,
      code: row.stage === 'activate' ? 'window-inventory-incomplete' : 'connector-prefill-unverified', durationMs: row.durationMs });
  }
  const raw = readFileSync(logPath, 'utf8');
  for (const secret of [host.connectorId, host.bridgeCommand, 'private-title', 'Tensa local tools for Gemini']) {
    assert.ok(!raw.includes(secret));
  }
});

test('connector diagnostics drop untrusted codes and stages, including syntactically valid private names', async () => {
  const events = [];
  const logger = { info(event, fields) { events.push({ event, ...fields }); } };
  for (const stage of [host.connectorId, host.bridgeCommand, 'a'.repeat(33), 'bad\nvalue', { text: 'secret' }]) {
    const flow = setup({ logger, getDriver: () => ({ prepareConnector() {
      throw Object.assign(new Error(host.bridgeCommand), { code: 'private-name', stage });
    } }) });
    flow.start();
    await flow.whenIdle();
    assert.deepEqual(flow.status(), { phase: 'done', ok: false, code: 'connector-failed' });
  }
  assert.equal(events.length, 5);
  for (const row of events) {
    assert.deepEqual(row, { event: 'connector_setup_finished', ok: false, code: 'connector-failed', durationMs: row.durationMs });
  }
});

test('connector finishes once per accepted request on success, cancellation or timeout, even with a broken logger', async () => {
  const events = [];
  const logger = { info(event, fields) { events.push({ event, ...fields }); throw Error('sink unavailable'); } };
  let count = 1;
  const flow = setup({ logger, snapshot: () => ({ ...host, bridgeInitializations: count }), handoffMs: 100 });
  flow.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(flow.start().code, 'in-progress');
  assert.equal(events.length, 0);
  count++;
  await delay(15);
  assert.equal(flow.status().result, 'connected');
  flow.start();
  await flow.cancel();
  const timed = setup({ logger, handoffMs: 8 });
  timed.start();
  await delay(25);
  assert.equal(timed.active, false);
  assert.deepEqual(events.map(({ ok, code }) => [ok, code]), [[true, undefined], [false, 'cancelled'], [false, 'connector-timeout']]);
});
