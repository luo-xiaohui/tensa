import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EventBus, REDACT_OVERLAP_CHARS, WIRE_DELTA_MIN_CHARS,
  createWireDeltaDecoder, createWireDeltaEncoder, isWireDeltaEvent
} from '../src/core/event-bus.mjs';
import { SubagentsDaemon, createWireBatch } from '../src/core/daemon.mjs';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { createClaudeBackend, createClaudeStreamParser, resolveClaudeCacheTtl } from '../src/backends/claude/index.mjs';
import {
  buildCodexFingerprintExtras, createCodexBackend, resolveCodexRunConfig, validateCodexImages
} from '../src/backends/codex/index.mjs';
import { NODE24_BIN, getDataPaths } from '../src/shared/constants.mjs';
import { redactText } from '../src/shared/redact.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function tempDir(t, prefix = 'agy-batch-j-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const JWT = [
  Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
  Buffer.from('{"sub":"user-1","iat":1}').toString('base64url'),
  'abcdefghijklmnopqrstuvwxyz0123456789ABCD'
].join('.');
const SECRETS = [
  'sk-ant-AAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'Bearer abcdefghijklmnopqrstuvwx',
  JWT,
  'password: hunter2hunter2',
  'postgres://admin:pa55word@db.internal:5432',
  `ghp_${'a'.repeat(32)}`,
  `-----BEGIN RSA PRIVATE KEY-----\n${'MIIB'.repeat(150)}\n-----END RSA PRIVATE KEY-----`
];

// ------------------------------------------------------------------ 1. EventBus

test('J1-1a EventBus incremental redaction matches full redaction on a 200KB append stream (cross-chunk secrets)', () => {
  const bus = new EventBus(null);
  const seen = [];
  bus.subscribe(msg => seen.push(msg));
  let raw = '';
  let i = 0;
  let checked = 0;
  while (raw.length < 200_000) {
    let chunk = 'lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(1 + (i % 4));
    if (i % 9 === 4) chunk += ` ${SECRETS[i % SECRETS.length]} `;
    raw += chunk;
    // Deliberately cut the visible text at arbitrary offsets so secrets straddle emissions.
    const view = raw.slice(0, raw.length - (i % 17));
    const rec = bus.emit('run_j', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text: view, source: 'claude' } });
    if (i % 5 === 0 || view.length < 4096) {
      assert.equal(rec.payload.text, redactText(view), `emission ${i} (${view.length} chars)`);
      checked++;
    }
    i++;
  }
  assert.ok(checked > 100);

  // A token split exactly across two emissions is still fully redacted once complete.
  const key = 'sk-ant-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
  const head = `${raw} trailing ${key.slice(0, 10)}`;
  const partial = bus.emit('run_j', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text: head, source: 'claude' } });
  assert.equal(partial.payload.text, redactText(head));
  const full = `${head}${key.slice(10)} and more text after the key`;
  const done = bus.emit('run_j', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text: full, source: 'claude' } });
  assert.equal(done.payload.text, redactText(full));
  assert.ok(!done.payload.text.includes(key));
  assert.ok(done.payload.text.endsWith('<redacted-api-key> and more text after the key'));
  for (const secret of ['hunter2hunter2', 'pa55word', JWT, 'abcdefghijklmnopqrstuvwx', 'MIIBMIIB']) {
    assert.ok(!done.payload.text.includes(secret), secret);
  }

  // Backward compatible: runItems and broadcast keep the complete redacted text and payload shape.
  assert.equal(bus.runItems.get('run_j').get('msg').payload.text, done.payload.text);
  assert.deepEqual(Object.keys(done.payload), ['text', 'source']);
  assert.equal(seen.at(-1).kind, 'event');
  assert.equal(seen.at(-1).event.payload.text.length, done.payload.text.length);

  // O(n): the committed redaction prefix trails the stream end closely, so each append only re-redacts a tail.
  const state = bus.redactStates.get('run_j::msg');
  assert.ok(state.commitRaw >= full.length - 4096 - 2 * REDACT_OVERLAP_CHARS, `commit ${state.commitRaw} vs ${full.length}`);
  assert.ok(state.commitRaw <= full.length - REDACT_OVERLAP_CHARS);

  // Terminal update falls back to full redaction and drops the incremental state.
  const final = bus.emit('run_j', { itemId: 'msg', type: 'text_done', status: 'done', payload: { text: full } });
  assert.equal(final.payload.text, redactText(full));
  assert.equal(bus.redactStates.has('run_j::msg'), false);
});

test('J1-1b EventBus incremental redaction is much cheaper than re-redacting the full text every 65ms', () => {
  const chunks = [];
  let raw = '';
  while (raw.length < 120_000) {
    raw += `${'streamed answer text with words '.repeat(3)}\n`;
    chunks.push(raw);
  }
  const bus = new EventBus(null);
  const t0 = performance.now();
  for (const text of chunks) bus.emit('perf', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text } });
  const incremental = performance.now() - t0;
  const t1 = performance.now();
  for (const text of chunks) redactText(text);
  const fullEach = performance.now() - t1;
  assert.equal(bus.runItems.get('perf').get('m').payload.text, redactText(raw));
  assert.ok(incremental * 2 < fullEach, `incremental ${incremental.toFixed(1)}ms vs full ${fullEach.toFixed(1)}ms`);
});

test('J1-1c EventBus non-append rewrites and short texts still use full redaction', () => {
  const bus = new EventBus(null);
  const long = `${'x '.repeat(800)}Bearer abcdefghijklmnopqrstu`;
  bus.emit('r', { itemId: 'a', type: 'text_delta', status: 'running', payload: { text: long } });
  const rewritten = `completely different ${'y '.repeat(800)} sk-ant-${'Q'.repeat(24)}`;
  const rec = bus.emit('r', { itemId: 'a', type: 'text_delta', status: 'running', payload: { text: rewritten } });
  assert.equal(rec.payload.text, redactText(rewritten));
  const short = bus.emit('r', { itemId: 'b', type: 'text_delta', status: 'running', payload: { text: 'apiKey=abcdefgh1234', apiKey: 'zzz' } });
  assert.deepEqual(short.payload, { text: 'apiKey=<redacted>', apiKey: '<redacted>' });
  assert.equal(bus.redactStates.has('r::b'), false);
  // Sensitive sibling keys are redacted on the incremental path too.
  const sib = bus.emit('r', { itemId: 'c', type: 'text_delta', status: 'running', payload: { text: 'z '.repeat(700), token: 'secret-value', nested: { password: 'p' } } });
  assert.equal(sib.payload.token, '<redacted>');
  assert.deepEqual(sib.payload.nested, { password: '<redacted>' });
});

test('J1-1d EventBus throttles running stream rows to 1000ms but keeps 75ms for status/tool/terminal and explicit flush', async () => {
  const writes = [];
  const bus = new EventBus({ async call(method, { items }) { writes.push({ at: Date.now(), items: items.map(i => `${i.itemId}:${i.status}`) }); } });
  const stream = n => bus.emit('run', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text: 'chunk '.repeat(n) } });

  // 1. Pure streaming: nothing written at 75ms, one coalesced write after ~1s (even with a >32KB row).
  const start = Date.now();
  for (let n = 1; n <= 10; n++) stream(n * 1000);
  await sleep(300);
  assert.equal(writes.length, 0, 'streaming rows are not persisted every 75ms');
  await sleep(950);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].items, ['msg:running']);
  assert.ok(writes[0].at - start >= 950, `stream flush delay ${writes[0].at - start}`);

  // 2. A status_line behind a pending stream row pulls the flush forward to 75ms (both rows written).
  stream(11_000);
  await sleep(20);
  bus.emitStatusLine('run', '正在思考…');
  await sleep(150);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].items.sort(), ['msg:running', 'status_line:running']);

  // 3. Tool calls and terminal 'done' rows flush fast.
  stream(12_000);
  bus.emit('run', { itemId: 'tool:1', type: 'tool_call', status: 'running', payload: { name: 'Read' } });
  await sleep(150);
  assert.equal(writes.length, 3);
  stream(13_000);
  bus.emit('run', { itemId: 'msg', type: 'text_done', status: 'done', payload: { text: 'final' } });
  await sleep(150);
  assert.equal(writes.length, 4);
  assert.deepEqual(writes[3].items, ['msg:done']);

  // 4. Explicit flush() persists a pending stream row immediately.
  bus.emit('run', { itemId: 'think', type: 'thinking_delta', status: 'running', payload: { text: 'hmm' } });
  await bus.flush({ strict: true });
  assert.equal(writes.length, 5);
  assert.deepEqual(writes[4].items, ['think:running']);
  assert.equal(bus.flushTimer, null);
});

// ------------------------------------------------------------------ 2. Wire Delta Contract

test('J1-2a Wire delta encoder/decoder contract: delta only for running appends >= 256 chars, full otherwise', () => {
  const enc = createWireDeltaEncoder();
  const dec = createWireDeltaDecoder();
  const ev = (text, status = 'running', extra = {}) => ({ runId: 'r', itemId: 'i', type: 'text_delta', status, updatedSeq: 1, payload: { text, ...extra } });
  const short = 'a'.repeat(WIRE_DELTA_MIN_CHARS - 1);
  assert.equal(enc.encodeEvent(ev(short)).payload.text, short, 'first send is full');
  assert.equal(enc.encodeEvent(ev(`${short}b`)).payload.text, `${short}b`, 'base below 256 chars stays full');
  const base = `${short}b`; // 256 chars
  const wire = enc.encodeEvent(ev(`${base}cdef`, 'running', { source: 'x' }));
  assert.ok(isWireDeltaEvent(wire));
  assert.deepEqual(wire.payload, { source: 'x', _delta: 'cdef', _offset: 256 });
  assert.equal(Object.hasOwn(wire.payload, 'text'), false);
  assert.equal(wire.updatedSeq, 1);
  // Decoder reconstructs the exact text.
  dec.decodeEvent(ev(short));
  dec.decodeEvent(ev(base));
  assert.equal(dec.decodeEvent(wire).payload.text, `${base}cdef`);
  // Non-append rewrite -> full; terminal -> full and cache cleared.
  assert.equal(enc.encodeEvent(ev(`zz${base}`)).payload.text, `zz${base}`);
  assert.equal(enc.encodeEvent(ev(`zz${base}`, 'done')).payload.text, `zz${base}`);
  assert.equal(enc.size, 0);
  assert.equal(enc.encodeEvent(ev(`zz${base}q`)).payload.text, `zz${base}q`, 'after terminal cleanup the next send is full');
  // Decoder without base refuses to guess.
  assert.equal(createWireDeltaDecoder().decodeEvent(wire), null);
  // Bounded caches.
  const small = createWireDeltaEncoder({ max: 4 });
  for (let k = 0; k < 10; k++) small.encodeEvent({ ...ev(base), itemId: `i${k}` });
  assert.equal(small.size, 4);
});

test('J1-2b createWireBatch coalesces by runId::itemId, keeps barriers, and delta-encodes in send order', () => {
  const batch = createWireBatch();
  const e = (itemId, text, status = 'running') => ({ kind: 'event', event: { runId: 'r', itemId, type: 'text_delta', status, payload: { text } } });
  const base = 'b'.repeat(100_000);
  for (let k = 0; k < 30; k++) batch.push(e('msg', base.slice(0, 50_000 + k * 1000)));
  batch.push(e('other', 'x'));
  batch.push(e('msg', base));
  assert.equal(batch.size, 2);
  const first = batch.drain();
  assert.deepEqual(first.map(m => m.event.itemId), ['other', 'msg'], 'newest version moves to the end');
  assert.equal(first[1].event.payload.text.length, 100_000);

  // Non-event messages are ordering barriers: an event before run_status is not merged with one after.
  batch.push(e('msg', `${base}1`));
  batch.push({ kind: 'run_status', runId: 'r', status: 'running' });
  batch.push(e('msg', `${base}12`));
  const second = batch.drain();
  assert.deepEqual(second.map(m => m.kind), ['event', 'run_status', 'event']);
  assert.deepEqual(second[0].event.payload, { _delta: '1', _offset: 100_000 });
  assert.deepEqual(second[2].event.payload, { _delta: '2', _offset: 100_001 });
});

function sseHarness(daemon, query = '') {
  const req = new EventEmitter();
  const chunks = [];
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, writableLength: 0,
    writeHead() {}, write(chunk) { chunks.push(chunk); return true; }, end() { this.writableEnded = true; }, destroy() { this.destroyed = true; }
  });
  daemon._handleOwnerSse(req, res, new URL(`http://127.0.0.1/api/stream${query}`));
  const batches = () => chunks.filter(c => c.startsWith('event: batch\n')).map(c => JSON.parse(c.split('\n')[1].slice(6)));
  return { req, res, chunks, batches, close: () => req.emit('close') };
}

function daemonFixture(t) {
  const dataDir = tempDir(t, 'agy-batch-j-daemon-');
  const daemon = new SubagentsDaemon({ dataDir, uiToken: 'batch-j-token', enableCdpBridge: false });
  daemon.isOwner = true;
  daemon.ownerEpoch = 3;
  daemon.eventBus = new EventBus(null);
  daemon.orchestrator = { activeRuns: new Map(), unconfirmedRunsMeta: new Map() };
  return daemon;
}

async function streamThroughDaemon(daemon, { rounds = 8, baseChars = 100_000, appendChars = 1500 } = {}) {
  let text = `${'streamed long answer text '.repeat(Math.ceil(baseChars / 26))}`.slice(0, baseChars);
  const fullBytes = [];
  daemon.eventBus.emit('run_w', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text } });
  fullBytes.push(Buffer.byteLength(JSON.stringify(daemon.eventBus.runItems.get('run_w').get('msg'))));
  await sleep(70);
  for (let r = 0; r < rounds; r++) {
    // Several versions inside one 50ms window must coalesce into a single wire item.
    for (let k = 0; k < 5; k++) {
      text += ' more words'.repeat(Math.ceil(appendChars / 55));
      daemon.eventBus.emit('run_w', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text } });
    }
    fullBytes.push(Buffer.byteLength(JSON.stringify(daemon.eventBus.runItems.get('run_w').get('msg'))));
    await sleep(70);
  }
  daemon.eventBus.emit('run_w', { itemId: 'msg', type: 'text_done', status: 'done', payload: { text } });
  await sleep(70);
  return { text, fullBytes };
}

test('J1-2c daemon SSE: per-connection coalescing + { _delta, _offset } wire compression with exact reconstruction', async t => {
  const daemon = daemonFixture(t);
  const sse = sseHarness(daemon);
  t.after(() => sse.close());
  const { text, fullBytes } = await streamThroughDaemon(daemon);
  const items = sse.batches().flat();
  const msgItems = items.filter(m => m.kind === 'event' && m.event.itemId === 'msg');
  assert.equal(msgItems.length, 10, 'one wire item per 50ms window (first + 8 rounds + done)');
  assert.equal(msgItems[0].event.payload.text.length, 100_000, 'first send is full');
  for (const m of msgItems.slice(1, -1)) {
    assert.ok(isWireDeltaEvent(m.event));
    assert.equal(Object.hasOwn(m.event.payload, 'text'), false);
  }
  assert.equal(msgItems.at(-1).event.status, 'done');
  assert.equal(msgItems.at(-1).event.payload.text, text, 'terminal event carries the full text');

  const dec = createWireDeltaDecoder();
  const rebuilt = msgItems.slice(0, -1).map(m => dec.decodeEvent(m.event).payload.text);
  assert.equal(rebuilt.at(-1), text);

  const wireBytes = msgItems.slice(1, -1).reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0);
  const naiveBytes = fullBytes.slice(1).reduce((n, b) => n + b, 0);
  assert.ok(wireBytes * 20 < naiveBytes, `delta bytes ${wireBytes} vs full ${naiveBytes}`);

  // A second SSE connection has its own cache: its first event is full.
  const late = sseHarness(daemon);
  t.after(() => late.close());
  daemon.eventBus.emit('run_w', { itemId: 'msg2', type: 'text_delta', status: 'running', payload: { text: 'q'.repeat(300) } });
  await sleep(70);
  daemon.eventBus.emit('run_w', { itemId: 'msg2', type: 'text_delta', status: 'running', payload: { text: 'q'.repeat(400) } });
  await sleep(70);
  const lateItems = late.batches().flat().filter(m => m.event?.itemId === 'msg2');
  assert.equal(lateItems[0].event.payload.text.length, 300);
  assert.deepEqual(lateItems[1].event.payload, { _delta: 'q'.repeat(100), _offset: 300 });
});

test('J1-2d daemon UDS ui.subscribe / subscribe_events: coalesced batches with per-subscription delta cache', async t => {
  const daemon = daemonFixture(t);
  const socket = Object.assign(new EventEmitter(), { destroyed: false });
  daemon.hosts = { leader: { socket } };
  const lines = [];
  const ctx = { socket, isAuthenticated: () => true, getRole: () => 'sidecar-proxy', sendLine: line => lines.push(line) };
  await daemon._processUdsMessage({ id: 1, method: 'ui.subscribe', params: {} }, ctx);
  assert.deepEqual(lines[0], { id: 1, ok: true, result: { subscribed: true } });
  t.after(() => socket.emit('close'));
  const { text, fullBytes } = await streamThroughDaemon(daemon, { rounds: 6 });
  const pushes = lines.slice(1);
  assert.ok(pushes.every(p => p.type === 'host_push' && p.method === 'ui.events' && p.epoch === 3));
  const msgItems = pushes.flatMap(p => p.items).filter(m => m.event?.itemId === 'msg');
  assert.equal(msgItems.length, 8);
  assert.ok(msgItems.slice(1, -1).every(m => isWireDeltaEvent(m.event)));
  const wireBytes = msgItems.slice(1, -1).reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0);
  assert.ok(wireBytes * 20 < fullBytes.slice(1).reduce((n, b) => n + b, 0));

  // The remote CDP bridge (host-link `ui.events` consumer) rebuilds full texts from the deltas.
  const bridge = new CdpHostBridge({ orchestrator: { activeRuns: new Map() }, eventBus: null, settingsStore: null });
  const pushed = [];
  bridge.sessions.set('target-1', { async evalExpr(expr) { pushed.push(expr); return {}; }, close() {} });
  t.after(() => bridge.stop());
  for (const ev of pushes.flatMap(p => p.items)) bridge._onBusMessage(ev);
  // The bridge's internal decoder saw every version; its pending (pre-flush) event holds the full final text.
  const pending = [...bridge.pendingEvents.values()].find(p => p.event.itemId === 'msg');
  assert.equal(pending.event.status, 'done');
  assert.equal(pending.event.payload.text, text);
});

test('J1-2e daemon status payload exposes orchestrator slot summary (null when unsupported)', async t => {
  const daemon = daemonFixture(t);
  assert.equal((await daemon._buildStatusPayload()).slots, null);
  daemon.orchestrator.getSlotSummary = () => ({ claude: { active: 1, max: 4 } });
  assert.deepEqual((await daemon._buildStatusPayload()).slots, { claude: { active: 1, max: 4 } });
});

test('J1-2f CdpHostBridge: per-target delta in Runtime.evaluate, reset on reinjection/forget/failed eval', async t => {
  const eventBus = new EventBus(null);
  const bridge = new CdpHostBridge({ orchestrator: { activeRuns: new Map([['run_c', { sessionId: 's1' }]]) }, eventBus, settingsStore: null });
  const unsub = eventBus.subscribe(msg => bridge._onBusMessage(msg));
  t.after(async () => { unsub(); await bridge.stop(); });
  const exprsA = [];
  const exprsB = [];
  let failB = false;
  const sessA = { async evalExpr(expr) { exprsA.push(expr); return { result: { value: true } }; }, close() {} };
  const sessB = { async evalExpr(expr) { exprsB.push(expr); if (failB) throw new Error('timeout'); return { result: { value: true } }; }, close() {} };
  bridge.sessions.set('A', sessA);
  bridge.sessions.set('B', sessB);
  const payloadOf = expr => JSON.parse(expr.slice(expr.indexOf('__agysubNativePush(') + '__agysubNativePush('.length, expr.indexOf('); true;')));
  const msgOf = expr => payloadOf(expr).items.find(i => i.event.itemId === 'msg');

  let text = 'long cdp answer '.repeat(6400); // ~100KB
  const emit = () => eventBus.emit('run_c', { itemId: 'msg', type: 'text_delta', status: 'running', payload: { text } });
  emit();
  bridge._flushEventsNow();
  assert.equal(msgOf(exprsA.at(-1)).event.payload.text, text);
  const fullExprBytes = Buffer.byteLength(exprsA.at(-1));
  for (let k = 0; k < 3; k++) { text += ' appended'; emit(); }
  bridge._flushEventsNow();
  const deltaExpr = exprsA.at(-1);
  assert.deepEqual(msgOf(deltaExpr).event.payload, { _delta: ' appended'.repeat(3), _offset: 102_400 });
  assert.ok(Buffer.byteLength(deltaExpr) * 50 < fullExprBytes, `expr ${Buffer.byteLength(deltaExpr)} vs ${fullExprBytes}`);
  assert.ok(deltaExpr.startsWith('try {'));

  // Failed delivery on target B resets only B's cache: its next push is full, A keeps deltas.
  failB = true;
  text += ' x'; emit();
  bridge._flushEventsNow();
  await sleep(5);
  failB = false;
  text += ' y'; emit();
  bridge._flushEventsNow();
  assert.ok(isWireDeltaEvent(msgOf(exprsA.at(-1)).event));
  assert.equal(msgOf(exprsB.at(-1)).event.payload.text, text);

  // Detach/re-attach (fresh page realm) -> full text again.
  bridge._forgetTarget('A', sessA);
  bridge.sessions.set('A', sessA);
  text += ' z'; emit();
  bridge._flushEventsNow();
  assert.equal(msgOf(exprsA.at(-1)).event.payload.text, text);

  // Page-side reconstruction from A's pushes equals the final text.
  const dec = createWireDeltaDecoder();
  let last = null;
  for (const expr of exprsA) {
    const item = msgOf(expr);
    if (item) last = dec.decodeEvent(item.event);
  }
  assert.equal(last.payload.text, text);
});

// ------------------------------------------------------------------ 3. Claude cache TTL + usageSource

test('J1-3a resolveClaudeCacheTtl: oneShot/ephemeral -> 5m unless explicit; multi-turn keeps native-1h', () => {
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: { cacheTtl: 'native-1h' }, oneShot: true }), '5m');
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: { cacheTtl: 'native-1h' }, ephemeral: true }), '5m');
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: { cacheTtl: 'native-1h', explicitCacheTtl: true }, oneShot: true }), 'native-1h');
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: { cacheTtl: 'native-1h', cacheTtlExplicit: true }, ephemeral: true }), 'native-1h');
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: { cacheTtl: 'native-1h' } }), 'native-1h');
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: {} }), 'native-1h');
  assert.equal(resolveClaudeCacheTtl({ startFingerprint: { cacheTtl: '5m' } }), '5m');
  assert.equal(resolveClaudeCacheTtl({}), 'native-1h');
});

function writeClaudeFixture(dir) {
  const bin = join(dir, 'claude-fixture');
  const outFile = join(dir, 'out.json');
  writeFileSync(bin, `#!${NODE24_BIN}
const { readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ argv, ttl: process.env.CLAUDE_CODE_PROMPT_CACHE_TTL ?? null }));
if (argv.includes('--input-format')) {
  const settings = JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8'));
  execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], { input: '{}' });
}
process.stdin.resume();
process.stdin.on('end', () => {
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'sid', model: 'claude-sonnet-5-5' },
    { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sid',
      usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 10,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 } }, total_cost_usd: 0.001 }
  ];
  process.stdout.write(lines.map(l => JSON.stringify(l)).join('\\n') + '\\n', () => process.exit(0));
});
`, { mode: 0o700 });
  return { bin, outFile };
}

test('J1-3b Claude adapter writes CLAUDE_CODE_PROMPT_CACHE_TTL=5m only for single-turn runs without an explicit TTL', async t => {
  const dir = tempDir(t, 'agy-batch-j-claude-');
  const fixture = writeClaudeFixture(dir);
  const workspace = join(dir, 'ws');
  mkdirSync(workspace);
  const claude = createClaudeBackend({ paths: getDataPaths(join(dir, 'data')), claudeBin: fixture.bin });
  let n = 0;
  const run = async extras => {
    const usages = [];
    const result = await claude.execute({
      runId: `bj_${++n}`, sessionId: 'session', cwd: workspace, effectiveCwd: workspace,
      prompt: 'fixture', permission: 'read-only', allowWebSearch: false, model: '',
      registerAbortHandler() {}, async onProcessLaunched() {}, async onBackendSessionId() {},
      onStatusLine() {}, onEvent() {}, async onUsage(u) { usages.push(u); }, modelWindows: { resolve: () => ({}) },
      ...extras
    });
    return { result, usages, out: JSON.parse(readFileSync(fixture.outFile, 'utf8')) };
  };
  const oneShot = await run({ oneShot: true, startFingerprint: { cacheTtl: 'native-1h' } });
  assert.equal(oneShot.result.status, 'completed');
  assert.equal(oneShot.out.ttl, '5m');
  assert.equal(oneShot.usages.at(-1).usageSource, 'reported');
  assert.equal(oneShot.usages.at(-1).cacheTtl, '5m');

  assert.equal((await run({ ephemeral: true, startFingerprint: { cacheTtl: 'native-1h' } })).out.ttl, '5m');
  assert.equal((await run({ oneShot: true, startFingerprint: { cacheTtl: 'native-1h', explicitCacheTtl: true } })).out.ttl, null);
  assert.equal((await run({ oneShot: false, ephemeral: false, startFingerprint: { cacheTtl: 'native-1h' } })).out.ttl, null);
  assert.equal((await run({ startFingerprint: { cacheTtl: '5m' } })).out.ttl, '5m', 'explicit 5m multi-turn still honoured');
});

test('J1-3c Claude usage reports usageSource=estimated while output is char-estimated, reported once exact', () => {
  let now = 1_000;
  const usages = [];
  const parser = createClaudeStreamParser({
    now: () => now, runStartedAt: now, initialModel: 'claude-sonnet-5-5',
    onUsage: u => usages.push(u), setTimer: () => 1, clearTimer: () => {}, estimateThrottleMs: 0
  });
  const se = event => ({ type: 'stream_event', parent_tool_use_id: null, event });
  parser.processMessage(se({ type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } }));
  parser.processMessage(se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  now += 2000;
  parser.processMessage(se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(4000) } }));
  assert.ok(usages.some(u => u.usageSource === 'estimated'), JSON.stringify(usages.map(u => [u.outputTokens, u.usageSource])));
  parser.processMessage(se({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1000 } }));
  assert.equal(usages.at(-1).usageSource, 'reported');
  parser.processMessage({ type: 'result', subtype: 'success', result: 'x', usage: { input_tokens: 10, output_tokens: 1000 } });
  assert.equal(usages.at(-1).usageSource, 'reported');
  assert.ok(usages.every(u => u.usageSource === 'estimated' || u.usageSource === 'reported'));
});

// ------------------------------------------------------------------ 4/5. Codex fingerprint freeze + images

function writeCodexFixture(dir) {
  const bin = join(dir, 'codex-fixture');
  const argvFile = join(dir, 'argv.json');
  writeFileSync(bin, `#!${NODE24_BIN}
const { writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stdin.resume();
process.stdin.on('end', () => {
  const lines = [
    { type: 'thread.started', thread_id: 'th_1' },
    { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'done' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }
  ];
  process.stdout.write(lines.map(l => JSON.stringify(l)).join('\\n') + '\\n', () => process.exit(0));
});
`, { mode: 0o700 });
  return { bin, argvFile };
}

function codexFixture(t) {
  const dir = tempDir(t, 'agy-batch-j-codex-');
  const codexHome = join(dir, 'codex-home');
  mkdirSync(codexHome);
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome; });
  const workspace = join(dir, 'ws');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  const writeConfig = servers => writeFileSync(join(codexHome, 'config.toml'),
    servers.map(name => `[mcp_servers.${name}]\ncommand = "node"\nargs = ["${name}.js"]\n`).join('\n'));
  const fixture = writeCodexFixture(dir);
  const codex = createCodexBackend({ codexBin: fixture.bin });
  const run = async extras => {
    const result = await codex.execute({
      runId: 'bj_codex', sessionId: 'session', cwd: workspace, effectiveCwd: workspace,
      prompt: 'fixture', permission: 'read-only', allowWebSearch: false, model: '',
      registerAbortHandler() {}, async onProcessLaunched() {}, async onBackendSessionId() {},
      onStatusLine() {}, onEvent() {}, async onUsage() {}, modelWindows: { resolve: () => ({}) },
      ...extras
    });
    return { result, argv: JSON.parse(readFileSync(fixture.argvFile, 'utf8')) };
  };
  return { dir, workspace, codex, run, writeConfig, argvFile: fixture.argvFile };
}

const disabledMcpsOf = argv => argv.filter((a, i) => argv[i - 1] === '-c' && /^mcp_servers\..*\.enabled=false$/.test(a))
  .map(a => a.slice('mcp_servers.'.length, -'.enabled=false'.length));
const enabledMcps = (argv, declared) => declared.filter(n => !disabledMcpsOf(argv).includes(n));

test('J1-4a Codex buildFingerprintExtras freezes plugin/tier/MCP settings and resume is immune to mid-session changes', async t => {
  const { workspace, codex, run, writeConfig } = codexFixture(t);
  writeConfig(['alpha', 'beta', 'agy-subagents']);
  const settings1 = { platforms: { codex: { serviceTier: 'flex', disablePlugins: false, allowedMcpServers: ['alpha', 'agy-subagents'] } } };
  const extras = codex.buildFingerprintExtras({ settings: settings1, effectiveCwd: workspace });
  assert.deepEqual(extras, {
    disablePlugins: false,
    disableMultiAgentV2: true,
    serviceTier: 'flex',
    allowedMcpServers: ['alpha', 'agy-subagents'],
    disabledMcps: ['beta', 'agy-subagents'],
    enabledMcps: ['alpha']
  });
  assert.deepEqual(buildCodexFingerprintExtras({ settings: settings1, effectiveCwd: workspace }), extras);
  const startFingerprint = { backend: 'codex', cacheTtl: 'native-1h', ...extras };

  const turn1 = await run({ settings: settings1, startFingerprint });
  assert.equal(turn1.result.status, 'completed');
  assert.equal(turn1.argv.includes('plugins'), false);
  assert.ok(turn1.argv.includes('multi_agent_v2'));
  assert.ok(turn1.argv.includes('service_tier="flex"'));
  assert.deepEqual(enabledMcps(turn1.argv, ['alpha', 'beta', 'agy-subagents']), ['alpha']);

  // Mid-session drift: settings flip every knob, config.toml gains a new server, allow-list widens.
  writeConfig(['alpha', 'beta', 'gamma', 'agy-subagents']);
  const settings2 = { platforms: { codex: { serviceTier: 'priority', disablePlugins: true, disableMultiAgentV2: false, allowedMcpServers: ['alpha', 'beta', 'gamma'] } } };
  const turn2 = await run({ settings: settings2, startFingerprint, isResume: true, backendSessionId: 'th_1' });
  assert.equal(turn2.argv.includes('plugins'), false, 'frozen disablePlugins=false');
  assert.ok(turn2.argv.includes('multi_agent_v2'), 'frozen disableMultiAgentV2=true');
  assert.ok(turn2.argv.includes('service_tier="flex"'), 'frozen serviceTier');
  assert.deepEqual(enabledMcps(turn2.argv, ['alpha', 'beta', 'gamma', 'agy-subagents']), ['alpha'], 'tool surface unchanged');
  // Apart from switching off the newly declared server, every flag is byte-identical to turn 1.
  const flags = argv => {
    const head = argv.slice(0, argv.includes('resume') ? argv.indexOf('resume') : argv.length - 1);
    const out = [];
    for (let i = 0; i < head.length; i++) {
      if (head[i] === '-c' && /^mcp_servers\.gamma\./.test(head[i + 1])) { i++; continue; }
      out.push(head[i]);
    }
    return out;
  };
  assert.deepEqual(flags(turn2.argv), flags(turn1.argv));

  // A server removed from config.toml is never synthesized as an invalid stub.
  writeConfig(['alpha']);
  const turn3 = await run({ settings: settings2, startFingerprint, isResume: true, backendSessionId: 'th_1' });
  assert.deepEqual(disabledMcpsOf(turn3.argv), []);
});

test('J1-4b Codex legacy sessions without frozen fields fall back to live settings + config discovery', async t => {
  const { run, writeConfig } = codexFixture(t);
  writeConfig(['alpha', 'beta']);
  const legacyFp = { backend: 'codex', cacheTtl: 'native-1h' };
  const a = await run({ settings: { platforms: { codex: { allowedMcpServers: ['alpha'] } } }, startFingerprint: legacyFp });
  assert.ok(a.argv.includes('plugins'));
  assert.deepEqual(disabledMcpsOf(a.argv), ['beta']);
  const b = await run({ settings: { platforms: { codex: { disablePlugins: false, serviceTier: 'flex', allowedMcpServers: ['alpha', 'beta'] } } }, startFingerprint: legacyFp, isResume: true, backendSessionId: 'th_1' });
  assert.equal(b.argv.includes('plugins'), false);
  assert.ok(b.argv.includes('service_tier="flex"'));
  assert.deepEqual(disabledMcpsOf(b.argv), []);
  const cfg = resolveCodexRunConfig({ startFingerprint: undefined, settings: {} });
  assert.equal(cfg.frozen, false);
  assert.equal(cfg.disablePlugins, true);
  assert.equal(cfg.disabledMcps, null);
});

test('J1-5a Codex image attachments fail fast with invalid-images; valid images become --image', async t => {
  const { dir, workspace, run, argvFile } = codexFixture(t);
  mkdirSync(join(workspace, 'shots'));
  writeFileSync(join(workspace, 'shots', 'ok.png'), 'png');
  writeFileSync(join(workspace, 'b.JPG'), 'jpg');
  writeFileSync(join(workspace, 'notes.txt'), 'txt');
  writeFileSync(join(dir, 'outside.png'), 'png');
  symlinkSync(join(workspace, 'shots', 'ok.png'), join(workspace, 'link.png'));

  const ok = await run({ settings: {}, images: ['shots/ok.png', 'b.JPG'] });
  const imgs = ok.argv.flatMap((a, i) => (ok.argv[i - 1] === '--image' ? [a] : []));
  assert.equal(imgs.length, 2);
  assert.ok(imgs[0].endsWith('/shots/ok.png') && imgs[1].endsWith('/b.JPG'));

  const cases = [
    [['missing.png'], 'not-found'],
    [['../outside.png'], 'outside-working-directory'],
    [[join(dir, 'outside.png')], 'outside-working-directory'],
    [['link.png'], 'symlink-not-allowed'],
    [['notes.txt'], 'unsupported-extension'],
    [['shots/'], 'unsupported-extension'],
    [[''], 'empty-path'],
    [Array.from({ length: 9 }, () => 'shots/ok.png'), 'too-many-images']
  ];
  for (const [images, reason] of cases) {
    writeFileSync(argvFile, 'null');
    await assert.rejects(run({ settings: {}, images }), err => {
      assert.equal(err.code, 'invalid-images', reason);
      assert.ok(err.message.includes(reason), err.message);
      assert.ok(!err.message.includes(dir), `no host absolute path leaked: ${err.message}`);
      assert.ok(Array.isArray(err.details) && err.details.some(d => d.reason.startsWith(reason)));
      return true;
    });
    assert.equal(readFileSync(argvFile, 'utf8'), 'null', `codex never spawned for ${reason}`);
  }

  // One bad entry among good ones still fails the whole dispatch and names the ordinal.
  assert.throws(() => validateCodexImages(['shots/ok.png', 'missing.png'], workspace), err => {
    assert.equal(err.code, 'invalid-images');
    assert.match(err.message, /#2 missing\.png: not-found/);
    assert.deepEqual(err.details, [{ index: 1, name: '#2 missing.png', reason: 'not-found' }]);
    return true;
  });
  assert.deepEqual(validateCodexImages([], workspace), []);
  assert.deepEqual(validateCodexImages(undefined, workspace), []);
  // Windows-style backslash path must never leak directory segments in error text
  assert.throws(() => validateCodexImages(['C:\\Users\\alice\\secret\\missing.png'], workspace), err => {
    assert.equal(err.code, 'invalid-images');
    assert.equal(err.message.includes('alice'), false);
    assert.equal(err.message.includes('Users'), false);
    assert.match(err.message, /#1 missing\.png: not-found/);
    return true;
  });
});

test('J1-P0 regression: PEM private key end-marker splits and 600-space secrets never leak plaintext', () => {
  const bus = new EventBus(null);
  const pem = `prefix ${'x '.repeat(600)}\n-----BEGIN RSA PRIVATE KEY-----\n${'MIIB'.repeat(260)}\n-----END RSA PRIVATE KEY-----\n`;
  let acc = '';
  for (let i = 0; i < pem.length; i += 7) {
    acc = pem.slice(0, i + 7);
    const rec = bus.emit('r_pem', { itemId: 'm1', type: 'text_delta', status: 'running', payload: { text: acc } });
    if (acc.includes('-----END RSA PRIVATE KEY-----')) {
      assert.equal(rec.payload.text.includes('MIIB'), false, `PEM leaked at len ${acc.length}`);
    }
  }
  const donePem = bus.emit('r_pem', { itemId: 'm1', type: 'text_delta', status: 'done', payload: { text: pem } });
  assert.equal(donePem.payload.text.includes('MIIB'), false);

  const wsSecret = `${'a '.repeat(600)}password:${' '.repeat(600)}hunter2hunter2 `;
  bus.emit('r_ws', { itemId: 'm2', type: 'text_delta', status: 'running', payload: { text: wsSecret } });
  const r2 = bus.emit('r_ws', { itemId: 'm2', type: 'text_delta', status: 'running', payload: { text: wsSecret + 'z' } });
  assert.equal(r2.payload.text.includes('hunter2hunter2'), false, '600-space password must stay redacted');

  const bearerSecret = `${'b '.repeat(600)}Bearer${' '.repeat(600)}secretToken1234567890 `;
  bus.emit('r_b', { itemId: 'm3', type: 'text_delta', status: 'running', payload: { text: bearerSecret } });
  const r3 = bus.emit('r_b', { itemId: 'm3', type: 'text_delta', status: 'running', payload: { text: bearerSecret + 'z' } });
  assert.equal(r3.payload.text.includes('secretToken1234567890'), false, '600-space Bearer must stay redacted');
});

test('J1-5b Codex rejects allowWebSearch in writable modes and forwards web_search="live" only in read-only', async t => {
  const { run } = codexFixture(t);
  await assert.rejects(
    run({ settings: {}, permission: 'workspace-exec', allowWebSearch: true }),
    { code: 'web-search-requires-read-only' }
  );
  const execOff = await run({ settings: {}, permission: 'workspace-exec', allowWebSearch: false });
  assert.ok(execOff.argv.includes('workspace-write'));
  assert.ok(execOff.argv.includes('web_search="disabled"'));
  const ro = await run({ settings: {}, permission: 'read-only', allowWebSearch: false });
  assert.ok(ro.argv.includes('web_search="disabled"'));
  const roOn = await run({ settings: {}, permission: 'read-only', allowWebSearch: true });
  assert.ok(roOn.argv.includes('web_search="live"'));
});
