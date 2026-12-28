import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { failureFields } from '../src/backends/gemini-desktop/failure-evidence.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { FAILURE_EVIDENCE, failureEvidence } from '../src/shared/failure-guide.mjs';

const PNG_BYTES = Buffer.from('89504e470d0a1a0a00000000', 'hex');

function createEventDb(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-2a-db-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'state.db'));
  db.exec(`CREATE TABLE events (
    run_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (run_id, item_id)
  )`);
  t.after(() => db.close());
  let seq = 0;
  const upsert = db.prepare(`INSERT INTO events (run_id, item_id, seq, type, status, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, item_id) DO UPDATE SET seq = excluded.seq, type = excluded.type, status = excluded.status, payload_json = excluded.payload_json`);
  return {
    record(runId, ev) {
      upsert.run(runId, ev.itemId, ++seq, ev.type, ev.status || '', JSON.stringify(ev.payload || {}));
    },
    readAll(runId) {
      return db.prepare('SELECT item_id, type, status, payload_json FROM events WHERE run_id = ? ORDER BY seq ASC')
        .all(runId)
        .map(row => ({ itemId: row.item_id, type: row.type, status: row.status, payload: JSON.parse(row.payload_json) }));
    }
  };
}

async function runWithNativeDriver(t, { runHelper, images = [], permission = 'read-only', onOutbox = null }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-2a-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of images) writeFileSync(join(root, name), PNG_BYTES);
  const store = createEventDb(t);
  const runtime = {
    autoLaunch: true,
    cachedWindow: { pid: 42, windowId: 7 },
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true }),
    pasteboard: { withImageOnPasteboard: async (_, fn) => fn({ sha256: 'x', changeCount: 1 }) }
  };
  const driver = createNativeDriver(runtime, { sleep: async () => {}, runHelper });
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    driver,
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec' }),
      renewRun: async () => {},
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox(dir) {
      const watcher = Object.assign(new EventEmitter(), { close() {} });
      onOutbox?.({ dir, root });
      return watcher;
    }
  });

  const runId = 'run_2a_test';
  let result, error;
  try {
    result = await backend.execute({
      sessionId: 'gd_2a',
      runId,
      turn: 1,
      prompt: 'secret-prompt-body-never-persist',
      permission,
      settings: { platforms: { 'gemini-desktop': { folderAccess: 'workspace', tempImageView: false } } },
      model: 'neon',
      effectiveCwd: root,
      images,
      registerAbortHandler() {},
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent: ev => store.record(runId, ev),
      onStatusLine() {}
    });
  } catch (err) {
    error = err;
  }
  const events = store.readAll(runId);
  return {
    root,
    result,
    error,
    events,
    dispatchEvent: events.find(e => e.itemId === 'dispatch:1'),
    evidenceEvent: events.find(e => e.itemId === FAILURE_EVIDENCE),
    parsedEvidence: failureEvidence(events)
  };
}

test('2A: paste failures distinguish never-appeared, incomplete-read, and still-uploading end-to-end into SQLite without leaking filenames or text', async t => {
  const cases = [
    {
      name: 'never appeared',
      pasteReceipt: {
        ok: false, code: 'paste-unconfirmed', phase: 'after-paste', pasteState: 'unknown',
        pasteAttempted: true, uiMutated: true, baselineAttachments: 0, attachmentCount: 0,
        readComplete: true, stillUploading: false, attachmentKeys: ['secret-photo.png']
      },
      expected: { baselineAttachments: 0, attachmentCount: 0, readComplete: true, stillUploading: false }
    },
    {
      name: 'incomplete read',
      pasteReceipt: {
        ok: false, code: 'paste-unconfirmed', phase: 'after-paste', pasteState: 'unknown',
        pasteAttempted: true, uiMutated: true, baselineAttachments: 1,
        readComplete: false
      },
      expected: { baselineAttachments: 1, attachmentCount: undefined, readComplete: false, stillUploading: undefined }
    },
    {
      name: 'still uploading',
      pasteReceipt: {
        ok: false, code: 'paste-unconfirmed', phase: 'after-paste', pasteState: 'unknown',
        pasteAttempted: true, uiMutated: true, baselineAttachments: 0, attachmentCount: 1,
        readComplete: true, stillUploading: true, attachmentKeys: ['secret-photo.png']
      },
      expected: { baselineAttachments: 0, attachmentCount: 1, readComplete: true, stillUploading: true }
    }
  ];

  for (const c of cases) {
    await t.test(c.name, async sub => {
      const out = await runWithNativeDriver(sub, {
        images: ['secret-photo.png'],
        runHelper: async cmd => (cmd === 'prepare'
          ? { ok: true, phase: 'prepared', folderConnected: false, folderState: 'absent', baselineAttachments: c.pasteReceipt.baselineAttachments, baselineAttachmentKeys: [], folderForegroundMs: 410 }
          : c.pasteReceipt)
      });
      assert.equal(out.error?.code, 'composer-cleanup-required');
      assert.ok(out.evidenceEvent, 'failure-evidence row stored in SQLite');
      assert.equal(out.evidenceEvent.payload.causeCode, 'paste-unconfirmed');
      assert.equal(out.evidenceEvent.payload.baselineAttachments, c.expected.baselineAttachments);
      assert.equal(out.evidenceEvent.payload.attachmentCount, c.expected.attachmentCount);
      assert.equal(out.evidenceEvent.payload.readComplete, c.expected.readComplete);
      assert.equal(out.evidenceEvent.payload.stillUploading, c.expected.stillUploading);
      assert.equal(out.evidenceEvent.payload.folderForegroundMs, 410);
      assert.equal(out.parsedEvidence?.baselineAttachments, c.expected.baselineAttachments);
      assert.equal(out.parsedEvidence?.attachmentCount, c.expected.attachmentCount);
      assert.equal(out.parsedEvidence?.readComplete, c.expected.readComplete);
      assert.equal(out.parsedEvidence?.stillUploading, c.expected.stillUploading);
      assert.equal(out.parsedEvidence?.folderForegroundMs, 410);
      assert.equal(out.dispatchEvent?.payload?.failure?.readComplete, c.expected.readComplete);
      assert.equal(out.dispatchEvent?.payload?.failure?.stillUploading, c.expected.stillUploading);
      assert.equal(out.dispatchEvent?.payload?.folderAccess?.foregroundMs, 410);
      // Privacy: zero filenames or prompt text persisted in failure-evidence
      const serialized = JSON.stringify(out.evidenceEvent.payload);
      assert.doesNotMatch(serialized, /secret-photo|secret-prompt-body/);
    });
  }
});

test('2A: folderForegroundMs is persisted to SQLite on both completed and failed folder-connected tasks (including 0ms)', async t => {
  for (const fgMs of [0, 385]) {
    await t.test(`completed task foregroundMs=${fgMs}`, async sub => {
      let snapCalls = 0;
      const out = await runWithNativeDriver(sub, {
        permission: 'workspace-write',
        runHelper: async (cmd, payload) => {
          if (cmd === 'prepare') {
            return {
              ok: true, phase: 'prepared', folderConnected: true, connectedFolder: payload.connectFolders[0],
              folderState: 'connected', folderSelectionAttempted: true, folderMenuRows: 3,
              folderForegroundMs: fgMs, baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: []
            };
          }
          if (cmd === 'send') {
            return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: [] };
          }
          if (cmd === 'snapshot') {
            snapCalls++;
            return { ok: true, complete: true, md: '- [1] AXButton (Tensa test) [id=sidebar.conversation.conv2a]\n' };
          }
          return { ok: true };
        },
        onOutbox: ({ dir }) => {
          const nonce = readFileSync(join(dir, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
          writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ task_id: 'gd_2a', turn: 1, handoff_nonce: nonce, status: 'completed' }));
          writeFileSync(join(dir, 'RESULT.md'), 'done');
        }
      });
      assert.equal(out.error, undefined);
      assert.equal(out.result?.status, 'completed');
      assert.equal(snapCalls, 1, 'sidebar identity resolves on first snapshot');
      assert.equal(out.dispatchEvent?.payload?.target, 'conv2a');
      assert.equal(out.dispatchEvent?.payload?.folderAccess?.mode, 'connected');
      assert.equal(out.dispatchEvent?.payload?.folderAccess?.foregroundMs, fgMs);
    });
  }

  await t.test('failed folder-mismatch before onFolder still preserves folderForegroundMs', async sub => {
    const out = await runWithNativeDriver(sub, {
      permission: 'workspace-write',
      runHelper: async cmd => {
        if (cmd === 'prepare') {
          return {
            ok: true, phase: 'prepared', folderConnected: true, connectedFolder: '/other/unmatched/folder',
            folderState: 'connected', folderSelectionAttempted: true, folderMenuRows: 2,
            folderForegroundMs: 320, baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: []
          };
        }
        return { ok: true };
      }
    });
    assert.equal(out.error?.code, 'folder-mismatch');
    assert.equal(out.evidenceEvent?.payload?.folderForegroundMs, 320);
    assert.equal(out.dispatchEvent?.payload?.folderAccess?.foregroundMs, 320);
  });
});

test('2A: busy wait sidebarBefore union prevents binding to a preceding conversation', async t => {
  const runtime = {
    autoLaunch: true,
    cachedWindow: { pid: 42, windowId: 7 },
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true }),
    pasteboard: { withImageOnPasteboard: async (_, fn) => fn({ sha256: 'x', changeCount: 1 }) }
  };
  let snaps = 0;
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    identityTimeoutMs: 25,
    identityIntervalMs: 5,
    runHelper: async cmd => {
      if (cmd === 'snapshot') {
        snaps++;
        if (snaps === 1) return { ok: true, complete: true, draftLength: 0, md: '- [1] AXTextArea (Ask Gemini)\n' };
        return { ok: true, complete: true, md: '- [1] AXButton (Prev task) [id=sidebar.conversation.prev_conv]\n' };
      }
      if (cmd === 'send') {
        return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: ['prev_conv'] };
      }
      return { ok: true };
    }
  });
  const res = await driver.dispatchNewTask({ text: '[GD:ab-cd] test', modelLabel: 'Neon', shortTag: 'ab-cd' });
  assert.equal(res.convId, '', 'must not bind to preceding conversation');
  assert.equal(res.identityPending, true);
  assert.ok(res.beforeIds.includes('prev_conv'));

  // Media / connectFolders path: send's sidebarBefore must also exclude preceding conversation
  const mediaDriver = createNativeDriver(runtime, {
    sleep: async () => {},
    identityTimeoutMs: 25,
    identityIntervalMs: 5,
    runHelper: async (cmd, payload) => {
      if (cmd === 'prepare') {
        return { ok: true, phase: 'prepared', folderConnected: true, connectedFolder: payload.connectFolders[0], folderState: 'connected', folderSelectionAttempted: true, folderForegroundMs: 120, baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: [] };
      }
      if (cmd === 'send') {
        return { ok: true, submitted: true, started: true, actualModelLabel: 'Neon', sidebarBefore: ['prev_conv'] };
      }
      if (cmd === 'snapshot') {
        return { ok: true, complete: true, md: '- [1] AXButton (Prev task) [id=sidebar.conversation.prev_conv]\n' };
      }
      return { ok: true };
    }
  });
  const mediaRes = await mediaDriver.dispatchNewTask({
    text: '[GD:ef-gh] test', modelLabel: 'Neon', shortTag: 'ef-gh', connectFolders: ['/tmp']
  });
  assert.equal(mediaRes.convId, '', 'media dispatch must not bind to preceding conversation');
  assert.equal(mediaRes.identityPending, true);
  assert.ok(mediaRes.beforeIds.includes('prev_conv'));
  assert.equal(mediaRes.folderForegroundMs, 120);
});

test('2A: clipboard restore failure preserves pre-paste baseline, observed count, upload flag, and confirmed pasteState', async t => {
  const runtime = {
    autoLaunch: true,
    cachedWindow: { pid: 42, windowId: 7 },
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true }),
    pasteboard: {
      withImageOnPasteboard: async (_, fn) => {
        await fn({ sha256: 'x', changeCount: 1 });
        throw Object.assign(new Error('restore failed'), { code: 'clipboard-restore-failed', clipboardRestoreStatus: 'failed' });
      }
    }
  };
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    runHelper: async cmd => (cmd === 'prepare'
      ? { ok: true, phase: 'prepared', folderConnected: false, folderState: 'absent', baselineAttachments: 0, baselineAttachmentKeys: [], folderForegroundMs: 215 }
      : { ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true, uiMutated: true, baselineAttachments: 0, attachmentCount: 1, readComplete: true, stillUploading: false, attachmentKeys: ['k1'] })
  });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'clip-2a-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.png'), PNG_BYTES);
  await assert.rejects(
    () => driver.dispatchNewTask({ text: '[GD:ab-cd] test', images: [join(root, 'a.png')], modelLabel: 'Neon' }),
    err => {
      assert.equal(err.code, 'composer-cleanup-required');
      assert.equal(err.baselineAttachments, 0);
      assert.equal(err.attachmentCount, 1);
      assert.equal(err.readComplete, true);
      assert.equal(err.stillUploading, false);
      assert.equal(err.pasteState, 'confirmed');
      assert.equal(err.folderForegroundMs, 215);
      assert.equal(failureFields(err).pasteState, 'confirmed');
      return true;
    }
  );
});

test('2A: unknown Send and failed image verification preserve evidence without leaking filenames', async t => {
  const { readStagedImage } = await import('../src/backends/gemini-desktop/native-attach.mjs');
  assert.throws(
    () => readStagedImage({ stagedPath: '/no/such/file.png', relPath: 'secret-photo.png', bytes: 10, sha256: 'abc' }),
    err => {
      assert.equal(err.code, 'image-snapshot-tampered');
      assert.doesNotMatch(err.message, /secret-photo/);
      return true;
    }
  );

  const out = await runWithNativeDriver(t, {
    images: ['secret-photo.png'],
    runHelper: async cmd => {
      if (cmd === 'prepare') return { ok: true, phase: 'prepared', folderConnected: false, folderState: 'absent', baselineAttachments: 0, baselineAttachmentKeys: [], folderForegroundMs: 180 };
      if (cmd === 'paste-image') return { ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true, uiMutated: true, baselineAttachments: 0, attachmentCount: 1, readComplete: true, stillUploading: false, attachmentKeys: ['k1'] };
      if (cmd === 'send') return { ok: false, code: 'send-unknown', phase: 'after-send', sendState: 'unknown', submissionUnconfirmed: true, baselineAttachments: 1, attachmentCount: 1, readComplete: true, stillUploading: false };
      if (cmd === 'snapshot') return { ok: true, complete: true, md: '' };
      return { ok: true };
    }
  });
  assert.equal(out.evidenceEvent?.payload?.sent, 'unknown');
  assert.equal(out.evidenceEvent?.payload?.baselineAttachments, 1);
  assert.equal(out.evidenceEvent?.payload?.attachmentCount, 1);
  assert.equal(out.evidenceEvent?.payload?.readComplete, true);
  assert.equal(out.evidenceEvent?.payload?.stillUploading, false);
  assert.equal(out.evidenceEvent?.payload?.folderForegroundMs, 180);
  assert.doesNotMatch(JSON.stringify(out.events), /secret-photo|secret-prompt-body/);
});

test('2A: locked().catch after pasteAttempted recovers cached paste evidence even on plain Error', async t => {
  const runtime = {
    autoLaunch: true,
    cachedWindow: { pid: 42, windowId: 7 },
    withGuiLock: fn => fn(),
    ensureIpPreflight: async () => ({ ok: true }),
    pasteboard: { withImageOnPasteboard: async (_, fn) => fn({ sha256: 'x', changeCount: 1 }) }
  };
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    runHelper: async cmd => {
      if (cmd === 'prepare') return { ok: true, phase: 'prepared', folderConnected: false, folderState: 'absent', baselineAttachments: 0, baselineAttachmentKeys: [], folderForegroundMs: 275 };
      if (cmd === 'paste-image') return { ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true, uiMutated: true, baselineAttachments: 0, attachmentCount: 1, readComplete: true, stillUploading: false, attachmentKeys: ['k1'] };
      return { ok: true };
    }
  });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'catch-2a-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.png'), PNG_BYTES);
  const res = await driver.replyToConversation({
    convId: 'conv_2a',
    text: '[GD:ab-cd] test',
    images: [join(root, 'a.png')],
    checkBeforeFollowup: (() => {
      let calls = 0;
      return () => {
        if (++calls === 2) throw new Error('Delivery already received');
      };
    })()
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'composer-cleanup-required');
  assert.equal(res.folderForegroundMs, 275);
  assert.equal(res.baselineAttachments, 0);
  assert.equal(res.attachmentCount, 1);
  assert.equal(res.readComplete, true);
  assert.equal(res.stillUploading, false);
  assert.equal(res.pasteState, 'confirmed');
});

test('2A: verified recovery clears stale prior failure evidence before followup, and relay rewrite throw keeps foregroundMs', async t => {
  const { relaySession } = await import('../src/backends/gemini-desktop/relay-session.mjs');
  const slotDir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-2a-')));
  t.after(() => rmSync(slotDir, { recursive: true, force: true }));
  const relay = relaySession({
    permission: 'workspace-exec',
    settings: { relayFolders: [] },
    cwd: slotDir,
    stateDir: slotDir,
    runId: 'r1',
    driver: { detachVisionFolder: async () => ({ ok: true }) },
    shortTag: 'ab',
    taskRoot: slotDir,
    notify() {}
  });
  await assert.rejects(
    () => relay.send(
      async () => ({ ok: false, code: 'relay-not-connected', folderState: 'absent', menuClosed: true, contextStable: true, folderSelectionAttempted: false, pasteAttempted: false, submitted: false, submissionUnconfirmed: false, attachedInUi: false, visionConnected: false, folderForegroundMs: 341 }),
      { requireVisionFolder: true, visionFolder: slotDir },
      ['a.png'],
      () => { throw new Error('disk full while rewriting TASK.md'); }
    ),
    err => {
      assert.equal(err.folderForegroundMs, 341);
      return true;
    }
  );

  // Unknown send -> verified in sidebar -> followup image fails -> must NOT carry prior turn's attachmentCount/phase
  const { sha256Hex } = await import('../src/backends/gemini-desktop/native-attach.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'recover-2a-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createEventDb(t);
  let tagFromTask = '';
  let backendRef;
  const driver = {
    async dispatchNewTask({ shortTag }) {
      tagFromTask = shortTag;
      throw Object.assign(new Error('unknown send'), {
        code: 'send-unknown', phase: 'after-send', submissionUnconfirmed: true,
        baselineAttachments: 0, attachmentCount: 1, readComplete: true, stillUploading: false, folderForegroundMs: 190
      });
    },
    async getSidebar() {
      return [{ convId: 'conv_recovered', title: `Task [GD:${tagFromTask}]`, status: 'Done' }];
    },
    async replyToConversation() {
      return { ok: false, submitted: false, code: 'attachment-not-detected', phase: 'before-send' };
    }
  };
  backendRef = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {}, driver,
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec' }),
      renewRun: async () => {},
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox(dir) {
      const watcher = Object.assign(new EventEmitter(), { close() {} });
      setTimeout(() => {
        const nonce = readFileSync(join(dir, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
        writeFileSync(join(root, 'follow.png'), PNG_BYTES);
        backendRef.registerScreenshot('run_recover', 'follow.png', sha256Hex(PNG_BYTES));
        writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ task_id: 'gd_rec', turn: 1, handoff_nonce: nonce, status: 'input_required', requested_images: ['follow.png'] }));
      }, 20);
      return watcher;
    }
  });
  const res = await backendRef.execute({
    sessionId: 'gd_rec', runId: 'run_recover', turn: 1, prompt: 'test', permission: 'read-only',
    settings: { platforms: { 'gemini-desktop': {} } }, model: 'neon', effectiveCwd: root, images: [],
    registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent: ev => store.record('run_recover', ev), onStatusLine() {}
  });
  assert.equal(res.status, 'input_required');
  const ev = store.readAll('run_recover').find(e => e.itemId === FAILURE_EVIDENCE);
  assert.equal(ev?.payload?.sent, 'followup-not-sent');
  assert.equal(ev?.payload?.phase, 'before-send');
  assert.equal(ev?.payload?.attachmentCount, undefined, 'must not leak prior verified message attachmentCount');
});

test('2A: failureFields strictly validates numeric/boolean evidence fields and rejects strings/negatives', () => {
  assert.deepEqual(failureFields({
    attachmentCount: 2,
    baselineAttachments: 0,
    readComplete: false,
    stillUploading: true,
    folderForegroundMs: 0,
    pastedCount: 1
  }), {
    attachmentCount: 2,
    baselineAttachments: 0,
    readComplete: false,
    stillUploading: true,
    folderForegroundMs: 0,
    pastedCount: 1
  });
  assert.deepEqual(failureFields({
    attachmentCount: -1,
    baselineAttachments: '0',
    readComplete: 'true',
    stillUploading: 1,
    folderForegroundMs: 12.5,
    pastedCount: -2,
    filename: 'private.png'
  }), {});
});
