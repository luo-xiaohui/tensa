import assert from 'node:assert/strict';
import test from 'node:test';
import { createRpcStore, RUN_EVENTS_CACHE_MAX } from '../src/ui/native/rpc-store.mjs';
import { getCachedRunSegments, splitStreamingMarkdown } from '../src/ui/native/components/workspace-helpers.mjs';
import { describeLiveStatus, useStreamTracking } from '../src/ui/native/components/workspace-stream.mjs';
import { resolveStepDisplay } from '../src/ui/shared/status-meta.mjs';

test('rpc-store getRunEventsGeneration is globally monotonic across merge, replace, and LRU eviction/drop', () => {
  const store = createRpcStore({ actionNonce: 'gen-test' });
  try {
    assert.equal(store.getRunEventsGeneration('run-a'), 0);

    // 1. Live push (bumpRun)
    store.handlePush({
      kind: 'event',
      runId: 'run-a',
      sessionId: 'sess-a',
      event: { seq: 1, updatedSeq: 1, itemId: 'msg-1', type: 'text_delta', payload: { text: 'hello' } }
    });
    const g1 = store.getRunEventsGeneration('run-a');
    assert.ok(g1 > 0);
    assert.equal(store.getRunVersion('run-a'), 1);

    // 2. Second live push
    store.handlePush({
      kind: 'event',
      runId: 'run-a',
      sessionId: 'sess-a',
      event: { seq: 1, updatedSeq: 2, itemId: 'msg-1', type: 'text_delta', payload: { text: 'hello world' } }
    });
    const g2 = store.getRunEventsGeneration('run-a');
    assert.ok(g2 > g1);
    assert.equal(store.getRunVersion('run-a'), 2);

    // 3. Evict run-a via LRU cap (RUN_EVENTS_CACHE_MAX + 2 other runs) -> dropRunEvents
    for (let i = 0; i < RUN_EVENTS_CACHE_MAX + 2; i++) {
      store.handlePush({
        kind: 'event',
        runId: `run-evict-${i}`,
        sessionId: `sess-evict-${i}`,
        event: { seq: 1, updatedSeq: 1, itemId: 'm1', type: 'text_delta', payload: { text: 'x' } }
      });
    }
    // getRunVersion resets to 0 after drop, but getRunEventsGeneration must strictly increase!
    assert.equal(store.getRunVersion('run-a'), 0);
    const gAfterDrop = store.getRunEventsGeneration('run-a');
    assert.ok(gAfterDrop > g2, `generation after drop (${gAfterDrop}) must exceed pre-drop (${g2})`);

    // 4. Reloading run-a advances generation further (never collides with g1 or g2)
    store.handlePush({
      kind: 'event',
      runId: 'run-a',
      sessionId: 'sess-a',
      event: { seq: 1, updatedSeq: 1, itemId: 'msg-1', type: 'text_delta', payload: { text: 'reloaded' } }
    });
    const gReload = store.getRunEventsGeneration('run-a');
    assert.equal(store.getRunVersion('run-a'), 1);
    assert.ok(gReload > gAfterDrop, `reloaded generation (${gReload}) must exceed post-drop (${gAfterDrop})`);
  } finally {
    store.dispose();
  }
});

test('getCachedRunSegments reuses segments within a frame, bypasses on null generation, and enforces 32-entry LRU', () => {
  const events = [
    { seq: 1, itemId: 't1', type: 'tool_call_start', status: 'running', payload: { name: 'fs_read', target: 'a.mjs' } },
    { seq: 2, itemId: 'm1', type: 'text_delta', payload: { text: 'working...' } }
  ];

  // Same key -> exact same array reference
  const s1 = getCachedRunSegments('run-cache-1', events, { backend: 'codex', isRunning: true, eventsGeneration: 10 });
  const s2 = getCachedRunSegments('run-cache-1', events, { backend: 'codex', isRunning: true, eventsGeneration: 10 });
  assert.strictEqual(s1, s2);

  // Different generation -> recomputed
  const s3 = getCachedRunSegments('run-cache-1', events, { backend: 'codex', isRunning: true, eventsGeneration: 11 });
  assert.notStrictEqual(s1, s3);

  // Same (runId, generation) with a different array instance -> recomputed safely
  const s3OtherRef = getCachedRunSegments('run-cache-1', [...events], { backend: 'codex', isRunning: true, eventsGeneration: 11 });
  assert.notStrictEqual(s3, s3OtherRef);

  // Different isRunning -> recomputed
  const s4 = getCachedRunSegments('run-cache-1', events, { backend: 'codex', isRunning: false, eventsGeneration: 10 });
  assert.notStrictEqual(s1, s4);

  // Null generation -> bypasses cache safely
  const n1 = getCachedRunSegments('run-cache-1', events, { backend: 'codex', isRunning: true, eventsGeneration: null });
  const n2 = getCachedRunSegments('run-cache-1', events, { backend: 'codex', isRunning: true, eventsGeneration: null });
  assert.notStrictEqual(n1, n2);

  // Empty runId -> bypasses cache safely
  const e1 = getCachedRunSegments('', events, { backend: 'codex', isRunning: true, eventsGeneration: 10 });
  const e2 = getCachedRunSegments('', events, { backend: 'codex', isRunning: true, eventsGeneration: 10 });
  assert.notStrictEqual(e1, e2);

  // LRU eviction at 32 entries: insert 32 distinct keys, touch key 0, insert key 32 -> key 0 survives, key 1 evicted
  const refs = [];
  for (let i = 0; i < 32; i++) {
    refs.push(getCachedRunSegments(`lru-run-${i}`, events, { backend: 'codex', isRunning: false, eventsGeneration: 1 }));
  }
  // Touch key 0 so it becomes MRU
  const touched0 = getCachedRunSegments('lru-run-0', events, { backend: 'codex', isRunning: false, eventsGeneration: 1 });
  assert.strictEqual(touched0, refs[0]);
  // Insert 33rd entry -> evicts lru-run-1 (oldest untouched)
  getCachedRunSegments('lru-run-32', events, { backend: 'codex', isRunning: false, eventsGeneration: 1 });
  assert.strictEqual(
    getCachedRunSegments('lru-run-0', events, { backend: 'codex', isRunning: false, eventsGeneration: 1 }),
    refs[0],
    'touched MRU entry must survive'
  );
  assert.notStrictEqual(
    getCachedRunSegments('lru-run-1', events, { backend: 'codex', isRunning: false, eventsGeneration: 1 }),
    refs[1],
    'oldest untouched entry must be evicted beyond 32 cap'
  );
});

test('describeLiveStatus forwards eventsGeneration to getCachedRunSegments in both object and positional forms', () => {
  const latestRun = { runId: 'run-live-share', status: 'running', backend: 'codex' };
  const latestEvents = [
    { seq: 1, itemId: 'tool-1', type: 'tool_call_start', status: 'running', payload: { name: 'fs_read', target: 'foo.mjs' } }
  ];

  // Positional 4-arg form warms cache for (run-live-share, gen=77, codex, running=true)
  const resPos = describeLiveStatus(latestRun, latestEvents, 'codex', 77);
  assert.equal(resPos.showLiveBanner, false, 'active trace suppresses generic live banner');
  const cached = getCachedRunSegments('run-live-share', latestEvents, { backend: 'codex', isRunning: true, eventsGeneration: 77 });
  const cached2 = getCachedRunSegments('run-live-share', latestEvents, { backend: 'codex', isRunning: true, eventsGeneration: 77 });
  assert.strictEqual(cached, cached2);

  // Object form with eventsGeneration
  const resObj = describeLiveStatus({
    currentEvents: latestEvents,
    latestEvents,
    summaryRow: null,
    session: { backend: 'codex' },
    latestRun,
    isRunning: true,
    eventsGeneration: 77
  });
  assert.equal(resObj.showLiveBanner, false);
});

test('splitStreamingMarkdown handles 20,000 consecutive blank lines in linear O(n) time and preserves semantics', () => {
  const prefix = 'Paragraph A '.repeat(200);
  const suffix = 'Paragraph B '.repeat(100);
  const blanks = '\n'.repeat(20_000);
  const text = `${prefix}${blanks}${suffix}`;

  const t0 = performance.now();
  const { finalized, tail } = splitStreamingMarkdown(text, 100);
  const elapsed = performance.now() - t0;

  assert.equal(finalized.length, 1);
  assert.equal(finalized[0], prefix);
  assert.equal(tail, suffix);
  assert.ok(elapsed < 200, `splitStreamingMarkdown must be O(n) (took ${elapsed.toFixed(1)}ms)`);

  // Indented continuation across multiple blank lines stays attached
  const indented = `${'Intro '.repeat(300)}\n\n\n    indented continuation\n\nFinal tail`;
  const resIndented = splitStreamingMarkdown(indented, 100);
  assert.equal(resIndented.finalized.length, 1);
  assert.ok(resIndented.finalized[0].includes('indented continuation'));
  assert.equal(resIndented.tail, 'Final tail');
});

test('resolveStepDisplay extracts first non-empty thinking line without full split on large text', () => {
  const bigThinking = '\n\n  \n**First Headline** with `code`\n' + 'extra line\n'.repeat(10_000);
  const t0 = performance.now();
  const disp = resolveStepDisplay({
    type: 'thinking_delta',
    status: 'running',
    payload: { text: bigThinking }
  });
  const elapsed = performance.now() - t0;
  assert.equal(disp.summaryText, 'First Headline with code');
  assert.ok(elapsed < 50, `resolveStepDisplay must stay fast on large thinking text (took ${elapsed.toFixed(1)}ms)`);

  const burst = resolveStepDisplay({
    type: 'thinking_delta',
    status: 'running',
    payload: {
      source: 'gemini-desktop-ax',
      stepCount: 3,
      latestStep: '**Step 3**\nignored second line',
      text: 'Step 1\nStep 2\nStep 3'
    }
  });
  assert.equal(burst.summaryText, 'Step 3 (3 步)');
});

test('useStreamTracking performs incremental scans and safely rescans on in-place array replacement', () => {
  let unseen = 0;
  let snapped = 0;
  const seenItemIdsRef = { current: { selectedId: '', ids: new Set() } };
  const stickRef = { current: false };
  const setUnseenCount = updater => {
    unseen = typeof updater === 'function' ? updater(unseen) : updater;
  };
  const snapToBottom = () => { snapped += 1; };

  // Minimal synchronous React mock for useLayoutEffect
  const mockR = {
    useLayoutEffect(fn) { fn(); }
  };
  const store = {
    version: 1,
    gen: 1,
    getRunVersion() { return this.version; },
    getRunEventsGeneration() { return this.gen; }
  };

  const events = [
    { seq: 1, itemId: 'a', type: 'text_delta', payload: { text: '1' } },
    { seq: 2, itemId: 'b', type: 'text_delta', payload: { text: '2' } }
  ];
  const latestRun = { runId: 'r1', status: 'running' };

  // Initial mount on s1 (records existing 2 items, unseen stays 0)
  useStreamTracking(mockR, {
    store,
    view: { selectedId: 's1', latestRun, isRunning: true },
    latestEvents: events,
    scroll: { stickRef, setUnseenCount },
    seenItemIdsRef,
    snapToBottom
  });
  assert.equal(unseen, 0);
  assert.equal(seenItemIdsRef.current.scannedLen, 2);

  // In-place delta on existing itemId 'b' (length unchanged -> 0 new unseen)
  events[1] = { seq: 2, updatedSeq: 3, itemId: 'b', type: 'text_delta', payload: { text: '22' } };
  store.version = 2;
  store.gen = 2;
  useStreamTracking(mockR, {
    store,
    view: { selectedId: 's1', latestRun, isRunning: true },
    latestEvents: events,
    scroll: { stickRef, setUnseenCount },
    seenItemIdsRef,
    snapToBottom
  });
  assert.equal(unseen, 0);

  // Tail append of 'c' (incremental scan -> +1 unseen)
  events.push({ seq: 3, itemId: 'c', type: 'text_delta', payload: { text: '3' } });
  store.version = 3;
  store.gen = 3;
  useStreamTracking(mockR, {
    store,
    view: { selectedId: 's1', latestRun, isRunning: true },
    latestEvents: events,
    scroll: { stickRef, setUnseenCount },
    seenItemIdsRef,
    snapToBottom
  });
  assert.equal(unseen, 1);

  // Full array replacement introducing out-of-order item 'b2' at index 1 -> safe full rescan catches 'b2'
  const replaced = [
    events[0],
    { seq: 1.5, itemId: 'b2', type: 'text_delta', payload: { text: 'mid' } },
    events[1],
    events[2]
  ];
  store.version = 4;
  store.gen = 4;
  useStreamTracking(mockR, {
    store,
    view: { selectedId: 's1', latestRun, isRunning: true },
    latestEvents: replaced,
    scroll: { stickRef, setUnseenCount },
    seenItemIdsRef,
    snapToBottom
  });
  assert.equal(unseen, 2);
  assert.equal(snapped, 0);
});
