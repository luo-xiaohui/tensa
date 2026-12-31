import { readIsolation } from '../shared/memory-isolation.mjs';
import { REQUEST_IDENTITY_SYM } from './request-identity.mjs';
import { lookupRunAfterAcceptError } from '../db/client.mjs';
import { sessionOwnerKey } from './orchestrator-helpers.mjs';
import { verificationPlan } from './orchestrator-start.mjs';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { LIMITS, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';

export const WRITABLE_PERMISSIONS = new Set(['workspace-write', 'workspace-exec', 'full-access']);

export function isWritablePermission(permission) {
  return WRITABLE_PERMISSIONS.has(permission);
}

export function canonicalizeCwdIdentity(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw Object.assign(new Error('Working directory must be a non-empty path.'), { code: 'invalid-cwd' });
  }
  try {
    const abs = resolve(cwd);
    const realPath = typeof realpathSync.native === 'function' ? realpathSync.native(abs) : realpathSync(abs);
    const st = statSync(realPath);
    if (!st.isDirectory()) {
      throw new Error('path is not a directory');
    }
    return {
      realPath,
      dev: st.dev,
      ino: st.ino,
      canonicalKey: `${st.dev}:${st.ino}:${realPath}`
    };
  } catch (err) {
    if (err?.code === 'invalid-cwd') throw err;
    throw Object.assign(new Error(`Invalid working directory "${cwd}": ${err.message}`), {
      code: 'invalid-cwd',
      cause: err
    });
  }
}

function resolveEntryCanonicalKey(entry) {
  if (typeof entry?.canonicalKey === 'string' && entry.canonicalKey) return entry.canonicalKey;
  const candidate = entry?.effectiveCwd || entry?.worktreePath || entry?.cwd || '';
  if (!candidate) return '';
  try {
    return canonicalizeCwdIdentity(candidate).canonicalKey;
  } catch {
    return '';
  }
}

export function findCwdWriteConflict(orch, { canonicalKey, permission, excludeRunId = '' } = {}) {
  if (!canonicalKey || !isWritablePermission(permission)) return null;
  const groups = [
    ['starting', orch.startingSourceWriters],
    ['running', orch.activeRuns],
    ['cancel_unconfirmed', orch.unconfirmedRunsMeta]
  ];
  for (const [defaultStatus, map] of groups) {
    if (!map) continue;
    for (const [mapKey, entry] of map.entries()) {
      const entryRunId = entry?.runId || mapKey || '';
      if (excludeRunId && entryRunId === excludeRunId) continue;
      if (!isWritablePermission(entry?.permission)) continue;
      const entryKey = resolveEntryCanonicalKey(entry);
      if (entryKey && entryKey === canonicalKey) {
        return {
          sessionId: entry?.sessionId || '',
          runId: entryRunId,
          backend: entry?.backend || '',
          status: entry?.status || defaultStatus,
          permission: entry.permission,
          ownerKey: entry?.ownerKey || ''
        };
      }
    }
  }
  return null;
}

export function _pathsOverlap(pathA, pathB) {
  if (!pathA || !pathB) return false;
  let realA;
  let realB;
  try { realA = realpathSync(resolve(pathA)); } catch { realA = resolve(pathA); }
  try { realB = realpathSync(resolve(pathB)); } catch { realB = resolve(pathB); }
  const relChild = relative(realA, realB);
  const relParent = relative(realB, realA);
  const bInsideA = relChild === '' || (relChild !== '..' && !relChild.startsWith('..' + sep) && !isAbsolute(relChild));
  const aInsideB = relParent === '' || (relParent !== '..' && !relParent.startsWith('..' + sep) && !isAbsolute(relParent));
  return bInsideA || aInsideB;
}

export async function _reserveSourceWriter(orch, runId, cwd, hasWorktree, backend, permission, waitingSessionId, meta = {}) {
  const writable = isWritablePermission(permission);
  const needsApplyCheck = !hasWorktree && (backend === 'gemini-desktop' || permission !== 'read-only');
  if (!writable && !needsApplyCheck) return null;

  const cwdInfo = canonicalizeCwdIdentity(cwd);
  const repo = needsApplyCheck
    ? await orch.worktrees.inspectRepoIdentity(cwdInfo.realPath).catch(err => {
        if (err.code !== 'not-git-repo') throw err;
        return { repoRoot: cwdInfo.realPath, repoCommonDir: '' };
      })
    : null;

  // Synchronous critical section (no awaits) to eliminate TOCTOU races between concurrent starts.
  if (needsApplyCheck) {
    for (const [commonDir, record] of orch.activeApplyRepos) {
      if ((commonDir && commonDir === repo.repoCommonDir) || [...record.roots.keys()].some(root => orch._pathsOverlap(root, repo.repoRoot))) {
        if (waitingSessionId) record.waiters.add(waitingSessionId);
        throw Object.assign(new Error('A worktree apply/merge operation is currently in progress on this repository.'), {
          code: 'worktree-op-in-progress'
        });
      }
    }
  }
  if (writable) {
    const conflict = findCwdWriteConflict(orch, {
      canonicalKey: cwdInfo.canonicalKey,
      permission,
      excludeRunId: runId
    });
    if (conflict) {
      throw Object.assign(new Error('该目录已有可写任务，请等待其结束或使用独立 Worktree。'), {
        code: 'cwd-write-conflict',
        conflict
      });
    }
  }
  orch.startingSourceWriters.set(runId, {
    runId,
    sessionId: meta?.sessionId || waitingSessionId || '',
    cwd,
    effectiveCwd: cwdInfo.realPath,
    canonicalKey: cwdInfo.canonicalKey,
    sourceRepo: repo,
    backend,
    permission,
    ownerKey: meta?.ownerKey || '',
    worktreePath: hasWorktree ? (meta?.worktreePath || cwdInfo.realPath) : ''
  });
  return repo;
}

export function _holdApplyRepo(orch, { repoCommonDir, repoRoot }) {
  const record = orch.activeApplyRepos.get(repoCommonDir) || { count: 0, roots: new Map(), waiters: new Set() };
  record.count += 1;
  record.roots.set(repoRoot, (record.roots.get(repoRoot) || 0) + 1);
  orch.activeApplyRepos.set(repoCommonDir, record);
  return () => {
    const rootRefs = record.roots.get(repoRoot) - 1;
    if (rootRefs) record.roots.set(repoRoot, rootRefs);
    else record.roots.delete(repoRoot);
    record.count -= 1;
    if (record.count === 0) {
      orch.activeApplyRepos.delete(repoCommonDir);
      for (const sessionId of record.waiters) orch._scheduleFollowUp(sessionId);
    }
  };
}

export function _hasConcurrentSourceWriter(orch, repoCommonDir, repoRoot) {
  const candidates = [
    ...orch.startingSourceWriters.values(),
    ...orch.activeRuns.values(),
    ...orch.unconfirmedRunsMeta.values()
  ];
  return candidates.some(entry => {
    if (entry.worktreePath || (entry.permission === 'read-only' && entry.backend !== 'gemini-desktop')) return false;
    return (repoCommonDir && entry.sourceRepo?.repoCommonDir === repoCommonDir)
      || orch._pathsOverlap(repoRoot, entry.sourceRepo?.repoRoot || entry.effectiveCwd || entry.cwd);
  });
}

async function sealForReview(orch, sessionId, session, includeDiff) {
  const snap = await orch.worktrees.createSealedSnapshot(session.worktree, { includeDiff });
  const { turnCount } = session;
  const summary = { snapshotHash: snap.snapshotHash, files: snap.files.length, additions: 0, deletions: 0 };
  for (const file of snap.files) {
    summary.additions += file.additions || 0;
    summary.deletions += file.deletions || 0;
  }
  const saved = await orch.db.call('updateWorktreeReviewSummary', { sessionId, turnCount, summary });
  if (saved?.updated) orch.eventBus.notifyRunStatus(`wt_${sessionId}`, 'review_updated', sessionId);
  return snap;
}

export async function refreshWorktreeReviewSummary(orch, sessionId) {
  const session = await orch.db.call('getSession', { sessionId });
  if (!session?.worktree || ['cleaned', 'merged'].includes(session.worktree.status)
      || orch.activeSessionRuns.has(sessionId) || orch.worktreeOpsInFlight.has(sessionId)) return;
  await sealForReview(orch, sessionId, session, false);
}

async function latestReview(orch, session, currentSnapshotHash, currentWorkspaceAvailable = true) {
  const runId = session.latestRunId;
  if (!runId) return null;
  // A review read must not turn an already-landed apply into a retryable failure.
  const verificationSummary = await orch.db.call('getVerificationSummary', { runId }).catch(() => ({
    status: 'failed', passed: 0, total: 0, failedIndex: null, reason: 'evidence-incomplete',
    executionMode: null, evidenceState: 'unavailable'
  }));
  return orch.buildVerificationReview({ runId, verificationSummary, currentSnapshotHash, currentWorkspaceAvailable });
}

async function readonlyReview(orch, session) {
  // The session is the latest permission. The DB also checks every prior turn.
  if (session.permission !== 'read-only') return null;
  return orch.db.call('readSessionOrigin', { sessionId: session.sessionId });
}

export async function inspectWorktree(orch, {
  sessionId,
  offset = 0,
  limit = 32_768,
  expectedSnapshotHash = '',
  maxLimit = LIMITS.MAX_READ_CHARS
}) {
  const session = await orch.db.call('getSession', { sessionId });
  if (!session) {
    const err = new Error(`Session "${sessionId}" not found.`);
    err.code = 'session-not-found';
    throw err;
  }
  if (!session.worktree) {
    const err = new Error(`Session "${sessionId}" does not have an isolated worktree.`);
    err.code = 'worktree-not-found';
    throw err;
  }
  const wt = session.worktree;
  const activeRunInSession = orch.activeSessionRuns.has(sessionId);
  const landing = session.worktreeLanding || null;
  const cap = Math.min(maxLimit, Math.max(256, Number(limit) || 32_768));
  const off = Math.max(0, Number(offset) || 0);
  if (wt.status === 'cleaned') {
    // The commits may be gone too, for example after a rebase and a garbage collection.
    const { files, diffText } = (landing?.commit && landing.from
      && await orch.worktrees.readMergedChanges(wt.source_cwd, landing.from, landing.commit).catch(() => null)) || { files: [], diffText: '' };
    const slice = diffText.slice(off, off + cap);
    return {
      sessionId,
      worktree: wt,
      landing,
      cleaned: true,
      verification: await latestReview(orch, session, null, false),
      activeRunInSession,
      files,
      diffText: slice,
      totalChars: diffText.length,
      nextOffset: off + slice.length < diffText.length ? off + slice.length : null
    };
  }
  const page = async (review, diffText, targetRoot, repoCommonDir) => {
    const slice = diffText.slice(off, off + cap);
    return {
      ...review,
      readonlyReview: await readonlyReview(orch, session),
      verification: await latestReview(orch, session, review.snapshotHash),
      sessionId,
      worktree: wt,
      landing,
      activeRunInSession: orch.activeSessionRuns.has(sessionId),
      hasConcurrentSourceWriter: orch._hasConcurrentSourceWriter(repoCommonDir, targetRoot),
      diffText: slice,
      totalChars: diffText.length,
      nextOffset: off + slice.length < diffText.length ? off + slice.length : null
    };
  };
  if (off > 0 && expectedSnapshotHash) {
    const cached = orch.worktrees.getCachedDiff(wt, expectedSnapshotHash);
    if (cached?.review) {
      const { review, targetRoot, repoCommonDir } = cached.review;
      return page(review, cached.diffText, targetRoot, repoCommonDir);
    }
  }

  const [snap, src] = await Promise.all([
    sealForReview(orch, sessionId, session, true),
    orch.worktrees.inspectSourceState(wt.source_cwd, { allowMissingHead: true })
  ]);
  const snapshotPaths = await orch.worktrees.snapshotChangedPaths(wt, snap);
  const [{ overlappingDirtyFiles, targetApplyDirtyCount }, mergePreflight] = await Promise.all([
    orch.worktrees.inspectApplyChanges(src, snap, snapshotPaths),
    orch.worktrees.inspectMergePreflight(wt, snap, src)
  ]);

  const review = {
    cleaned: false,
    snapshotHash: snap.snapshotHash,
    baseSha: snap.baseSha,
    targetHead: src.targetHead,
    targetRef: src.targetRef,
    targetBranch: src.targetBranch,
    headDrifted: src.targetHead !== snap.baseSha,
    targetDirtyCount: src.dirtyCount,
    targetApplyDirtyCount,
    overlappingDirtyFiles,
    mergePreflight,
    ignoredFiles: snap.ignoredFiles,
    ignoredFileCount: snap.ignoredFileCount,
    ignoredFilesTruncated: snap.ignoredFilesTruncated,
    hasStagedChanges: snap.hasStagedChanges,
    hasUniqueStagedChanges: snap.hasUniqueStagedChanges,
    cleanupHash: snap.cleanupHash,
    files: snap.files
  };
  const cached = orch.worktrees.getCachedDiff(wt, snap.snapshotHash);
  if (cached) cached.review = { review, targetRoot: src.repoRoot, repoCommonDir: src.repoCommonDir };
  return page(review, snap.diffText, src.repoRoot, src.repoCommonDir);
}

// Internal only. An archive owns the startingSessionRuns reservation until the DB write finishes.
export const archiveReservation = Symbol('archiveReservation');

export async function _assertSessionHasNoLiveRuns(orch, sessionId, reserved = false) {
  if (orch.activeSessionRuns.has(sessionId) || (!reserved && orch.startingSessionRuns.has(sessionId))) {
    const err = new Error('Session has an active or starting run.');
    err.code = 'session-busy';
    throw err;
  }
  const detail = await orch.db.call('getSessionDetail', { sessionId });
  const liveRun = detail?.runs?.find(r => ['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed'].includes(r.status));
  if (liveRun) {
    const err = new Error(`Session still has non-terminal run ${liveRun.runId} (${liveRun.status}).`);
    err.code = 'session-busy';
    throw err;
  }
}

export async function applyWorktree(orch, {
  sessionId,
  mode = 'apply',
  expectedSnapshotHash = '',
  expectedTargetHead = '',
  expectedTargetRef = '',
  commitMessage = '',
  allowDirtyNonOverlapping = false
}, { by = 'user' } = {}) {
  if (orch.activeSessionRuns.has(sessionId) || orch.startingSessionRuns.has(sessionId) || orch.worktreeOpsInFlight.has(sessionId)) {
    const err = new Error('Cannot apply or merge worktree while the session has an active run or another worktree operation.');
    err.code = 'session-busy';
    throw err;
  }
  orch.worktreeOpsInFlight.add(sessionId);
  try {
    const session = await orch.db.call('getSession', { sessionId });
    if (!session) {
      const err = new Error(`Session "${sessionId}" not found.`);
      err.code = 'session-not-found';
      throw err;
    }
    if (!session.worktree || session.worktree.status === 'cleaned') {
      const err = new Error(`Session "${sessionId}" does not have an active worktree.`);
      err.code = 'worktree-not-found';
      throw err;
    }
    if (await readonlyReview(orch, session)) {
      throw Object.assign(new Error('这是只读复核用的临时副本，不能直接应用或合并。'), { code: 'worktree-readonly-review' });
    }
    await orch._assertSessionHasNoLiveRuns(sessionId);
    const repo = await orch.worktrees.inspectRepoIdentity(session.worktree.source_cwd);
    const releaseApply = orch._holdApplyRepo(repo);
    try {
      const res = await orch.worktrees.applyWorktreeSnapshot(session.worktree, {
        mode,
        expectedSnapshotHash,
        expectedTargetHead,
        expectedTargetRef,
        commitMessage,
        allowDirtyNonOverlapping: Boolean(allowDirtyNonOverlapping),
        assertSessionIdle: () => orch._assertSessionHasNoLiveRuns(sessionId),
        hasConcurrentSourceWriter: (repoCommonDir, repoRoot) => orch._hasConcurrentSourceWriter(repoCommonDir, repoRoot)
      });

      if (res.ok && (res.outcome === 'applied' || res.outcome === 'merged')) {
        await orch.db.call('updateWorktree', {
          sessionId,
          status: res.outcome === 'merged' ? 'merged' : 'applied',
          snapshotHash: res.snapshotHash,
          landing: { mode: res.mode, by, at: Date.now(),
            ...(res.outcome === 'merged' && { branch: res.targetBranch, from: res.targetHead, commit: res.mergeHead }) }
        });
        orch.eventBus.notifyRunStatus(`wt_${sessionId}`, res.outcome, sessionId);
      }
      return { sessionId, ...res, verification: await latestReview(orch, session, res.snapshotHash) };
    } finally {
      releaseApply();
    }
  } finally {
    orch.worktreeOpsInFlight.delete(sessionId);
    orch._scheduleFollowUp(sessionId);
  }
}

export async function cleanupWorktree(orch, {
  sessionId,
  [archiveReservation]: reserved = false,
  force = false,
  allowMissingOnly = false,
  keepUnmergedBranch = false,
  expectedSnapshotHash = '',
  expectedCleanupHash = ''
}, guard) {
  if (typeof force !== 'boolean') {
    const err = new Error('force must be a boolean.');
    err.code = 'invalid-cleanup-args';
    throw err;
  }
  if (orch.activeSessionRuns.has(sessionId) || (!reserved && orch.startingSessionRuns.has(sessionId)) || orch.worktreeOpsInFlight.has(sessionId)) {
    const err = new Error('Cannot cleanup worktree while the session has an active run or another worktree operation.');
    err.code = 'session-busy';
    throw err;
  }
  orch.worktreeOpsInFlight.add(sessionId);
  try {
    const session = await orch.db.call('getSession', { sessionId });
    if (!session) {
      const err = new Error(`Session "${sessionId}" not found.`);
      err.code = 'session-not-found';
      throw err;
    }
    if (!session.worktree) {
      const err = new Error(`Session "${sessionId}" does not have a worktree.`);
      err.code = 'worktree-not-found';
      throw err;
    }
    if (session.worktree.status === 'cleaned') {
      return { sessionId, ok: true, cleaned: true, alreadyCleaned: true };
    }
    const assertSessionIdle = () => _assertSessionHasNoLiveRuns(orch, sessionId, reserved);
    await assertSessionIdle();

    guard?.(session.worktree);
    const res = await orch.worktrees.cleanupWorktree(session.worktree, {
      beforeRemove: guard && (() => guard(session.worktree)),
      force,
      allowMissingOnly: Boolean(allowMissingOnly),
      keepUnmergedBranch: keepUnmergedBranch === true,
      expectedSnapshotHash: typeof expectedSnapshotHash === 'string' ? expectedSnapshotHash : '',
      expectedCleanupHash: typeof expectedCleanupHash === 'string' ? expectedCleanupHash : '',
      assertSessionIdle
    });
    await orch.db.call('updateWorktree', {
      sessionId,
      status: 'cleaned',
      snapshotHash: res.backupSnapshotHash || session.worktree.snapshot_hash || ''
    });
    orch.eventBus.notifyRunStatus(`wt_${sessionId}`, 'cleaned', sessionId);
    return { sessionId, ...res };
  } finally {
    orch.worktreeOpsInFlight.delete(sessionId);
    orch._scheduleFollowUp(sessionId);
  }
}

export async function dispatchWorktreeOperation(orch, params = {}) {
  const op = params.operation;
  verificationPlan(op, params);
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  if (!sessionId || !['worktree_apply', 'worktree_cleanup'].includes(op)) {
    throw Object.assign(new Error('A valid worktree operation and sessionId are required.'), { code: 'invalid-worktree-op' });
  }
  if (orch.activeRuns?.get(orch.activeSessionRuns?.get(sessionId))?.executionPhase === 'verifying') {
    throw Object.assign(new Error('Worktree verification is running.'), { code: 'session-busy' });
  }
  if (op === 'worktree_cleanup') {
    let inspected;
    try {
      inspected = await orch.inspectWorktree({ sessionId, offset: 0, limit: 256 });
    } catch (err) {
      if (err.code !== 'worktree-missing') throw err;
      // The manager rechecks absence under the repo lock before pruning Git metadata.
      // There is nothing left to review, so force only ends the record. Unmerged commits stay on their branch.
      return { operation: op, ...await orch.cleanupWorktree({ sessionId, force: false, allowMissingOnly: true,
        keepUnmergedBranch: params.force === true }) };
    }
    if (inspected.cleaned) {
      return { operation: op, sessionId, ok: true, cleaned: true, alreadyCleaned: true };
    }
    const wt = inspected.worktree;
    const applied = ['applied', 'merged'].includes(wt?.status) && wt.snapshot_hash === inspected.snapshotHash;
    const safe = (applied || inspected.files?.length === 0)
      && !inspected.hasUniqueStagedChanges && !inspected.ignoredFileCount;
    const force = params.force === true;
    const reviewedSnapshot = typeof params.expectedSnapshotHash === 'string' ? params.expectedSnapshotHash.trim() : '';
    const reviewedCleanup = typeof params.expectedCleanupHash === 'string' ? params.expectedCleanupHash.trim() : '';
    if (force || !safe) {
      if (!reviewedSnapshot) {
        throw Object.assign(new Error(
          `请先调用 subagent_read(section:"diff") 复核当前变更（snapshotHash=${inspected.snapshotHash}），再携带 expectedSnapshotHash、expectedCleanupHash 与 force=true 重试。`
        ), { code: 'snapshot-hash-required' });
      }
      if (!reviewedCleanup) {
        throw Object.assign(new Error(
          '请先调用 subagent_read(section:"diff") 获取最新 cleanupHash，再携带 expectedCleanupHash、expectedSnapshotHash 与 force=true 重试。'
        ), { code: 'cleanup-hash-required' });
      }
    }
    const res = await orch.cleanupWorktree({
      sessionId,
      force,
      allowMissingOnly: Boolean(params.allowMissingOnly),
      expectedSnapshotHash: (force || !safe) ? reviewedSnapshot : (reviewedSnapshot || inspected.snapshotHash),
      expectedCleanupHash: (force || !safe) ? reviewedCleanup : (reviewedCleanup || inspected.cleanupHash)
    });
    return { operation: op, ok: true, cleaned: true, ...res };
  }
  const mode = params.worktreeMode === 'merge' ? 'merge' : 'apply';
  const inspected = await orch.inspectWorktree({ sessionId, offset: 0, limit: 256 });
  if (inspected.cleaned) {
    throw Object.assign(new Error(`Session "${sessionId}" worktree has already been cleaned.`), { code: 'worktree-not-found' });
  }
  const expectedSnapshotHash = typeof params.expectedSnapshotHash === 'string' && params.expectedSnapshotHash.trim()
    ? params.expectedSnapshotHash.trim()
    : (inspected.snapshotHash || '');
  const applyRes = await orch.applyWorktree({
    sessionId,
    mode,
    expectedSnapshotHash,
    expectedTargetHead: params.expectedTargetHead ?? inspected.targetHead,
    expectedTargetRef: params.expectedTargetRef ?? inspected.targetRef,
    commitMessage: typeof params.commitMessage === 'string' ? params.commitMessage : '',
    allowDirtyNonOverlapping: params.allowDirtyNonOverlapping !== false
  }, { by: 'agent' });
  const result = { operation: op, ...applyRes };
  if (params.cleanupAfter === true && applyRes.ok && ['applied', 'merged'].includes(applyRes.outcome)) {
    try {
      const cleanup = await orch.cleanupWorktree({
        sessionId,
        force: false,
        expectedSnapshotHash: applyRes.snapshotHash || expectedSnapshotHash,
        expectedCleanupHash: inspected.cleanupHash
      });
      return { ...result, cleaned: cleanup.ok && cleanup.cleaned, cleanup };
    } catch (err) {
      // The source write already succeeded. Only cleanup can be retried.
      return { ...result, cleaned: false, cleanup: {
        ok: false, errorCode: err?.code || 'worktree-cleanup-failed', error: err?.message || String(err)
      } };
    }
  }
  return result;
}

function deny(code) {
  throw Object.assign(new Error(code), { code });
}

export async function reserveDerivation(orch, params, sessionId, ownerKey) {
  const { worktreeFromSessionId: sourceSessionId, worktreeFromRunId: sourceRunId, expectedSnapshotHash } = params;
  const crossOwner = params[REQUEST_IDENTITY_SYM]?.allowCrossOwnerHandoff === true;
  if (!crossOwner && !await orch.db.call('ownsTargets', { ownerKey, sessionId: sourceSessionId,
    runIds: [sourceRunId], requireRunInSession: true })) deny('host-scope-denied');
  function assertIdle() {
    if ([...orch.unconfirmedRunsMeta.values()].some(row => row.sessionId === sourceSessionId))
      deny('handoff-source-unconfirmed');
    if (orch.activeSessionRuns.has(sourceSessionId) || orch.startingSessionRuns.has(sourceSessionId))
      deny('handoff-source-busy');
  }
  assertIdle();
  if (orch.worktreeOpsInFlight.has(sourceSessionId)) deny('handoff-source-busy');
  orch.worktreeOpsInFlight.add(sourceSessionId);
  orch.startingSessionRuns.add(sessionId);
  let released = false;
  return {
    sessionId,
    release() {
      if (released) return;
      released = true;
      orch.startingSessionRuns.delete(sessionId);
      orch.worktreeOpsInFlight.delete(sourceSessionId);
      orch._scheduleFollowUp(sourceSessionId);
    },
    async load() {
      const session = await orch.db.call('getSession', { sessionId: sourceSessionId, includeOwnerKey: true });
      if (!session || (!crossOwner && sessionOwnerKey(session) !== ownerKey))
        deny('host-scope-denied');
      const detail = await orch.db.call('getSessionDetail', { sessionId: sourceSessionId });
      const run = detail?.runs.find(r => r.runId === sourceRunId);
      if (!run) deny('host-scope-denied');
      if (detail.runs.some(r => r.status === 'cancel_unconfirmed')) deny('handoff-source-unconfirmed');
      if (detail.runs.some(r => !TERMINAL_RUN_STATUSES.has(r.status)) || detail.queuedFollowUp)
        deny('handoff-source-busy');
      if (session.latestRunId !== sourceRunId || detail.runs.at(-1) !== run) deny('handoff-snapshot-drifted');
      if (session.status === 'archived' || session.worktree?.status !== 'active') deny('handoff-worktree-unavailable');
      const evidence = await orch.db.call('readHandoff', { runId: sourceRunId });
      if (evidence.evidenceState !== 'complete' || evidence.scope !== 'worktree' || run.verification?.incomplete)
        deny('handoff-evidence-incomplete');
      if (evidence.snapshot?.snapshotHash !== expectedSnapshotHash) deny('handoff-snapshot-drifted');
      if (evidence.snapshot.hasUniqueStagedChanges) deny('worktree-unique-staged-changes');
      if (evidence.hazard) deny('handoff-derive-failed');
      if (!evidence.sealedEvidence?.cleanupHash || !Array.isArray(evidence.sealedEvidence.changedDependencyPaths))
        deny('handoff-evidence-incomplete');
      return { session, run, sealedEvidence: evidence.sealedEvidence };
    },
    async derive(options, accept, submitted) {
      const { runId, backend } = options;
      return orch.worktrees.deriveWorktree({ ...options, sessionId, sourceSessionId, sourceRunId, expectedSnapshotHash }, {
        assertSourceIdle: async () => { assertIdle(); await this.load(); },
        accept, submitted,
        async lookupAccepted() {
          // A failed lookup leaves the transaction uncertain. Only confirmed absence permits rollback.
          const saved = await lookupRunAfterAcceptError(orch.db, runId);
          if (saved === null) return null;
          if (!saved || saved.sessionId !== sessionId || saved.backend !== backend || saved.status !== 'queued' ||
              saved.pid || saved.pgid || orch.stopping) deny('handoff-derive-failed');
          const target = await orch.db.call('getSession', { sessionId });
          return { ...saved.wakeTransfer, response: { ...readIsolation(saved), runId, sessionId, backend, turn: saved.turn,
            status: saved.status, effectivePermission: saved.permission, worktreePath: target.worktreePath,
            ...(saved.clampedFrom && { clampedFrom: saved.clampedFrom }),
            ...(saved.overridden && { overridden: saved.overridden }) } };
        }
      });
    }
  };
}
