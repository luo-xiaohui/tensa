import { MEMORY_SOURCE, readIsolation, resolveIsolation } from '../shared/memory-isolation.mjs';
import { statusPhaseForRunStatus } from '../shared/status-phase.mjs';
import { isCompactBoundary } from './event-bus.mjs';
import { handoffLifecycle } from './handoff-lifecycle.mjs';
import { captureWorkspaceIdentity } from '../shared/verification-process.mjs';
import { enterVerification, verifyAgentResult } from './verification-lifecycle.mjs';
import { computeVerificationFreshness, buildVerificationReview } from './verification-snapshot.mjs';
import { resolveCodexTransport } from '../backends/codex/index.mjs';
import { CODEX_AUTH_MESSAGE, redactCodexDiagnostic, redactText } from '../shared/redact.mjs';
import { TemplateStore } from './templates.mjs';
import { Admission } from './admission.mjs';
import { lookupRunAfterAcceptError } from '../db/client.mjs';
import { AccountQuotaSync, QuotaGuard, parseQuotaError } from './quota-guard.mjs';
import { createGeminiAccountReader } from '../backends/gemini-desktop/account.mjs';
import { createAgyAccountReader, createClaudeAccountReader } from './account-readers.mjs';
import { quotaModel } from '../shared/gemini-models.mjs';
import { codexAuthPath, createCodexAccountFingerprinter, watchCodexAuth } from '../backends/codex/account-fingerprint.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { promptWithImages } from './task-images.mjs';
import {
  ACTIVE_BACKENDS, CLI_QUOTA_SYNC, CODEX_ACCOUNT_SYNC, GEMINI_QUOTA_TIMEOUT_MS, QUOTA_REFRESH_INTERVAL_MS,
  LIMITS, TERMINAL_RUN_STATUSES, getDataPaths
} from '../shared/constants.mjs';
import { ModelWindowRegistry } from '../shared/context-window.mjs';
import { kernelProcessInfo, readProcessStartTime } from '../shared/peer-auth.mjs';
import { assertRunNotAborted, within } from '../shared/process-group.mjs';
import { assertWebSearchPolicy, checkResumePermissionTransition, resolveEffectivePermission } from '../shared/profiles.mjs';
import { StorageCleanup } from './storage-cleanup.mjs';
import { WorktreeManager } from './worktree-manager.mjs';
import { makeId, sessionOwnerKey, newConversationId, releaseReservation, onRequestAccepted } from './orchestrator-helpers.mjs';
import { geminiLimitText, assertLiveLaunchPolicy, prepareRun, prepareFork, verificationPlan, validateRoute } from './orchestrator-start.mjs';
import { ORIGINAL_TASK, REVIEW_MODEL, HANDOFF_LINEAGE, REQUEST_IDENTITY_SYM } from './request-identity.mjs';
import { CHECK_QUOTA_SWITCH, QuotaAwaitSwitch } from './quota-await-switch.mjs';
import { resolveQuotaRetry } from './quota-retry.mjs';
import * as slotOps from './orchestrator-slots.mjs';
import * as queries from './orchestrator-queries.mjs';
import * as followUps from './orchestrator-steer.mjs';
import * as worktree from './orchestrator-worktree.mjs';

// Delegates return the implementation's result directly. An extra async wrapper
// would delay callers waiting on a slot, a reservation or a steer barrier.
export class Orchestrator {
  constructor({ db, eventBus, settingsStore, desktopNotifier = null, wakeupManager = null, backends = {}, paths = getDataPaths(), logger = null,
    persistQuotaState = false, onQuotaStateChange = null, codexAccountSync, geminiAccount, accountReaders }) {
    this.db = db;
    this.eventBus = eventBus;
    this.settingsStore = settingsStore;
    this.desktopNotifier = desktopNotifier;
    this.wakeupManager = wakeupManager;
    this.paths = paths;
    this.templates = new TemplateStore(paths.stateDir);
    this.backends = backends;
    this.logger = logger;
    this.quotaGuard = new QuotaGuard({
      statePath: persistQuotaState ? paths.quotaStateJson : '',
      logger,
      onStateChange: onQuotaStateChange,
      onReminderFire: ({ backend }) => this.desktopNotifier?.notify({
        status: 'quota_reset_reminder', backend, sessionId: 'quota-reminder:' + backend, title: backend
      }),
      accountBackends: ACTIVE_BACKENDS
    });
    this.modelWindows = new ModelWindowRegistry(paths.modelWindowsJson);
    this.worktrees = new WorktreeManager(paths);
    this.storage = new StorageCleanup(this);

    // Concurrency slots tracked SEPARATELY from activeRuns (fixes maxConcurrent=1 deadlock & cancel leak!)
    this.heldSlots = 0;
    this.heldSlotsByBackend = new Map();
    this.isolatedSlots = new Set();     // runIds stuck in cancel_unconfirmed holding slot isolation
    this.isolatedSlotsByBackend = new Map();
    this.isolatedSlotMeta = new Map();
    this.unconfirmedRunsMeta = new Map(); // runId -> { cwd, effectiveCwd, worktreePath, permission, backend }
    this.worktreeOpsInFlight = new Set(); // sessionIds currently running apply/merge/cleanup
    this.activeApplyRepos = new Map();   // Git common dir -> { count, roots, waiters }
    // Support callers that explicitly reserve a source path before starting an apply.
    const explicitApplyReservations = new Map();
    this.activeApplyRepoRoots = {
      add: path => {
        const root = resolve(path);
        if (!explicitApplyReservations.has(root)) {
          explicitApplyReservations.set(root, this._holdApplyRepo({ repoCommonDir: '', repoRoot: root }));
        }
        return this.activeApplyRepoRoots;
      },
      delete: path => {
        const root = resolve(path);
        const release = explicitApplyReservations.get(root);
        if (!release) return false;
        explicitApplyReservations.delete(root);
        release();
        return true;
      }
    };
    this.startingSourceWriters = new Map();
    this.codexThreadLocks = new Map();
    this.startingSessionRuns = new Set(); // sessionIds reserving run startup before _launchRunAsync
    this.slotWaiters = [];
    this.activeSessionRuns = new Map(); // sessionId -> runId
    this.activeRuns = new Map();        // runId -> { sessionId, backend, abortController, abortFn, status }
    this.admission = new Admission();
    this.idempotentRequests = new Map();
    this.pendingDerivations = new Map();
    this.quotaRetriesInFlight = new Map();
    this.followUpDrains = new Map();
    this.runPromises = new Map();       // runId -> Promise settled after finalizeRun completes
    this.probeCache = { ts: 0, value: null };
    this.isolatedSlotReaper = null;
    this.stopping = false;
    if (this.wakeupManager && this.db) {
      this.wakeupManager.setDb(this.db);
    }
    const initialSettings = this.settingsStore?.get?.();
    if (initialSettings && this.backends) {
      for (const adapter of Object.values(this.backends)) {
        adapter?.onSettingsUpdated?.(initialSettings);
      }
    }
    this._startIsolatedSlotReaper();
    // Codex account-switch detection + live quota sync. On by default for the persistent daemon;
    // `codexAccountSync: false` disables it, an options object customises it (tests, embedders).
    this.codexQuotaSync = null;
    this.codexAuthWatch = null;
    const accountSync = codexAccountSync === undefined ? (persistQuotaState ? {} : null) : codexAccountSync || null;
    if (accountSync) this._startCodexAccountSync(accountSync);
    this.geminiAccount = geminiAccount === undefined
      ? (persistQuotaState && codexAccountSync === undefined ? createGeminiAccountReader() : null) : geminiAccount || null;
    this.accountReaders = accountReaders ?? (persistQuotaState && codexAccountSync === undefined
      ? { claude: createClaudeAccountReader(), agy: createAgyAccountReader() } : {});
    this.quotaSyncs = this.codexQuotaSync ? { codex: this.codexQuotaSync } : {};
    const readers = this.codexQuotaSync ? { ...this.accountReaders } : {};
    if (this.geminiAccount) readers['gemini-desktop'] = this.geminiAccount;
    for (const [backend, reader] of Object.entries(readers)) {
      const desktop = backend === 'gemini-desktop';
      if (typeof this.backends[backend]?.readAccountLimits !== 'function') continue;
      const enabled = () => this.settingsStore?.get?.()?.platforms?.[backend]?.enabled !== false;
      const sync = this.quotaSyncs[backend] = new AccountQuotaSync({
        guard: this.quotaGuard, backend, logger: this.logger, isEnabled: enabled, now: accountSync?.now,
        // The quota is in a window of its own, so Gemini can be asked while it works. Only a run nobody can account for
        // may still be at its controls.
        isBusy: () => desktop && this.isolatedSlotsByBackend.get(backend) > 0,
        timing: desktop ? { PROBE_TIMEOUT_MS: GEMINI_QUOTA_TIMEOUT_MS, AUTO_PROBE_INTERVAL_MS: QUOTA_REFRESH_INTERVAL_MS }
          : { ...CLI_QUOTA_SYNC, ...accountSync.timing },
        startupDelayMs: accountSync?.startupDelayMs ?? CODEX_ACCOUNT_SYNC.STARTUP_PROBE_DELAY_MS,
        readAccount: () => reader.read(),
        probeLimits: opts => {
          if (desktop) {
            const quota = this.quotaGuard.rateLimits.get(backend);
            opts.allowOpen = opts.reason === 'manual' || opts.reason === 'before-run';
            // A dispatch does not wait for the others at the controls, and somebody who pressed the button goes first.
            opts.waitMs = opts.reason === 'before-run' ? 0 : 15_000;
            opts.routine = opts.reason !== 'manual';
            opts.fresh = opts.reason === 'before-run' && sync.now() - quota?.updatedAt < QUOTA_REFRESH_INTERVAL_MS;
          }
          return this.backends[backend].readAccountLimits(this.settingsStore?.get?.(), opts);
        }
      });
      if (enabled()) sync.check({ force: true, reason: 'startup' });
    }
    this.quotaSwitch?.watch();
    if (this.wakeupManager) this.wakeupManager.isAwaitingSwitch = id => this.quotaSwitch?.intents.has(id) === true;
  }

  _startIsolatedSlotReaper() { return slotOps._startIsolatedSlotReaper(this); }

  _startCodexAccountSync(opts) {
    const env = opts.env || process.env;
    const authPath = opts.authPath || codexAuthPath(env);
    const fingerprinter = opts.fingerprinter || createCodexAccountFingerprinter({
      authPath, env, logger: this.logger,
      saltPath: this.paths?.codexAccountSalt || (this.paths?.stateDir ? join(this.paths.stateDir, 'codex-account-salt') : '')
    });
    const probeLimits = opts.probeLimits || (probeOpts => {
      const adapter = this.backends.codex;
      if (typeof adapter?.readAccountLimits !== 'function') return { ok: false, code: 'not-supported' };
      if (!['manual', 'before-run'].includes(probeOpts.reason)) {
        probeOpts.hasPriorUse = () => queries.hasCodexHistory(this);
      }
      return adapter.readAccountLimits(this.settingsStore?.get?.(), probeOpts);
    });
    this.quotaSwitch = new QuotaAwaitSwitch(this, opts);
    this.codexQuotaSync = new AccountQuotaSync({
      onSynced: fp => this.quotaSwitch.synced(fp),
      onProbeFailed: at => this.quotaSwitch.probeAgain(at),
      guard: this.quotaGuard,
      backend: 'codex',
      logger: this.logger,
      readAccount: () => fingerprinter.read(),
      probeLimits,
      isBusy: () => this._backendBusy('codex'),
      isEnabled: () => this.settingsStore?.get?.()?.platforms?.codex?.enabled !== false,
      timing: opts.timing,
      now: opts.now,
      startupDelayMs: opts.startupDelayMs ?? CODEX_ACCOUNT_SYNC.STARTUP_PROBE_DELAY_MS
    });
    // Offline switches (made while the daemon was stopped) are detected against the persisted account.
    const reading = this.codexQuotaSync.check({ force: true, reason: 'startup' });
    if (this.quotaSwitch.intents.size) this.quotaSwitch.restore(reading);
    if (opts.watch !== false) {
      this.codexAuthWatch = watchCodexAuth({
        authPath, logger: this.logger, watchImpl: opts.watchImpl, debounceMs: opts.debounceMs,
        onChange: () => this.codexQuotaSync?.check({ force: true, reason: 'watch' })
      });
    }
  }

  _backendBusy(backend) {
    if (this.isolatedSlotsByBackend.get(backend) > 0) return true;
    for (const entry of this.activeRuns.values()) if (entry.backend === backend) return true;
    return false;
  }

  checkBackendAccount(backend, opts = {}) {
    if (backend === 'codex') return this.codexQuotaSync?.check(opts) ?? null;
    if (backend === 'gemini-desktop' && this.quotaSyncs[backend]) return this.quotaSyncs[backend].check(opts);
    const reading = (backend === 'gemini-desktop' ? this.geminiAccount : this.accountReaders?.[backend])?.read() ?? null;
    // Once an account was known, an unreadable file means "unsure", and a limit must not be filed under that account.
    if ((reading || this.quotaGuard.currentAccountFp(backend)) && this.quotaSyncs?.[backend]) return this.quotaSyncs[backend].check(opts);
    if (reading) this.quotaGuard.switchAccount(backend, reading.fp, { mode: reading.mode });
    return reading;
  }

  _commitCooldownBypass(backend, bypass) {
    if (!bypass) return;
    if (bypass.temporaryId) return this.quotaGuard.clearTemporaryIfCurrent(backend, bypass.temporaryId);
    const reading = this.checkBackendAccount(backend, { force: true, reason: 'commit' });
    if (reading && (reading.state !== 'known' || reading.fp !== bypass.accountFp
        || (backend === 'codex' && this.codexQuotaSync.accountEpoch !== bypass.accountEpoch))) return;
    this.quotaGuard.clearIfAtMost(backend, bypass.hitAt, bypass.lastRunId, {
      clearRateLimits: true, accountFp: bypass.accountFp
    });
  }

  refreshBackendQuota(params = {}) { return queries.refreshBackendQuota(this, params); }

  async _getWakeupRunSummary(id) {
    const r = await this.db.call('getRun', { runId: id });
    return r ? { status: r.status, errorCode: r.errorCode, sessionId: r.sessionId, backend: r.backend, role: r.role || r.backend } : null;
  }

  async _writeFinalRun(payload) {
    // Recovery and early unconfirmed cancellation have no trustworthy endpoint.
    payload.handoff ??= { evidenceState: 'incomplete', reason: 'evidence-incomplete' };
    for (const waitMs of [0, 50, 150, 450]) {
      if (waitMs) await delay(waitMs);
      try {
        const result = await this.db.call('finalizeRun', payload);
        if (result?.status === 'failed' && result.errorCode === 'verify-persistence-failed') {
          payload.status = result.status;
          payload.errorCode = result.errorCode;
        }
        if (result?.queuePaused) payload.queuePaused = true;
        if (result?.transfer) this._syncWakeTransfer(result.transfer);
        if (result?.deferredForFollowUp) this._deferWake(result.wakeHoldFromRunId);
        if (result?.releasedWakeFromRunId) this._releaseWakeTransfer(result.releasedWakeFromRunId);
        return result?.ok !== false && (payload.expectedStatus ? result?.updated === true : result?.updated !== false);
      } catch (err) {
        if (waitMs === 450) {
          process.stderr.write(`[tensa] SQLite finalizeRun failed for ${payload.runId}: ${err?.code || 'db-error'}\n`);
        }
      }
    }
    return false;
  }

  _releaseRunSession(runId, sessionId) { return slotOps._releaseRunSession(this, runId, sessionId); }
  _releaseUnconfirmedRun(runId, meta) { return slotOps._releaseUnconfirmedRun(this, runId, meta); }
  reclaimIsolatedSlot(runId) { return slotOps.reclaimIsolatedSlot(this, runId); }
  releaseIsolatedSlots(params = {}) { return slotOps.releaseIsolatedSlots(this, params); }
  _confirmGeminiRecovery(runId) { return slotOps._confirmGeminiRecovery(this, runId); }

  _publishRunStatus(runId, entry, status) {
    if (entry.publishedStatus === status) return;
    entry.publishedStatus = status;
    this.eventBus.notifyRunStatus(runId, status, entry.sessionId);
  }

  _deferWake(runId) { return followUps._deferWake(this, runId); }
  _releaseWakeTransfer(runId) { return followUps._releaseWakeTransfer(this, runId); }
  _syncWakeTransfer(accept) { return followUps._syncWakeTransfer(this, accept); }

  async _finishRun(runId, entry) {
    if (entry.finalizing || !entry.pendingFinalization) return;
    entry.finalizing = true;
    const payload = entry.pendingFinalization;
    // A follow-up that arrived while the run was being stopped belongs to what the user stopped.
    const stopQueue = entry.holdQueue === true;
    if (stopQueue) payload.stopQueue = true;
    const persisted = await this._writeFinalRun(payload);
    entry.finalizing = false;
    if (!persisted) return;

    entry.pendingFinalization = null;
    entry.finalized = true;
    entry.status = payload.status;
    this.activeRuns.delete(runId);
    // Record quota cooldown BEFORE releasing the backend slot so waiting queued runs immediately observe the cooldown!
    // The account captured at launch keeps a late report from landing on an account switched to since.
    if ((payload.agentStatus ?? payload.status) === 'completed') {
      this.quotaGuard.recordSuccess(entry.backend, {
        startedAtMs: entry.startedAtMs,
        model: entry.quotaModel,
        accountFp: entry.accountFp,
        accountVerified: entry.accountVerified
      });
    } else if ((payload.status === 'failed' || payload.status === 'paused_quota') && payload.errorCode === 'quota-exceeded') {
      const info = payload.quotaInfo?.isQuota ? payload.quotaInfo : parseQuotaError(entry.backend, payload.errorMessage);
      const rec = this.quotaGuard.recordHit(entry.backend, info.isQuota ? info : { isQuota: true, message: payload.errorMessage }, {
        runId,
        sessionId: entry.sessionId,
        model: entry.quotaModel,
        accountFp: entry.accountFp,
        accountVerified: entry.accountVerified
      });
      if (rec) {
        this.logger?.warn('quota_hit', {
          backend: entry.backend,
          runId,
          sessionId: entry.sessionId,
          resetAtMs: rec.resetAtMs,
          resetLabel: rec.resetLabel,
          estimated: rec.estimated,
          ...(rec.shelved ? { shelved: true } : {})
        });
      }
    } else if (payload.status === 'failed' || payload.status === 'cancel_unconfirmed') {
      this.logger?.warn('run_terminal_issue', {
        backend: entry.backend,
        runId,
        sessionId: entry.sessionId,
        status: payload.status,
        errorCode: payload.errorCode || '',
        errorMessage: payload.errorMessage || ''
      });
    }
    if (entry.slotAcquired && payload.status === 'cancel_unconfirmed') {
      this._isolateSlot(runId, entry.backend, true, entry.sessionId, payload.errorCode || payload.status);
      this.unconfirmedRunsMeta.set(runId, entry);
    } else {
      this._releaseRunSession(runId, entry.sessionId);
      if (entry.slotAcquired) this.releaseSlot(entry.backend);
    }
    this._publishRunStatus(runId, entry, payload.status);
    this.desktopNotifier?.finish({ ...entry.notice, runId, status: payload.status, errorCode: payload.errorCode });
    if (this.wakeupManager && TERMINAL_RUN_STATUSES.has(payload.status)) {
      void this.wakeupManager.onRunTerminal(runId, id => this._getWakeupRunSummary(id)).catch(() => {});
    }
    if (entry.worktreePath && payload.status !== 'cancel_unconfirmed' && TERMINAL_RUN_STATUSES.has(payload.status)) {
      void this.refreshWorktreeReviewSummary(entry.sessionId).catch(() => {});
    }
    if (entry.cleanupConfirmed) this.reclaimIsolatedSlot(runId);
    if (stopQueue || payload.queuePaused) this.eventBus.notifyFollowUpChange(entry.sessionId);
    if (payload.status !== 'paused_quota') this._scheduleFollowUp(entry.sessionId);
    if (entry.backend === 'codex') this.codexQuotaSync?.onBackendIdle();
    else void this.quotaSyncs?.[entry.backend]?.requestProbe({ reason: 'after-run' }).catch(() => {});
  }

  _requestCancellation(runId, entry) {
    entry.abortPromise ??= Promise.resolve().then(() => entry.abortFn?.()).catch(err => ({
      status: 'cancel_unconfirmed',
      error: err?.message || String(err)
    })).then(async result => {
      if (entry.finalized || this.activeRuns.get(runId) !== entry) return { status: entry.status };
      if (result?.status === 'cancel_unconfirmed') {
        entry.status = 'cancel_unconfirmed';
        const persistUnconfirmed = async () => {
          if (entry.finalized || entry.settling || this.activeRuns.get(runId) !== entry) return;
          const persisted = await this._writeFinalRun({
            expectedStatus: 'running', runId,
            sessionId: entry.sessionId,
            status: entry.status,
            errorCode: 'cancel-unconfirmed',
            errorMessage: result.error || 'Backend cleanup could not be confirmed.'
          });
          if (persisted && !entry.finalized) this._publishRunStatus(runId, entry, entry.status);
        };
        // Native cancellation settles after the dispatch barrier. Never await steerPending
        // inline here (unsupported-steer calls abort inside steerPending), but chain persistence
        // onto steerPending so a hung execute() still persists cancel_unconfirmed.
        if (entry.nativeCapable && entry.steerPending) {
          void entry.steerPending.then(() => {
            if (!entry.finalized && entry.status === 'cancel_unconfirmed') return persistUnconfirmed();
          }).catch(() => {});
          return result;
        }
        await persistUnconfirmed();
      }
      return result;
    });
    return entry.abortPromise;
  }

  registerBackend(name, adapter) {
    this.backends[name] = adapter;
  }

  reconcileOrphans(params = {}) { return slotOps.reconcileOrphans(this, params); }
  _finishOrphanRecovery(staleRuns) { return slotOps._finishOrphanRecovery(this, staleRuns); }
  _adjustBackendSlots(slots, backend, delta) { return slotOps._adjustBackendSlots(slots, backend, delta); }
  _holdSlot(backend) { return slotOps._holdSlot(this, backend); }
  getSlotSummary() { return slotOps.getSlotSummary(this); }
  _isolateSlot(runId, backend, isolated = true, sessionId = '', reason = 'cancel_unconfirmed') {
    slotOps._isolateSlot(this, runId, backend, isolated, sessionId, reason);
    if (!isolated && (backend === 'codex' || backend === 'gemini-desktop')) this.quotaSyncs[backend]?.onBackendIdle();
  }
  acquireSlot(signal, backend = '') { return slotOps.acquireSlot(this, signal, backend); }
  releaseSlot(backend = '') { return slotOps.releaseSlot(this, backend); }
  drainSlotWaiters(settings = this.settingsStore.get()) { return slotOps.drainSlotWaiters(this, settings); }

  onSettingsUpdated(settings) {
    this.probeCache = { ts: 0, value: null };
    this.drainSlotWaiters(settings);
    for (const adapter of Object.values(this.backends)) adapter?.onSettingsUpdated?.(settings);
  }

  list(params = {}, options) { return queries.list(this, params, options); }
  getPlatformSummary() { return queries.getPlatformSummary(this); }
  getBackendCapabilities(catalog) { return queries.getBackendCapabilities(this, catalog); }
  getModelCatalog(options) { return queries.getModelCatalog(this, options); }
  getSessionDetail(params) { return queries.getSessionDetail(this, params); }
  getRunPrompt(params = {}) { return queries.getRunPrompt(this, params); }
  getRunEvents(params) { return queries.getRunEvents(this, params); }
  scheduleQuotaReminder(backend) { return this.quotaGuard.scheduleReminder(backend); }
  cancelQuotaReminder(backend) { return this.quotaGuard.cancelReminder(backend); }
  buildQuotaHandoffSummary(params) { return queries.buildQuotaHandoffSummary(this, params); }
  getBackendHealth() { return queries.getBackendHealth(this); }
  getUsageInsights(params = {}) { return queries.getUsageInsights(this, params); }
  clearBackendCooldown(backend = '') { return queries.clearBackendCooldown(this, backend); }
  knownProbes() { return queries.knownProbes(this); }
  probeBackends(params = {}) { return queries.probeBackends(this, params); }
  _probeBackends(forceRefresh = false, active) { return queries._probeBackends(this, forceRefresh, active); }
  archiveSession(params) { return queries.archiveSession(this, params); }
  renameSession(params) { return queries.renameSession(this, params); }
  deleteSession(params) { return queries.deleteSession(this, params); }
  clearFinishedSessions(params = {}) { return queries.clearFinishedSessions(this, params); }

  _reserve(operation, params) { return followUps._reserve(this, operation, params); }
  _idempotent(operation, params, execute) { return followUps._idempotent(this, operation, params, execute); }
  // Serialize maintenance with admission. After admission the DB / activeRuns take over.
  async reserveCodexThread(id) {
    if (!id) return () => {};
    const previous = this.codexThreadLocks.get(id);
    const gate = Promise.withResolvers();
    this.codexThreadLocks.set(id, gate.promise);
    if (previous) await previous;
    return () => {
      if (this.codexThreadLocks.get(id) === gate.promise) this.codexThreadLocks.delete(id);
      gate.resolve();
    };
  }

  async busyCodexThreads(exceptRunId) {
    const ids = new Set(await this.db.call('activeCodexThreads'));
    for (const sessionId of this.startingSessionRuns) {
      const session = await this.db.call('getSession', { sessionId });
      if (session?.backend === 'codex' && session.backendSessionId) ids.add(session.backendSessionId);
    }
    // The child has a distinct DB identity, but its in-memory entry also protects the parent.
    for (const [id, run] of this.activeRuns) {
      if (id !== exceptRunId && run.backend === 'codex' && run.backendSessionId) ids.add(run.backendSessionId);
    }
    return ids;
  }

  async restoreForkParent(parent, forkRunId, archive) {
    const id = parent.backendSessionId;
    const release = await this.reserveCodexThread(id);
    try {
      const current = await this.db.call('getSession', { sessionId: parent.sessionId });
      if (current?.backendSessionId !== id || current.latestRunId !== parent.latestRunId) return;
      if ((await this.busyCodexThreads(forkRunId)).has(id)) return;
      await archive();
    } finally { release(); }
  }

  async enqueue(params = {}) { verificationPlan('enqueue', params); return followUps.enqueue(this, params); }
  getQueuedFollowUp(params = {}) { return followUps.getQueuedFollowUp(this, params); }
  async steer(params = {}) { verificationPlan('steer', params); return followUps.steer(this, params); }
  _deliveryResponse(d) { return followUps._deliveryResponse(d); }
  _nativeSteer(target, input, session) { return followUps._nativeSteer(this, target, input, session); }
  _steer(params = {}, target) { return followUps._steer(this, params, target); }
  _interruptSteer(sessionId, activeRunId, queued, commandId) {
    return followUps._interruptSteer(this, sessionId, activeRunId, queued, commandId);
  }
  async cancelQueuedFollowUp(params = {}) { verificationPlan('enqueue_cancel', params); return followUps.cancelQueuedFollowUp(this, params); }
  updateQueuedFollowUp(params = {}) { return followUps.updateQueuedFollowUp(this, params); }
  async retryQueuedFollowUp(params = {}) { verificationPlan('enqueue_resume', params); return followUps.retryQueuedFollowUp(this, params); }
  _scheduleFollowUp(sessionId) { return followUps._scheduleFollowUp(this, sessionId); }
  _dispatchFollowUp(sessionId) { return followUps._dispatchFollowUp(this, sessionId); }
  _uiWakeSource(params, session, ownerKey, fork = false) {
    return followUps._uiWakeSource(this, params, session, ownerKey, fork);
  }
  _armRunWake(runId, params, ownerKey, owner) { return followUps._armRunWake(this, runId, params, ownerKey, owner); }

  async _withQuotaRetry(operation, params, fn) {
    while (true) {
      const qr = await resolveQuotaRetry(this, operation, params);
      if (qr.deduplicated && this.pendingDerivations.has(qr.runId)) {
        await this._waitForDerivation(this.pendingDerivations.get(qr.runId));
        continue;
      }
      if (qr.deduplicated) {
        this.quotaSwitch?.cancel(qr.quotaRetry.sourceRunId);
        return qr.response;
      }
      const sourceRunId = qr.quotaRetry?.sourceRunId || '';
      if (!sourceRunId) {
        return fn(qr.params, null);
      }
      const existingInFlight = this.quotaRetriesInFlight.get(sourceRunId);
      if (existingInFlight) {
        await existingInFlight.promise.catch(() => {});
        continue;
      }
      let resolveLock;
      const lockPromise = new Promise(r => { resolveLock = r; });
      const lockEntry = { digest: qr.quotaRetry.requestDigest, promise: lockPromise, released: false };
      const releaseLock = () => {
        if (lockEntry.released) return;
        lockEntry.released = true;
        if (this.quotaRetriesInFlight.get(sourceRunId) === lockEntry) {
          this.quotaRetriesInFlight.delete(sourceRunId);
        }
        resolveLock();
      };
      this.quotaRetriesInFlight.set(sourceRunId, lockEntry);
      try {
        if (params[CHECK_QUOTA_SWITCH]) qr.quotaRetry.requireLatestPaused = true;
        const reply = await fn(qr.params, releaseLock);
        if (!params[CHECK_QUOTA_SWITCH]) this.quotaSwitch?.cancel(sourceRunId);
        return reply;
      } finally {
        releaseLock();
      }
    }
  }

  computeVerificationFreshness(options) { return computeVerificationFreshness(options); }
  buildVerificationReview(options) { return buildVerificationReview(options); }

  async run(params = {}) {
    if (params.sessionId) validateRoute(params);
    // Object spreads during identity resolution intentionally omit private symbols.
    const reviewModel = params[REVIEW_MODEL];
    const plan = verificationPlan(params.operation === undefined ? 'run' : params.operation, params);
    if (plan) params = { ...params, verifyCommands: plan.commands.map(({ index, ...command }) => command) };
    return this._withQuotaRetry('run', params, (resolvedParams, releaseQuotaRetryLock) =>
      this._idempotent('run', resolvedParams, (key, digest, request) =>
        this._runRequest(request, key, digest, '', '', releaseQuotaRetryLock, reviewModel)
      )
    );
  }

  async _runRequest(params, idempotencyKey, idempotencyRequestDigest, queuedFollowUpRevision = '', queuedFollowUpItemId = '', releaseQuotaRetryLock = null, reviewModel = null) {
    if (this.stopping) {
      const err = new Error('Daemon is shutting down; refusing new subagent run.');
      err.code = 'daemon-stopping';
      throw err;
    }
    const settings = this.settingsStore.get();
    const rawPrompt = typeof params.prompt === 'string' ? params.prompt : '';
    // An expanded prompt can start with indentation or the separator itself.
    const prompt = params[ORIGINAL_TASK] ? rawPrompt : rawPrompt.trim();
    if (!prompt) {
      const err = new Error('prompt must be a non-empty string.');
      err.code = 'invalid-prompt';
      throw err;
    }

    const requestedSessionId = (params.sessionId && String(params.sessionId).trim()) || '';
    const isResume = Boolean(requestedSessionId);
    const derivation = params.worktreeFromSessionId && await worktree.reserveDerivation(this, params,
      makeId(params.backend), params[REQUEST_IDENTITY_SYM]?.ownerKey ?? '');
    let unlock;
    let ownsStarting = false;
    const releaseStarting = () => {
      if (!ownsStarting) return;
      ownsStarting = false;
      unlock?.();
      this.startingSessionRuns.delete(requestedSessionId);
    };
    if (isResume) {
      if (this.worktreeOpsInFlight.has(requestedSessionId)) {
        const err = new Error(`Session "${requestedSessionId}" has a worktree apply/cleanup operation in progress.`);
        err.code = 'worktree-op-in-progress';
        throw err;
      }
      if (this.activeSessionRuns.has(requestedSessionId) || this.startingSessionRuns.has(requestedSessionId)) {
        const err = new Error(`Session "${requestedSessionId}" already has an active run.`);
        err.code = 'session-busy';
        throw err;
      }
      this.startingSessionRuns.add(requestedSessionId);
      ownsStarting = true;
    }

    try {
      if (isResume) {
        const source = params[REQUEST_IDENTITY_SYM]?.sourceSession || await this.db.call('getSession', { sessionId: requestedSessionId });
        if (source?.backend === 'codex') unlock = await this.reserveCodexThread(source.backendSessionId);
      }
      return await this._runInner({
        params, settings, idempotencyKey, idempotencyRequestDigest, prompt, requestedSessionId, isResume, derivation, reviewModel,
        queuedFollowUpRevision, queuedFollowUpItemId, releaseStarting, releaseQuotaRetryLock
      });
    } finally {
      derivation?.release();
      if (ownsStarting) {
        releaseStarting();
      }
      if (isResume && !queuedFollowUpRevision) {
        this._scheduleFollowUp(requestedSessionId);
      }
    }
  }

  async _waitForDerivation(pending) {
    // Bound each caller's wait even if the worker remains offline. Recovery owns the retry loop.
    if (await within(pending.done, 2000) === false)
      throw Object.assign(new Error('正在核对交接结果。'), { code: 'outcome-unknown' });
  }

  _recoverDerivation(pending) {
    const { runId, sessionId, backend, startCtx, settle, bypass } = pending;
    this.pendingDerivations.set(runId, pending);
    // Keep the target reserved until the committed row has an executor or is interrupted.
    this.startingSessionRuns.add(sessionId);
    pending.done = (async () => {
      // A single owner of the saved context retries reads only, never acceptRun or execute.
      for (let wait = 25; ; wait = Math.min(2000, wait * 2)) {
        await delay(wait);
        const saved = await lookupRunAfterAcceptError(this.db, runId);
        if (saved === false) {
          if (this.stopping) return; // Startup reconciliation owns the journal.
          continue;
        }
        if (saved === null) return settle(false);
        if (saved.runId !== runId || saved.sessionId !== sessionId || saved.backend !== backend) return;
        if (saved.status === 'queued' && !saved.pid && !saved.pgid && !this.activeRuns.has(runId)) {
          const target = await this.db.call('getSession', { sessionId }).catch(() => false);
          if (target === false && !this.stopping) continue;
          if (startCtx && target?.latestRunId === runId && target.worktreePath === startCtx.worktreePath &&
              target.worktreeStatus === 'active' && !this.stopping &&
              !this.activeSessionRuns.has(sessionId)) {
            this._commitCooldownBypass(backend, bypass);
            this._syncWakeTransfer({ ...saved.wakeTransfer, response: { runId } });
            this._launchRunAsync({ ...startCtx, turn: saved.turn });
          } else {
            await this.db.call('finalizeRun', { runId, sessionId, status: 'interrupted', expectedStatus: 'queued' });
          }
        }
        return settle(true);
      }
    })().catch(async error => {
      this.logger?.warn?.('derive_recovery_failed', { runId, code: error.code });
      if (!this.activeRuns.has(runId)) await this._writeFinalRun({
        runId, sessionId, expectedStatus: 'queued', status: 'interrupted'
      });
    }).finally(() => {
      this.pendingDerivations.delete(runId);
      this.startingSessionRuns.delete(sessionId);
      this.startingSourceWriters.delete(runId);
    });
  }

  async _acceptRun(payload) {
    try {
      return await this.db.call('acceptRun', payload);
    } catch (err) {
      // Reconcile a lost reply exactly once. Only confirmed absence permits cleanup.
      const { run, session, worktree } = payload;
      const saved = await lookupRunAfterAcceptError(this.db, run.runId);
      if (saved === null && worktree) {
        await this.worktrees.cleanupWorktree(worktree, { force: true, skipHashCheck: true }).catch(() => {});
      }
      if (this.stopping || saved?.runId !== run.runId || saved.sessionId !== session.sessionId ||
          saved.backend !== session.backend || saved.status !== 'queued' || saved.pid || saved.pgid) throw err;
      return { ...saved.wakeTransfer, resumeQuotaFromRunId: payload.resumeQuotaFromRunId, response: {
        ...readIsolation(saved),
        runId: saved.runId, sessionId: saved.sessionId, backend: saved.backend, turn: saved.turn,
        status: saved.status, effectivePermission: saved.permission,
        ...(session.worktreePath && { worktreePath: session.worktreePath }),
        ...(saved.clampedFrom && { clampedFrom: saved.clampedFrom }),
        ...(saved.overridden && { overridden: saved.overridden })
      } };
    }
  }

  async _runInner({ params, derivation, reviewModel, settings, idempotencyKey, idempotencyRequestDigest, prompt, requestedSessionId, isResume, queuedFollowUpRevision, queuedFollowUpItemId, releaseStarting = null, releaseQuotaRetryLock = null }) {
    const identity = params[REQUEST_IDENTITY_SYM] || null;
    const source = derivation && await derivation.load();
    if (source) {
      params = { ...params, cwd: params.cwd || source.session.cwd, [MEMORY_SOURCE]: source.session };
      settings = this.settingsStore.get();
    }
    let existingSession = null;
    if (isResume) {
      existingSession = identity?.sourceSession || await this.db.call('getSession', { sessionId: requestedSessionId, includeOwnerKey: true });
    }
    const {
      backend, effectiveAllowWebSearch, bypass,
      autoPath, rawCwd, permRes, willUseWorktree, model, effort, overridden
    } = prepareRun(this, { params, settings, reviewModel, requestedSessionId, isResume, existingSession, sourceRun: source?.run });

    const sessionId = isResume ? existingSession.sessionId : derivation?.sessionId ?? makeId(backend === 'gemini-desktop' ? 'gd' : backend);
    const runId = makeId('run');

    // Host-verified conversation ownership via PreToolUse hook (for native wakeup)
    const claimCwd = isResume
      ? (typeof params.cwd === 'string' && params.cwd.trim() ? resolve(params.cwd.trim()) : '')
      : rawCwd;
    const ownerKey = identity ? identity.ownerKey : (isResume ? sessionOwnerKey(existingSession) : params.ownerKey || '');
    const trustedUi = params.trustedUiWake === true && !ownerKey && params.notifyOnComplete === true;
    const { owner, retryLink } = trustedUi || params.retryOfSessionId || params.retryOfRunId
      ? await this._uiWakeSource(params, existingSession, ownerKey) : {};
    const verifiedOwner = trustedUi ? owner
      : identity ? identity.verifiedOwner
      : this.wakeupManager && !queuedFollowUpRevision && !params.noNativeWake && !ownerKey
      ? this.wakeupManager.resolveVerifiedOwner({
          toolName: 'subagent_run',
          prompt,
          cwd: claimCwd,
          sessionId: isResume ? sessionId : ''
        })
      : { verified: false, conversationId: '' };
    const effectiveConvId = isResume ? existingSession.conversationId
      : newConversationId(
          ownerKey,
          verifiedOwner,
          trustedUi || params.retryOfSessionId ? owner.conversationId : (identity?.conversationId || params.conversationId),
          params._verifiedAttribution,
          params._inheritedOwner || null
        );

    let accept;
    // Reserve the directory while Git creates it, before acceptRun publishes its row.
    const addedStarting = !isResume && params.worktree && !this.startingSessionRuns.has(sessionId);
    if (addedStarting) this.startingSessionRuns.add(sessionId);
    try {
      let worktreeRecord = null;
      let effectiveCwd = isResume ? existingSession.effectiveCwd : rawCwd;
      if (!isResume && params.worktree && !derivation) {
        worktreeRecord = await this.worktrees.createWorktree({
          sessionId,
          backend,
          sourceCwd: rawCwd,
          worktreeBase: params.worktreeBase || null,
          includeUntracked: params.includeUntracked || [],
          copyDependencies: settings?.worktree?.copyDependencies || []
        });
        effectiveCwd = worktreeRecord.effectiveCwd;
      }

      // Keep sessions.backend_session_id empty on Turn 1 until the backend confirms real session
      // initialization via onBackendSessionId (for Claude, pass a proposed UUID only in launch ctx
      // when non-ephemeral so unestablished or ephemeral Turn 1 runs never look resumable in SQLite).
      const persistedBackendSessionId = isResume ? existingSession.backendSessionId : '';
      const launchBackendSessionId = isResume
        ? (backend === 'agy' ? persistedBackendSessionId.trim() : persistedBackendSessionId)
        : (backend === 'claude' && params.ephemeral !== true ? randomUUID() : '');

      let startCtx;
      const acceptPrepared = async (record, origin) => {
        worktreeRecord = record;
        if (record) effectiveCwd = record.effectiveCwd;
        // Freeze full prompt-cache-sensitive startFingerprint on new session & lock on resume!
        const platformCfg = settings.platforms[backend] || {};
        const backendAdapter = this.backends[backend];
        const ephemeral = !isResume && (params.ephemeral === true || (backend === 'codex' && platformCfg.historyMode === 'ephemeral'));
        const startFingerprint = isResume
          ? { ...existingSession.startFingerprint }
          : {
              ...(() => {
                if (typeof backendAdapter.buildFingerprintExtras !== 'function') return {};
                try { return backendAdapter.buildFingerprintExtras({ settings, effectiveCwd }) || {}; }
                catch { return {}; }
              })(),
              explicitCacheTtl: Boolean(params.cacheTtl),
              backend,
              model,
              effort,
              permission: permRes.effectivePermission,
              allowWebSearch: effectiveAllowWebSearch,
              systemPrompt: params.systemPrompt || '',
              mcpProfile: params.mcpProfile || platformCfg.mcpProfile || 'minimal',
              cacheTtl: params.cacheTtl || platformCfg.cacheTtl || 'native-1h',
              excludeDynamicSystemPrompt: platformCfg.excludeDynamicSystemPrompt !== false,
              strictSeatbelt: Boolean(platformCfg.strictSeatbelt),
              autoCompactWindow: platformCfg.autoCompactWindow || 500_000,
              ...(backend === 'agy' ? { agyBin: platformCfg.bin || '', transport: platformCfg.transport || 'stream-json' } : {}),
              ...(backend === 'codex' ? { transport: resolveCodexTransport({ settings }) } : {}),
              cwd: rawCwd,
              effectiveCwd,
              worktreePath: worktreeRecord?.worktreePath || '',
              worktreeBase: willUseWorktree ? (params.worktreeBase || worktreeRecord?.baseMode || '') : '',
              includeUntracked: Array.isArray(params.includeUntracked)
                ? params.includeUntracked.filter(p => typeof p === 'string' && p.trim())
                : [],
              ephemeral,
              oneShot: Boolean(params.oneShot),
              hasImages: Array.isArray(params.images) && params.images.length > 0,
              backendIdDeferred: true,
              createdAt: new Date().toISOString()
            };

        const priorTotals = isResume
          ? await this.db.call('getSessionPriorUsageTotals', { sessionId })
          : { inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: 0 };
        if (isResume && backend === 'claude' && startFingerprint?.forkCostBaseUsd) {
          priorTotals.costUsd += startFingerprint.forkCostBaseUsd;
        }

        // Leave title empty on resume unless the caller explicitly overrides it.
        const redactedPrompt = redactText(params[ORIGINAL_TASK] ?? prompt);
        const title = isResume
          ? (typeof params.title === 'string' ? params.title.trim() : '')
          : (params.title || params.role || redactedPrompt.slice(0, 80));
        const sourceRepo = await this._reserveSourceWriter(runId, effectiveCwd, willUseWorktree, backend,
          permRes.effectivePermission, queuedFollowUpRevision ? sessionId : '', {
            sessionId,
            ownerKey,
            worktreePath: worktreeRecord?.worktreePath || existingSession?.worktreePath || ''
          });
        const writerMeta = this.startingSourceWriters.get(runId);
        const canonicalKey = writerMeta?.canonicalKey || '';
        const plan = verificationPlan('run', params);
        const launchEffectiveCwd = writerMeta?.effectiveCwd || effectiveCwd;
        Object.assign(startFingerprint, resolveIsolation({
          backend, session: existingSession, source: params[MEMORY_SOURCE], isolateMemory: params.isolateMemory, autoPath,
          paths: [params.cwd, rawCwd, effectiveCwd, launchEffectiveCwd, record?.sourceCwd, record?.worktreePath]
        }));
        const payload = {
          origin,
          lineage: params[HANDOFF_LINEAGE],
          session: {
            sessionId,
            backend,
            role: params.role || existingSession?.role || '',
            title,
            conversationId: effectiveConvId,
            ownerKey,
            cwd: rawCwd,
            effectiveCwd: launchEffectiveCwd,
            model,
            effort,
            permission: permRes.effectivePermission,
            backendSessionId: persistedBackendSessionId,
            startFingerprint,
            worktreePath: worktreeRecord?.worktreePath || existingSession?.worktreePath || ''
          },
          run: {
            runId,
            ...(plan && { verificationPlan: plan.commands }),
            turn: isResume ? existingSession.turnCount + 1 : 1,
            status: 'queued',
            promptSummary: redactedPrompt.slice(0, 500),
            ...(params[ORIGINAL_TASK] && { separateSummary: true }),
            ...(params.instructions !== undefined && { composition: {
              templateId: params.templateId, instructions: params.instructions, prompt: params[ORIGINAL_TASK]
            } }),
            promptFull: prompt,
            permission: permRes.effectivePermission,
            clampedFrom: permRes.clampedFrom,
            overridden,
            hasImages: Array.isArray(params.images) && params.images.length > 0,
            settingsVersion: settings.version
          },
          idempotencyKey,
          idempotencyOperation: 'run',
          idempotencyRequestDigest,
          queuedFollowUpRevision, queuedFollowUpItemId,
          ...retryLink,
          resumeQuotaFromRunId: isResume && !ownerKey && verifiedOwner?.verified === true
            && verifiedOwner.conversationId === existingSession.conversationId
            && this.wakeupManager?.isQuotaBuffered?.(existingSession.latestRunId)
            ? existingSession.latestRunId : '',
          quotaRetry: params._quotaRetry || null,
          worktree: worktreeRecord,
          isResume
        };
        startCtx = {
          ...(origin && { targetInitialSnapshotHash: origin.targetInitialSnapshotHash,
            targetManifestHash: worktreeRecord.targetManifestHash }),
          verificationPlan: plan,
          sessionId,
          runId,
          turn: payload.run.turn,
          isResume,
          backend,
          ownerKey,
          hostKind: ownerKey || 'antigravity',
          conversationId: effectiveConvId || '',
          prompt,
          systemPrompt: startFingerprint.systemPrompt || '',
          role: params.role || existingSession?.role || '',
          title: title || existingSession?.title,
          cwd: rawCwd,
          effectiveCwd: launchEffectiveCwd,
          canonicalKey,
          reservedCanonicalKey: worktree.isWritablePermission(permRes.effectivePermission) ? canonicalKey : '',
          worktreePath: worktreeRecord?.worktreePath || existingSession?.worktreePath || '',
          sourceRepo,
          model,
          effort,
          permission: permRes.effectivePermission,
          backendSessionId: launchBackendSessionId,
          startFingerprint,
          priorTotals,
          oneShot: Boolean(params.oneShot),
          ephemeral,
          allowWebSearch: effectiveAllowWebSearch,
          images: Array.isArray(params.images) ? params.images : [],
          cacheTtl: startFingerprint.cacheTtl || 'native-1h',
          mcpProfile: startFingerprint.mcpProfile || 'minimal',
          settings
        };
        params[CHECK_QUOTA_SWITCH]?.();
        return derivation ? this.db.call('acceptRun', payload) : this._acceptRun(payload);
      };
      if (derivation) {
        try {
          ({ accept } = await derivation.derive({ runId, backend, sourceRecord: source.session.worktree,
            sealedEvidence: source.sealedEvidence, sourceCwd: rawCwd,
            copyDependencies: settings?.worktree?.copyDependencies || [] }, acceptPrepared, () => !!startCtx));
        } catch (error) {
          if (error.settleDerivation) {
            derivation.release();
            this._recoverDerivation({ runId, sessionId, backend, startCtx, idempotencyKey, bypass,
              settle: error.settleDerivation });
          }
          throw error;
        }
      } else {
        try { accept = await acceptPrepared(worktreeRecord); }
        catch (error) {
          // The user took the automatic start back while the worktree was being made.
          if (params[CHECK_QUOTA_SWITCH] && worktreeRecord) await this.worktrees.cleanupWorktree(worktreeRecord, { force: true, skipHashCheck: true }).catch(() => {});
          throw error;
        }
      }

      if (accept.deduplicated) {
        // Clean up speculative worktree if another concurrent request won the idempotencyKey
        if (worktreeRecord && !derivation) {
          await this.worktrees.cleanupWorktree(worktreeRecord, { force: true, skipHashCheck: true }).catch(() => {});
        }
        params[onRequestAccepted]?.(accept.response);
        releaseQuotaRetryLock?.();
        derivation?.release();
        return await followUps.replayAcceptedRequest(this, 'run', params, accept.response, identity);
      }

      const assignedTurn = accept.response.turn;

      // Clear cooldown ONLY after DB acceptRun commits cleanly, scoped to the cooldown snapshot seen when invoked.
      this._commitCooldownBypass(backend, bypass);

      this._syncWakeTransfer(accept);
      params[releaseReservation]?.();
      const launchReady = this._launchRunAsync({ ...startCtx, turn: assignedTurn });
      // Synchronously release startingSessionRuns after activeSessionRuns + activeRuns are registered
      // so a blocking wait(waitMs > 0) does not deadlock queued follow-ups or next-turn dispatches.
      releaseStarting?.();
      // Immediate quota retries used to reach execute before a concurrent retry could replay.
      // Keep that ordering across the new asynchronous workspace scan, without waiting for a slot.
      if (releaseQuotaRetryLock) await launchReady;
      params[onRequestAccepted]?.(accept.response);
      releaseQuotaRetryLock?.();
    } finally {
      if (addedStarting) this.startingSessionRuns.delete(sessionId);
      derivation?.release();
      if (!this.pendingDerivations.has(runId)) this.startingSourceWriters.delete(runId);
    }

    // Arm auto-single native wakeup if running async / notifyOnComplete !== false
    const waitMs = Math.min(LIMITS.DEFAULT_HOST_WAIT_CAP_MS, Math.max(0, Number(params.waitMs) || 0));
    if (waitMs > 0) {
      const waitRes = await this.wait({
        runIds: [runId],
        mode: 'all',
        waitMs,
        maxChars: params.maxChars || 16_384,
        waitId: params.waitId || makeId('wait'),
        isCancelled: params.isCancelled || null,
        onProgress: params.onProgress || null,
        ownerKey,
        noNativeWake: params.noNativeWake,
        notifyOnComplete: params.notifyOnComplete !== false,
        _verifiedOwner: verifiedOwner
      });
      return {
        ...accept.response,
        waitResult: waitRes
      };
    }

    const wakeInfo = await this._armRunWake(runId, params, ownerKey, verifiedOwner);
    return { ...accept.response, ...wakeInfo };
  }

  async fork(params = {}) {
    verificationPlan('fork', params);
    return this._withQuotaRetry('fork', params, (resolvedParams, releaseQuotaRetryLock) =>
      this._idempotent('fork', resolvedParams, (key, digest, request) =>
        this._forkRequest(request, key, digest, releaseQuotaRetryLock)
      )
    );
  }

  async _forkRequest(params, idempotencyKey, idempotencyRequestDigest, releaseQuotaRetryLock = null) {
    if (this.stopping) {
      const err = new Error('Daemon is shutting down; refusing new subagent fork.');
      err.code = 'daemon-stopping';
      throw err;
    }
    const parentSessionId = String(params.sessionId || '').trim();
    const prompt = String(params.prompt || '').trim();
    if (!parentSessionId || !prompt) {
      const err = new Error('Both sessionId and prompt are required for subagent_fork.');
      err.code = 'invalid-fork-args';
      throw err;
    }

    const identity = params[REQUEST_IDENTITY_SYM] || null;
    const parent = identity?.sourceSession || await this.db.call('getSession', { sessionId: parentSessionId, includeOwnerKey: true });
    const { settings, bypass } = prepareFork(this, params, parentSessionId, parent);
    const release = parent.backend === 'codex' ? await this.reserveCodexThread(parent.backendSessionId) : null;
    try {
      return await this._launchFork({ params, prompt, parent, parentSessionId, identity, settings, bypass,
        idempotencyKey, idempotencyRequestDigest, releaseQuotaRetryLock });
    } finally { release?.(); }
  }

  async _launchFork({ params, prompt, parent, parentSessionId, identity, settings, bypass,
    idempotencyKey, idempotencyRequestDigest, releaseQuotaRetryLock }) {
    const newSessionId = makeId(`${parent.backend}_fork`);
    const runId = makeId('run');
    const fp = parent.startFingerprint || {};
    const permRes = resolveEffectivePermission({
      backend: parent.backend,
      requested: params.permission || parent.permission,
      settings
    });
    if (parent.backend === 'agy') {
      const trans = checkResumePermissionTransition({ backend: 'agy',
        previousPermission: parent.permission, nextPermission: permRes.effectivePermission });
      if (!trans.allowed) throw Object.assign(new Error(trans.message), { code: trans.code });
    }
    const effectiveAllowWebSearch = typeof params.allowWebSearch === 'boolean'
      ? params.allowWebSearch
      : (permRes.effectivePermission === 'read-only' ? Boolean(fp.allowWebSearch) : false);
    assertWebSearchPolicy(parent.backend, permRes.effectivePermission, effectiveAllowWebSearch);
    // usage_metrics stores deltas, while Claude restores the entire lineage on fork.
    const forkCostBaseUsd = parent.backend === 'claude'
      ? (fp.forkCostBaseUsd || 0) + (await this.db.call('getSessionPriorUsageTotals', { sessionId: parentSessionId })).costUsd
      : 0;
    const forkEphemeral = parent.backend === 'codex' && settings.platforms.codex.historyMode === 'ephemeral';
    const forkFingerprint = {
      ...fp,
      model: parent.model ?? fp.model ?? '',
      effort: parent.effort ?? fp.effort ?? '',
      forkedFrom: parentSessionId,
      ...(parent.backend === 'claude' && { forkCostBaseUsd }),
      // Fork Turn 1 runs with its own clean execution attributes rather than inheriting parent Turn-1 flags.
      hasImages: false,
      backendIdDeferred: true,
      ephemeral: forkEphemeral,
      oneShot: false,
      permission: permRes.effectivePermission,
      allowWebSearch: effectiveAllowWebSearch
    };

    const ownerKey = identity ? identity.ownerKey : sessionOwnerKey(parent);
    const trustedUi = params.trustedUiWake === true && !ownerKey && params.notifyOnComplete === true;
    const { owner, retryLink } = trustedUi || params.retryOfSessionId || params.retryOfRunId
      ? await this._uiWakeSource(params, parent, ownerKey, true) : {};
    const verifiedOwner = trustedUi ? owner
      : identity ? identity.verifiedOwner
      : this.wakeupManager && !params.noNativeWake && !ownerKey
      ? this.wakeupManager.resolveVerifiedOwner({ toolName: 'subagent_fork', prompt, sessionId: parentSessionId })
      : { verified: false, conversationId: '' };
    const effectiveConvId = newConversationId(
      ownerKey,
      verifiedOwner,
      trustedUi ? owner.conversationId : (identity?.conversationId || params.conversationId || parent.conversationId),
      params._verifiedAttribution,
      params._inheritedOwner || null
    );

    const redactedForkPrompt = redactText(prompt);
    const title = params.title || `Fork: ${parent.title || parent.sessionId}`;
    const sourceRepo = await this._reserveSourceWriter(runId, parent.effectiveCwd || parent.cwd, false, parent.backend, permRes.effectivePermission, '', {
      sessionId: newSessionId,
      ownerKey,
      worktreePath: ''
    });
    const forkWriterMeta = this.startingSourceWriters.get(runId);
    const canonicalKey = forkWriterMeta?.canonicalKey || '';
    const forkEffectiveCwd = forkWriterMeta?.effectiveCwd || parent.effectiveCwd;
    let accept;
    try {
      Object.assign(forkFingerprint, resolveIsolation({ session: parent, source: params[MEMORY_SOURCE], fork: true, paths: [forkEffectiveCwd] }));
      params[CHECK_QUOTA_SWITCH]?.();
      accept = await this._acceptRun({
        session: {
          sessionId: newSessionId,
          backend: parent.backend,
          role: params.role || parent.role || '',
          title,
          conversationId: effectiveConvId,
          ownerKey,
          cwd: parent.cwd,
          effectiveCwd: forkEffectiveCwd,
          model: parent.model ?? fp.model ?? '',
          effort: parent.effort ?? fp.effort ?? '',
          permission: permRes.effectivePermission,
          backendSessionId: '',
          startFingerprint: forkFingerprint,
          worktreePath: ''
        },
        run: {
          runId,
          turn: 1,
          status: 'queued',
          promptSummary: redactedForkPrompt.slice(0, 500),
          promptFull: prompt,
          permission: permRes.effectivePermission,
          clampedFrom: permRes.clampedFrom,
          overridden: null,
          settingsVersion: settings.version
        },
        idempotencyKey,
        idempotencyOperation: 'fork',
        idempotencyRequestDigest,
        ...retryLink,
        quotaRetry: params._quotaRetry || null,
        forkParentSessionId: parentSessionId
      });

      if (accept.deduplicated) {
        params[onRequestAccepted]?.(accept.response);
        releaseQuotaRetryLock?.();
        return await followUps.replayAcceptedRequest(this, 'fork', params, accept.response, identity);
      }

      this._commitCooldownBypass(parent.backend, bypass);

      this._syncWakeTransfer(accept);
      params[releaseReservation]?.();
      this._launchRunAsync({
        sessionId: newSessionId,
        runId,
        turn: 1,
        isResume: false,
        isFork: true,
        forkFromBackendSessionId: parent.backendSessionId,
        ...(parent.backend === 'codex' && {
          restoreForkParent: archive => this.restoreForkParent(parent, runId, archive)
        }),
        backend: parent.backend,
        ownerKey,
        hostKind: ownerKey || 'antigravity',
        conversationId: effectiveConvId || '',
        prompt,
        systemPrompt: fp.systemPrompt || '',
        role: params.role || parent.role || '',
        title,
        cwd: parent.cwd,
        effectiveCwd: forkEffectiveCwd,
        canonicalKey,
        reservedCanonicalKey: worktree.isWritablePermission(permRes.effectivePermission) ? canonicalKey : '',
        worktreePath: '',
        sourceRepo,
        model: parent.model ?? fp.model ?? '',
        effort: parent.effort ?? fp.effort ?? '',
        permission: permRes.effectivePermission,
        backendSessionId: '',
        startFingerprint: forkFingerprint,
        priorTotals: { inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: forkCostBaseUsd },
        oneShot: false,
        ephemeral: forkEphemeral,
        allowWebSearch: effectiveAllowWebSearch,
        images: [],
        cacheTtl: fp.cacheTtl || 'native-1h',
        mcpProfile: fp.mcpProfile || 'minimal',
        settings
      });
      params[onRequestAccepted]?.(accept.response);
      releaseQuotaRetryLock?.();

    } finally {
      this.startingSourceWriters.delete(runId);
    }

    const wakeInfo = await this._armRunWake(runId, params, ownerKey, verifiedOwner);
    return { ...accept.response, ...wakeInfo };
  }

  _launchRunAsync({ verificationPlan: plan, ...ctx }) {
    const abortController = new AbortController();
    const runEntry = {
      notice: {
        sessionId: ctx.sessionId,
        title: ctx.title,
        role: ctx.role,
        backend: ctx.backend,
        hostKind: ctx.hostKind || 'antigravity',
        conversationId: ctx.conversationId || ''
      },
      runId: ctx.runId,
      sessionId: ctx.sessionId,
      backend: ctx.backend,
      ownerKey: ctx.ownerKey || '',
      cwd: ctx.cwd,
      effectiveCwd: ctx.effectiveCwd,
      canonicalKey: ctx.canonicalKey || '',
      worktreePath: ctx.worktreePath || '',
      sourceRepo: ctx.sourceRepo,
      permission: ctx.permission || 'workspace-exec',
      abortController,
      abortFn: null,
      compactCount: 0,
      backendSessionId: ctx.forkFromBackendSessionId || ctx.backendSessionId,
      nativeCapable: ctx.backend === 'codex' && resolveCodexTransport(ctx) === 'app-server',
      startedAtMs: 0,
      accountFp: '',
      accountVerified: true,
      quotaModel: quotaModel(ctx.backend, ctx.model),
      status: 'queued'
    };
    this.quotaSwitch?.clearSession(ctx.sessionId);
    this.activeSessionRuns.set(ctx.sessionId, ctx.runId);
    this.activeRuns.set(ctx.runId, runEntry);
    this.eventBus.notifyRunStatus(ctx.runId, 'queued', ctx.sessionId);

    const handoff = handoffLifecycle(this, ctx);
    const ready = Promise.withResolvers();
    const heldBefore = this.heldSlots;
    const runPromise = (async () => {
      let result, workspace, launched = false;
      const toolsSeen = new Set();
      try {
        this.eventBus.emitStatusLine(ctx.runId, '等待并发槽位…', 'queued');
        runEntry.slotAcquired = await this.acquireSlot(abortController.signal, ctx.backend);
        if (this.stopping || abortController.signal.aborted) {
          throw Object.assign(new Error('Run aborted before launch.'), { code: 'aborted' });
        }
        assertLiveLaunchPolicy(ctx, this.settingsStore.get());
        const assertNotQuotaBlocked = () => {
          const activeCooldown = this.quotaGuard.getActive(ctx.backend, Date.now(), runEntry.quotaModel);
          if (!activeCooldown) return;
          // Commit consumed the one-shot bypass. Every active cooldown now blocks,
          // including one restored by switching accounts while this run queued.
          this.logger?.warn('quota_queued_run_blocked', {
            backend: ctx.backend,
            runId: ctx.runId,
            sessionId: ctx.sessionId,
            resetLabel: activeCooldown.resetLabel
          });
          throw Object.assign(
            new Error(activeCooldown.model ? geminiLimitText(activeCooldown)
              : `${ctx.backend} 已进入限额冷却（预计 ${activeCooldown.resetLabel} 恢复），排队任务已暂停，请切号后点击「已切号 · 恢复并重试」。`),
            {
              code: 'backend-quota-cooldown',
              retryAfterMs: activeCooldown.remainingMs,
              resetAtMs: activeCooldown.resetAtMs,
              resetLabel: activeCooldown.resetLabel,
              backend: ctx.backend
            }
          );
        };
        if (ctx.backend === 'codex' && this.codexQuotaSync) {
          await this.codexQuotaSync.cancelProbeForRun();
          assertRunNotAborted(abortController.signal);
        }
        this.checkBackendAccount(ctx.backend, { force: true, reason: 'dispatch' });
        assertNotQuotaBlocked();

        runEntry.startedAtMs = Date.now();
        runEntry.status = 'running';
        for (const attempt of [1, 2]) {
          try {
            await this.db.call('recordProcessLaunch', {
              runId: ctx.runId, pid: null, pgid: null, procStartTime: '', status: 'running'
            });
            break;
          } catch (err) {
            this.logger?.warn('process_launch_record_failed', { runId: ctx.runId, attempt, code: err?.code || 'db-error' });
            if (attempt === 2) throw err;
            await delay(50);
            assertRunNotAborted(abortController.signal);
          }
        }
        assertRunNotAborted(abortController.signal);
        // Only a run admitted to a slot may open Settings. Recheck the account after the wait.
        const desktopSync = ctx.backend === 'gemini-desktop' && this.quotaSyncs[ctx.backend];
        if (desktopSync) {
          await within(desktopSync.requestProbe({ reason: 'before-run' }), GEMINI_QUOTA_TIMEOUT_MS).catch(() => {});
          assertRunNotAborted(abortController.signal);
        }
        // Bind reports to the same live reading as the final cooldown decision.
        const reading = this.checkBackendAccount(ctx.backend, { force: true, reason: 'launch' });
        runEntry.accountFp = reading
          ? (reading.state === 'known' ? (reading.fp || '') : '')
          : this.quotaGuard.currentAccountFp(ctx.backend);
        runEntry.accountVerified = reading ? reading.state === 'known' : true;
        assertNotQuotaBlocked();
        if (ctx.turn > 1) {
          const prior = await this.db.call('getCompactionBaseline', { sessionId: ctx.sessionId });
          runEntry.sessionCompactCount = prior.count;
          runEntry.priorCompactUuids = new Set(prior.uuids);
        } else {
          runEntry.sessionCompactCount = 0;
        }
        const publishUsage = () => this.eventBus.emit(ctx.runId, {
          itemId: 'usage_summary', type: 'usage_update', status: 'ok',
          payload: { ...runEntry.usage, compactCount: runEntry.sessionCompactCount }
        });
        await handoff.start();
        assertRunNotAborted(abortController.signal);
        assertNotQuotaBlocked();
        const liveSettings = this.settingsStore.get();
        assertLiveLaunchPolicy(ctx, liveSettings);
        if (ctx.reservedCanonicalKey && worktree.isWritablePermission(ctx.permission)) {
          let liveIdentity;
          try {
            liveIdentity = worktree.canonicalizeCwdIdentity(ctx.effectiveCwd);
          } catch {
            throw Object.assign(new Error('排队期间工作目录不可访问或已失效，已拒绝启动。'), {
              code: 'cwd-changed-during-queue'
            });
          }
          if (liveIdentity.canonicalKey !== ctx.reservedCanonicalKey) {
            throw Object.assign(new Error('排队期间工作目录身份已发生变化，已拒绝启动以防并发写冲突。'), {
              code: 'cwd-changed-during-queue'
            });
          }
        }
        this.eventBus.notifyRunStatus(ctx.runId, 'running', ctx.sessionId);
        this.eventBus.emitStatusLine(ctx.runId, `正在启动 ${ctx.backend}…`, 'running');

        const adapter = this.backends[ctx.backend];
        const promoteRoute = ctx.isResume && ['codex', 'claude'].includes(ctx.backend);
        let routeConfirmed = false;
        if (plan) workspace = captureWorkspaceIdentity(ctx.effectiveCwd);
        const taskPrompt = promptWithImages(ctx);
        ready.resolve();
        launched = true;
        result = await adapter.execute({
          ...ctx,
          prompt: taskPrompt,
          settings: liveSettings,
          onRateLimits: (raw, source) => {
            this.quotaGuard.recordRateLimits(ctx.backend, raw, {
              source,
              accountFp: runEntry.accountFp,
              accountVerified: runEntry.accountVerified
            });
          },
          desktopNotificationsManaged: Boolean(this.desktopNotifier),
          paths: this.paths,
          signal: abortController.signal,
          modelWindows: this.modelWindows,
          listUnknownSteers: () => this.db.call('listUnknownSteers', { sessionId: ctx.sessionId }),
          onSteerEvidence: async ({ commandId, turnId }) => {
            const result = await this.db.call('confirmSteerEvidence', { sessionId: ctx.sessionId, commandId, turnId });
            if (result) {
              if (result.activeRun && result.delivery) this.eventBus.emitSteer(result.delivery);
              this.eventBus.notifyFollowUpChange(ctx.sessionId);
            }
          },
          registerSteerHandler: handle => {
            if (runEntry.executionPhase || !handle?.turnId || typeof handle.steer !== 'function' || runEntry.settling ||
                abortController.signal.aborted || this.activeRuns.get(ctx.runId) !== runEntry) return () => {};
            runEntry.nativeCapable = true;
            runEntry.steerHandle = handle;
            return () => { if (runEntry.steerHandle === handle) runEntry.steerHandle = null; };
          },
          registerAbortHandler: fn => {
            if (runEntry.executionPhase) return;
            runEntry.abortFn = fn;
            if (abortController.signal.aborted) void this._requestCancellation(ctx.runId, runEntry);
          },
          onIsolatedSlotReclaimed: () => {
            if (runEntry.executionPhase) return;
            runEntry.cleanupConfirmed = true;
            this.reclaimIsolatedSlot(ctx.runId);
          },
          onProcessLaunched: async ({ pid, pgid, procStartTime }) => {
            if (runEntry.executionPhase) return;
            runEntry.pid = pid || 0;
            runEntry.pgid = pgid || pid || 0;
            const startUs = pid && kernelProcessInfo(pid)?.startUs;
            const st = Number.isSafeInteger(startUs) && startUs > 0 ? `us:${startUs}`
              : procStartTime || (pid ? await readProcessStartTime(pid) : '');
            await this.db.call('recordProcessLaunch', {
              runId: ctx.runId,
              pid,
              pgid: pgid || pid,
              procStartTime: st,
              status: 'running'
            });
          },
          onBackendSessionId: async (newBackendId, observedModel) => {
            if (ctx.isFork && ctx.forkFromBackendSessionId && newBackendId === ctx.forkFromBackendSessionId) {
              throw Object.assign(new Error('Fork returned identical backend session ID as parent; refusing to overwrite parent.'), { code: 'fork-id-collision' });
            }
            if (ctx.isResume && !ctx.isFork && ctx.backendSessionId && newBackendId && newBackendId !== ctx.backendSessionId) {
              throw Object.assign(
                new Error(`Backend returned mismatched session ID during resume (expected ${ctx.backendSessionId}, got ${newBackendId}).`),
                { code: 'backend-session-id-mismatch' }
              );
            }
            await this.db.call('updateSessionBackendId', {
              expectedRunId: ctx.runId,
              sessionId: ctx.sessionId,
              backendSessionId: newBackendId,
              model: observedModel || (promoteRoute ? ctx.model : ''),
              effort: promoteRoute ? ctx.effort : undefined,
              freezeModel: ctx.backend === 'agy' && ctx.turn === 1
            });
            routeConfirmed = true;
          },
          onEvent: ev => {
            if (isCompactBoundary(ev)) {
              runEntry.compactIds ??= new Set();
              if (runEntry.compactIds.has(ev.itemId)) return;
              runEntry.compactIds.add(ev.itemId);
              runEntry.compactCount = runEntry.compactIds.size;
              this.eventBus.emit(ctx.runId, ev);
              if (!runEntry.priorCompactUuids?.has(ev.itemId)) {
                runEntry.sessionCompactCount++;
                publishUsage();
              }
              return;
            }
            if (ev?.type === 'tool_call' || ev?.type === 'tool_call_update') {
              if (ev.payload?.name) toolsSeen.add(ev.payload.name);
            }
            this.eventBus.emit(ctx.runId, ev);
          },
          onStatusLine: (text, phase = 'running') => {
            if (phase === 'compacting' && (abortController.signal.aborted || runEntry.settling || runEntry.finalized)) return;
            runEntry.compacting = phase === 'compacting';
            const line = ctx.backend === 'codex' && phase === 'error' ? redactCodexDiagnostic(text) : text;
            this.eventBus.emitStatusLine(ctx.runId, line, phase);
            this.desktopNotifier?.notify({ ...runEntry.notice, runId: ctx.runId, status: phase });
          },
          onUsage: async usage => {
            await this.db.call('upsertUsage', {
              runId: ctx.runId,
              sessionId: ctx.sessionId,
              backend: ctx.backend,
              ...usage
            });
            runEntry.usage = usage;
            publishUsage();
          }
        });
        // Some transports only acknowledge the resume by returning the completed turn.
        const newGeminiModel = ctx.isResume && ctx.backend === 'gemini-desktop' && runEntry.quotaModel;
        if ((promoteRoute || newGeminiModel) && !routeConfirmed && result?.status === 'completed') {
          await this.db.call('updateSessionBackendId', {
            sessionId: ctx.sessionId, expectedRunId: ctx.runId, backendSessionId: ctx.backendSessionId,
            model: ctx.model, effort: promoteRoute ? ctx.effort : undefined
          });
        }
      } catch (err) {
        const aborted = abortController.signal.aborted || ['aborted', 'ABORT_ERR'].includes(err?.code);
        const authRequired = err?.authRequired || err?.code === 'auth-required' || /-auth-required$/i.test(String(err?.code || ''));
        let status = authRequired ? 'auth_required' : 'failed';
        if (err?.cancelUnconfirmed) status = 'cancel_unconfirmed';
        else if (aborted) status = 'interrupted';
        else if (err?.code === 'backend-quota-cooldown') status = 'paused_quota';
        result = {
          quotaInfo: err?.quotaInfo,
          status,
          errorCode: err?.code || (aborted ? 'aborted' : status === 'auth_required' ? 'auth-required' : 'backend-error'),
          errorMessage: err?.message || String(err)
        };
      }

      ready.resolve();
      // Adapter callbacks are no longer live during E capture. Await an in-flight cancellation
      // before trusting an exit, and never signal a stale backend process during the scan.
      runEntry.abortFn = null;
      runEntry.steerHandle = null;
      const cancelled = runEntry.abortPromise && await runEntry.abortPromise;
      const beforeSnapshot = launched && result?.status !== 'cancel_unconfirmed' && cancelled?.status !== 'cancel_unconfirmed'
        ? await handoff.agentEnd() : undefined;
      if (plan && result && !result.status) result = { ...result, status: 'completed' };
      if (plan && result?.status === 'completed' && !runEntry.abortPromise) {
        enterVerification(runEntry);
        if (runEntry.steerPending) await runEntry.steerPending;
        if (!runEntry.deliveryUnknown) {
          result = await verifyAgentResult(this, ctx, runEntry, plan, workspace, result, { beforeSnapshot });
        }
      }
      if (plan && !runEntry.executionPhase && result?.status === 'completed' && abortController.signal.aborted) {
        result = { ...result, status: 'interrupted', errorCode: 'aborted' };
      }
      runEntry.settling = true;
      runEntry.steerHandle = null;
      if (runEntry.steerPending) await runEntry.steerPending;
      if (runEntry.deliveryUnknown && result?.status === 'completed') {
        result = { ...result, status: 'input_required', errorCode: 'delivery-unknown',
          errorMessage: '插话投递待核实，未自动重发。' };
      }
      const abortResult = await runEntry.abortPromise;
      if (runEntry.finalized || this.activeRuns.get(ctx.runId) !== runEntry) return;
      const staleAbort = ctx.backend === 'gemini-desktop' && result?.status && result.status !== 'cancel_unconfirmed' &&
        TERMINAL_RUN_STATUSES.has(result.status);
      const unconfirmed = result?.status === 'cancel_unconfirmed' || (!staleAbort && abortResult?.status === 'cancel_unconfirmed');
      const quotaExceeded = result?.status === 'failed' && result.errorCode === 'quota-exceeded';
      const finalStatus = unconfirmed ? 'cancel_unconfirmed' : quotaExceeded ? 'paused_quota' : result?.status || 'completed';
      if (TERMINAL_RUN_STATUSES.has(finalStatus) && (runEntry.compacting || finalStatus === 'interrupted')) {
        runEntry.compacting = false;
        const text = finalStatus === 'interrupted' ? '已停止' : finalStatus === 'completed' ? '已完成' : '';
        this.eventBus.emitStatusLine(ctx.runId, text, statusPhaseForRunStatus(finalStatus));
      }
      // Store cancellation before potentially slow event writes when the backend is still alive.
      if (!unconfirmed) {
        const flushPromise = typeof this.eventBus.flushThrough === 'function'
          ? this.eventBus.flushThrough([ctx.runId], { strict: true })
          : this.eventBus.flush({ strict: true });
        await flushPromise.catch(flushErr => {
          this.logger?.error('event_bus_flush_failed', {
            runId: ctx.runId,
            sessionId: ctx.sessionId,
            backend: ctx.backend,
            error: flushErr?.message || String(flushErr)
          });
        });
      }
      // Include thrown adapter errors and cancellation failures in the same privacy boundary.
      let errorMessage = result?.errorMessage || (!staleAbort && abortResult?.error) || null;
      if (ctx.backend === 'codex' && errorMessage) {
        errorMessage = result?.status === 'auth_required' ? CODEX_AUTH_MESSAGE : redactCodexDiagnostic(errorMessage);
      }
      const finalization = {
        handoff: await handoff.finish(runEntry.executionPhase === 'verifying' ? result : null, unconfirmed),
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        status: finalStatus,
        ...(runEntry.executionPhase && result.verification && {
          verification: result.verification, agentStatus: 'completed', retrySafe: false
        }),
        finalText: result?.finalText || '',
        errorCode: unconfirmed ? 'cancel-unconfirmed' : result?.errorCode || null,
        errorMessage,
        quotaInfo: result?.quotaInfo || null,
        toolsMeta: [...toolsSeen].join(' ')
      };
      await handoff.release();
      runEntry.pendingFinalization = finalization;
      await this._finishRun(ctx.runId, runEntry);
    })().finally(async () => {
      await handoff.release();
      this.runPromises.delete(ctx.runId);
    });
    this.runPromises.set(ctx.runId, runPromise);
    if (this.heldSlots > heldBefore) return ready.promise;
  }

  wait(params) {
    // Pending waits call armBatch even when notifications are off. Hide the manager
    // for this request only, without affecting concurrent Antigravity waits.
    const context = params.ownerKey || params.noNativeWake
      ? Object.create(this, { wakeupManager: { value: null } }) : this;
    return queries.wait(context, params);
  }
  _waitOutputPreview(row, budget) { return queries._waitOutputPreview(this, row, budget); }
  cancelWait(waitId) { return queries.cancelWait(this, waitId); }
  read(params) { return queries.read(this, params); }

  _pathsOverlap(pathA, pathB) { return worktree._pathsOverlap(pathA, pathB); }
  _reserveSourceWriter(runId, cwd, hasWorktree, backend, permission, waitingSessionId, meta = {}) {
    return worktree._reserveSourceWriter(this, runId, cwd, hasWorktree, backend, permission, waitingSessionId, meta);
  }
  _holdApplyRepo(repo) { return worktree._holdApplyRepo(this, repo); }
  _hasConcurrentSourceWriter(repoCommonDir, repoRoot) {
    return worktree._hasConcurrentSourceWriter(this, repoCommonDir, repoRoot);
  }
  refreshWorktreeReviewSummary(sessionId) { return worktree.refreshWorktreeReviewSummary(this, sessionId); }
  inspectWorktree(params) { return worktree.inspectWorktree(this, params); }
  _assertSessionHasNoLiveRuns(sessionId) { return worktree._assertSessionHasNoLiveRuns(this, sessionId); }
  async applyWorktree(params, options) { verificationPlan('worktree_apply', params); return worktree.applyWorktree(this, params, options); }
  async cleanupWorktree(params, guard = null) { verificationPlan('worktree_cleanup', params); return worktree.cleanupWorktree(this, params, guard); }

  async abort({ runId, statusMessage = '', pauseQueue = false }) {
    this.quotaSwitch?.cancel(runId);
    const verifying = this.activeRuns.get(runId);
    if (pauseQueue && verifying?.executionPhase === 'verifying' && !verifying.settling) {
      verifying.status = 'cancelling';
      verifying.abortController.abort();
    }
    if (pauseQueue && this.activeRuns.has(runId)) {
      // Shown as paused at once. What this misses is paused in the same write that ends the run.
      const stopped = this.activeRuns.get(runId), { sessionId } = stopped;
      stopped.holdQueue = true;
      try {
        const { paused, releasedWakeFromRunId } = await this.db.call('pauseFollowUpsOnStop', { sessionId });
        this._releaseWakeTransfer(releasedWakeFromRunId);
        if (paused) this.eventBus.notifyFollowUpChange(sessionId);
      } catch (err) {
        this.logger?.warn('queue_pause_failed', { runId, sessionId, error: err?.message || String(err) });
      }
    }
    const entry = this.activeRuns.get(runId);
    if (!entry) {
      const metaBefore = this.unconfirmedRunsMeta.get(runId);
      if (metaBefore?.recovering || metaBefore?.pendingRecovery || metaBefore?.finalizing) {
        return { runId, status: 'recovering', alreadyTerminal: false, retryable: true };
      }
      const row = await this.db.call('getRun', { runId });
      const metaAfter = this.unconfirmedRunsMeta.get(runId);
      if (metaAfter?.recovering || metaAfter?.pendingRecovery || metaAfter?.finalizing) {
        return { runId, status: 'recovering', alreadyTerminal: false, retryable: true };
      }
      if (!row) {
        const err = new Error(`Unknown runId: ${runId}`);
        err.code = 'run-not-found';
        throw err;
      }
      if (row.status === 'cancel_unconfirmed') {
        return {
          runId,
          status: 'cancel_unconfirmed',
          alreadyTerminal: false,
          isolated: this.isolatedSlots.has(runId)
        };
      }
      if (TERMINAL_RUN_STATUSES.has(row.status)) {
        return { runId, status: row.status, alreadyTerminal: true };
      }
      return { runId, status: 'recovering', alreadyTerminal: false, retryable: true };
    }

    if (entry.settling) {
      return { runId, status: entry.status === 'cancel_unconfirmed' ? entry.status : 'cancelling' };
    }
    if (!entry.abortController.signal.aborted) {
      entry.status = 'cancelling';
      entry.compacting = false;
      this.eventBus.emitStatusLine(runId, statusMessage || '正在中止运行…', 'cancelling');
      entry.abortController.abort(new Error('Aborted by subagent_abort'));
    }
    if (typeof entry.abortFn === 'function') {
      const result = await this._requestCancellation(runId, entry);
      return { runId, status: result?.status || 'interrupted', details: result };
    }
    return { runId, status: 'cancelling' };
  }

  async shutdown() {
    this.stopping = true;
    this.wakeupManager?.suppressAllForShutdown?.();
    await Promise.allSettled([...this.pendingDerivations.values()].map(p => p.done));
    clearTimeout(this.quotaSwitch?.timer);
    clearTimeout(this.quotaSwitch?.probeTimer);
    clearTimeout(this.quotaSwitch?.watchTimer);
    this.quotaGuard.dispose();
    this.codexAuthWatch?.close();
    this.codexAuthWatch = null;
    for (const sync of Object.values(this.quotaSyncs ?? {})) sync.dispose();
    this.codexQuotaSync?.dispose();
    if (this.isolatedSlotReaper) {
      clearInterval(this.isolatedSlotReaper);
      this.isolatedSlotReaper = null;
    }
    await Promise.allSettled([...this.followUpDrains.values()].map(drain => drain.promise));
    const ids = [...this.activeRuns.keys()];
    // Signal queued turns before releasing the connector gate so shutdown cannot start a new turn.
    await Promise.allSettled([
      ...ids.map(runId => this.abort({ runId })),
      this.backends['gemini-desktop']?.cancelConnectorSetup?.()
    ]);
    // Wait for background run promises to finish finalizeRun() BEFORE daemon closes SQLite DB!
    if (this.runPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.runPromises.values()]),
        new Promise(r => setTimeout(r, 5000))
      ]);
    }
    await this.eventBus.flush().catch(() => {});
  }
}
