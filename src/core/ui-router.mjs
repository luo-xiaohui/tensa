import { runParams, VALID_UI_HOST_KINDS } from './ui-run-params.mjs';
import { MEMORY_SOURCE } from '../shared/memory-isolation.mjs';
import { claudeWake, codexReminder } from './claude-wake.mjs';
import { activateRunningGemini } from './gemini-activate.mjs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { suggestFolders } from '../backends/gemini-desktop/folder-authorization.mjs';
import { OVERVIEW_LIMIT } from '../shared/overview.mjs';
import { MODEL_CATALOG } from '../shared/profiles.mjs';
import { sessionOwnerKey } from './orchestrator-helpers.mjs';
import { UI_INHERIT_SOURCE, REVIEW_MODEL, HANDOFF_LINEAGE, WORKBENCH_HANDOFF } from './request-identity.mjs';
import { inferModelFamily, validateHandoffOperation } from '../shared/handoff-contract.mjs';
import { toVerificationSummary, VERIFICATION_LIMITS } from '../shared/verification-contract.mjs';
import { LIMITS } from '../shared/constants.mjs';
import { compareOverview, compareRecent, isHostNativeRunId, isHostNativeSessionId } from './host-native-subagents.mjs';
import { readVerificationPage, verificationForDiff } from './orchestrator-queries.mjs';
import { panelPreferences, externalRunParams, validManagedTarget, checkQueueScope, isQueueRpc } from './host-scope.mjs';
import { collectRecentWorkspaces } from './recent-workspaces.mjs';
import { readConversationTitles } from './conversation-titles.mjs';
import { sendMacNotification } from './notifications.mjs';
import { createNotificationTranslator } from '../i18n/notifications.mjs';
import { AttentionDismissals } from './attention-dismissals.mjs';
import { PinnedSessions } from './pinned-sessions.mjs';
import { gitExec } from './worktree-manager.mjs';
import { captureRunSnapshot } from './handoff-snapshot.mjs';
import { ModelPricingService } from './model-pricing.mjs';
import { UpdateCheckService } from './update-check-service.mjs';
import { dismissOnboarding, getOnboardingStatus, markGeminiAsked, startTrialRun } from './onboarding.mjs';

async function gitStatus(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return { isRepo: false };
  try {
    const { stdout } = await gitExec(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd, timeoutMs: 3000 });
    const records = stdout.split('\0');
    let dirtyTracked = 0, untracked = 0;
    for (let i = 0; i < records.length - 1; i++) {
      const status = records[i].slice(0, 2);
      if (status === '??') untracked++;
      else dirtyTracked++;
      if (/[RC]/.test(status)) i++; // Rename/copy records include a second path.
    }
    return { isRepo: true, dirtyTracked, untracked };
  } catch {
    return { isRepo: false };
  }
}

// Review snapshots are transient and always use the directory recorded for the source session.
async function reviewProjectState(orch, cwd, { shared = false, state } = {}) {
  try {
    state ??= await orch.worktrees.inspectSourceState(cwd);
  } catch (err) {
    if (!shared || err.code !== 'not-git-repo') throw err;
    // inspectRepoIdentity maps all discovery failures to not-git-repo, including unavailable directories.
    try {
      await gitExec(['rev-parse', '--show-toplevel'], { cwd, env: { LC_ALL: 'C' } });
    } catch (probe) {
      if (probe.code === 128 && /^fatal: not a git repository/i.test(probe.stderr)) return { projectScope: 'non-git' };
    }
    throw err;
  }
  const { targetHead, targetRef, targetBranch } = state;
  const project = await captureRunSnapshot(orch, { effectiveCwd: cwd });
  return { targetHead, targetRef, targetBranch, projectTree: project.treeHash, projectIndex: project.realIndexTree };
}

export { VALID_UI_HOST_KINDS };

export const CONNECTOR_SETUP_METHODS = Object.freeze([
  'gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup'
]);

export const SUPPORTED_UI_RPC_METHODS = Object.freeze([
  'clipboard.copy',
  'nativeSubagents.report',
  'panel.preferences',
  'templates.list', 'templates.save', 'templates.remove', 'templates.resolve',
  'workspaces.gitStatus',
  'workspaces.recent',
  'workspaces.pickDirectory',
  'attention.activateTarget',
  'notifications.test',
  'sessions.list',
  'sessions.detail',
  'codex.history.inspect', 'codex.history.organize',
  'sessions.handoffSummary',
  'sessions.archive',
  'sessions.rename',
  'sessions.pin',
  'sessions.delete',
  'sessions.clearFinished',
  'sessions.previewArchive',
  'sessions.dismissAttention',
  'runs.start',
  'runs.fork',
  'runs.enqueue',
  'runs.steer',
  'runs.queue.get',
  'runs.queue.cancel',
  'runs.queue.retry',
  'runs.queue.update',
  'runs.events',
  'runs.prompt',
  'runs.verify',
  'runs.handoff',
  'runs.abort',
  'worktree.inspect',
  'worktree.apply',
  'worktree.cleanup',
  'settings.get',
  'settings.save',
  'probes.get',
  'status.get',
  'usage.insights',
  'usage.prices',
  'storage.inventory',
  'storage.cleanupWorktrees',
  'storage.cleanupBackups',
  'backend.clearCooldown',
  'backend.scheduleQuotaReminder',
  'backend.cancelQuotaReminder',
  'backend.refreshQuota',
  'quota.awaitSwitch', 'quota.cancelAwaitSwitch',
  'gemini.space.status',
  'gemini.space.isolate',
  'gemini.space.recall',
  ...CONNECTOR_SETUP_METHODS,
  'gemini.authorizeFolder',
  'gemini.folderAuthorization',
  'claude.wake.status',
  'claude.wake.set',
  'codex.remind.status',
  'codex.remind.set',
  'slots.releaseIsolated',
  'daemon.restartIfIdle',
  'update.status',
  'update.check',
  'onboarding.status',
  'onboarding.dismiss',
  'onboarding.trial',
  'gemini.access.request',
  'gemini.access.reveal'
]);

const isSpaceWrite = method => method === 'gemini.space.isolate' || method === 'gemini.space.recall';

// Forward the original absolute deadline. Leave time for a refusal to travel back on an expired request.
export function spaceRpcTimeout(request) {
  if (!isSpaceWrite(request?.method)) return undefined;
  return Number.isFinite(request.deadlineMs)
    ? Math.max(1000, Math.min(30_000, request.deadlineMs - Date.now())) : 30_000;
}

const switchMethod = method => method === 'quota.awaitSwitch' || method === 'quota.cancelAwaitSwitch';
export const isMutation = method => switchMethod(method) || method === 'codex.history.organize' || /^(templates\.(save|remove)|sessions\.(archive|rename|pin|delete|clearFinished|dismissAttention)|runs\.(start|enqueue|steer|fork|abort|queue\.(cancel|retry|update))|worktree\.(cleanup|apply)|storage\.(cleanupWorktrees|cleanupBackups)|settings\.save|backend\.(clearCooldown|scheduleQuotaReminder|cancelQuotaReminder|refreshQuota)|gemini\.(authorizeFolder|prepareConnector|cancelConnectorSetup|space\.(isolate|recall)|access\.(request|reveal))|onboarding\.(dismiss|trial)|slots\.releaseIsolated|daemon\.restartIfIdle)$/.test(method);

export function sanitizeConflict(conflict) {
  if (!conflict || typeof conflict !== 'object' || Array.isArray(conflict)) return null;
  const out = {};
  for (const key of ['runId', 'sessionId', 'status', 'backend', 'cwd', 'title', 'kind', 'reason']) {
    if (typeof conflict[key] === 'string' && conflict[key]) {
      out[key] = conflict[key].slice(0, 200);
    }
  }
  return Object.keys(out).length ? out : null;
}

const nativeTarget = value => /^(native:|nativerun:)/.test(String(value ?? '').trim());

export function mergeOverview(...lists) {
  const rows = new Map();
  for (const row of lists.flat()) {
    if (row && (!rows.has(row.sessionId) || row.updatedAt >= rows.get(row.sessionId).updatedAt)) rows.set(row.sessionId, row);
  }
  return [...rows.values()].sort(compareOverview);
}

function ownerFilter(params) {
  if (VALID_UI_HOST_KINDS.includes(params.hostKind)) {
    return { ownerKey: params.hostKind === 'antigravity' ? '' : params.hostKind };
  }
  return typeof params.ownerKey === 'string' ? { ownerKey: params.ownerKey } : {};
}

async function inheritSource(db, host, input) {
  const sessionId = typeof input.retryOfSessionId === 'string' && input.retryOfSessionId.trim();
  if (!sessionId || input.sourceIntent !== 'inherit' || input.sessionId ||
      ['retryMode', 'retryOfRunId', 'quotaOriginRunId', 'bypassCooldown', 'replayOriginalPrompt'].some(key => input[key] !== undefined)) {
    throw Object.assign(new Error('普通继承仅适用于新会话。'), { code: 'invalid-retry-source' });
  }
  const source = await db.call('getSession', { sessionId, includeOwnerKey: true });
  const expectedOwner = ['agy', 'antigravity'].includes(host) ? '' : host;
  const ownerKey = source && sessionOwnerKey(source);
  const conversationId = source?.conversationId || '';
  if (!host || !source || source.origin === 'host-native' || source.isHostNative || nativeTarget(source.sessionId)
      || (host !== 'workbench' && ownerKey !== expectedOwner)
      || (input.hostKind !== undefined && input.hostKind !== (ownerKey || 'antigravity'))
      || (input.conversationId !== undefined && input.conversationId !== conversationId)
      || (input.handoffSourceRunId && !await db.call('ownsTargets', {
        ownerKey, sessionId, runIds: [input.handoffSourceRunId], requireRunInSession: true
      }))) {
    throw Object.assign(new Error('当前宿主无法使用这条记录。'), { code: 'host-scope-denied' });
  }
  input[UI_INHERIT_SOURCE] = true;
  input.notifyOnComplete = ownerKey === '' && Boolean(conversationId.trim()) && input.notifyOnComplete === true;
}

// Called only after the source id has passed the host ownership checks.
async function bindReviewModel(orch, request, sourceRunId) {
  if (!validManagedTarget(sourceRunId)) throw Object.assign(new Error('请重新选择复核来源。'), { code:'invalid-params' });
  const db = orch.db ?? orch._db;
  const source = await db.call('getRun', { runId:sourceRunId });
  const session = source && await db.call('getSession', { sessionId:source.sessionId });
  const sourceFamily = inferModelFamily(source?.backend, session?.model);
  const expectedModel = request.model;
  if (!session || session.latestRunId !== sourceRunId || source.status !== 'completed' ||
      (request.worktreeFromSessionId && request.worktreeFromSessionId !== source.sessionId) ||
      !sourceFamily || sourceFamily === inferModelFamily('agy', expectedModel)) {
    throw Object.assign(new Error('请从最新轮次选择不同家族的复核型号。'), { code:'invalid-params' });
  }
  Object.defineProperty(request, REVIEW_MODEL, { value:Object.freeze({ expectedModel, sourceFamily }) });
}

export async function updateSettings({ settingsStore, orchestrator, macAgentController, eventBus = orchestrator.eventBus }, { patch, expectedVersion }) {
  const updated = settingsStore.update(patch || {}, expectedVersion);
  orchestrator.onSettingsUpdated?.(updated);
  await macAgentController?.onSettingsUpdated(updated);
  if (patch?.global?.uiLanguage !== undefined) eventBus?.notifyUiLanguage?.(updated.global.uiLanguage, updated.version);
  return updated;
}

export class UiRpcRouter {
  constructor(options = {}) {
    Object.assign(this, options);
    this.summaryRevision = 0;
  }

  scheduleSnapshotPush() { this.onChange?.(); }

  _getPricing() {
    const cache = this.paths?.updateCacheJson || this.orchestrator?.paths?.updateCacheJson;
    this.pricing ??= new ModelPricingService({ cachePath: cache ? join(dirname(cache), 'model-prices.json') : '' });
    return this.pricing;
  }

  _getUpdateCheckService() {
    if (!this.updateCheckService) {
      this.updateCheckService = new UpdateCheckService({
        paths: this.orchestrator?.paths,
        orchestrator: this.orchestrator,
        macAgentController: this.macAgentController
      });
    }
    return this.updateCheckService;
  }

  async invoke({method,params,deadlineMs}, callContext = {}) {
    let reply;
    await this._handleRpc({sendRpcReply: (_id, value) => { reply = value; }, ...callContext}, {id:1,method,params,deadlineMs});
    if (!reply) throw new Error('Missing UI response.');
    return reply;
  }

  _nativeEnabled() {
    return this.hostNativeSubagents && this.settingsStore?.get?.()?.global?.showHostNativeSubagents !== false;
  }

  _reader(id, validate) {
    if (!nativeTarget(id)) return this.orchestrator;
    if (!validate(id) || !this._nativeEnabled()) {
      throw Object.assign(new Error('Host-native session unavailable.'), { code: 'session-not-found' });
    }
    return this.hostNativeSubagents;
  }

  // The owner has one orchestrator, so all of its routers share one record.
  _attention() {
    const stateDir = !this.remote && this.orchestrator?.paths?.stateDir;
    return stateDir ? (this.orchestrator.attentionDismissals ??= new AttentionDismissals(stateDir)) : null;
  }

  _pinned() {
    const stateDir = !this.remote && this.orchestrator?.paths?.stateDir;
    return stateDir ? (this.orchestrator.pinnedSessions ??= new PinnedSessions(stateDir)) : null;
  }

  _withConversationTitles(page) {
    if (!page?.sessions?.length) return page;
    const dismissals = this._attention();
    const pinned = this._pinned();
    if (dismissals?.items.size || pinned?.items.size) {
      page = { ...page, sessions: page.sessions.map(s => {
        const attentionDismissedRunId = dismissals?.runFor(s.sessionId) || '';
        const pinnedAt = pinned?.pinnedAt(s.sessionId) ?? null;
        if (!attentionDismissedRunId && pinnedAt === null) return s;
        return {
          ...s,
          ...(attentionDismissedRunId ? { attentionDismissedRunId } : {}),
          ...(pinnedAt !== null ? { pinned: true, pinnedAt } : {})
        };
      }) };
    }
    const ids = page.sessions.filter(s => s.conversationId && !s.conversationTitle).map(s => s.conversationId);
    const titles = readConversationTitles(ids, { homeDir: this.homeDir, dbPath: this.dbPath });
    if (!titles.size) return page;
    // The same summaries can also be served through subagent_list. Copy only UI rows.
    return { ...page, sessions: page.sessions.map(s => {
      const conversationTitle = titles.get(s.conversationId);
      return conversationTitle && !s.conversationTitle ? { ...s, conversationTitle } : s;
    }) };
  }

  /** `others` adds what the same app runs in its other conversations. The panel lists that in a group of its own. */
  async listSessions({ others, ...params }) {
    const own = this._listOwnSessions(params);
    if (!others) return own;
    const [page, active] = await Promise.all([own, this.orchestrator.list(
      { ownerKey: params.ownerKey, activeOnly: true, excludeArchived: true, limit: 100 }, { includeMeta: false })]);
    const rest = (active.sessions || []).filter(s => s.conversationId !== params.conversationId);
    return rest.length ? this._withConversationTitles({ ...page, sessions: [...page.sessions, ...rest] }) : page;
  }

  async _listOwnSessions(params) {
    const managed = await this.orchestrator.list(params);
    if (!this._nativeEnabled()) return this._withConversationTitles(managed);
    const limit = Math.min(Number(params.limit) || 60, LIMITS.MAX_LIST_LIMIT);
    const native = await this.hostNativeSubagents.list({ ...params, limit, chronological: true });
    const nativeArchivedTotal = !params.cursor && Number.isInteger(managed.archivedTotal)
      ? Number(this.hostNativeSubagents.countArchived?.({ conversationId: params.conversationId, ownerKey: params.ownerKey, hostKind: params.hostKind, backend: params.backend }) || 0)
      : 0;
    if (!native.sessions.length) {
      return this._withConversationTitles(nativeArchivedTotal
        ? { ...managed, archivedTotal: managed.archivedTotal + nativeArchivedTotal }
        : managed);
    }
    const rows = [...managed.sessions, ...native.sessions].sort(compareRecent);
    const sessions = rows.slice(0, limit);
    const last = sessions.at(-1);
    const more = managed.nextCursor || native.hasMore || rows.length > limit;
    return this._withConversationTitles({
      ...managed,
      sessions,
      nextCursor: more && last ? `${last.updatedAt}:${last.sessionId}` : null,
      ...(Number.isInteger(managed.total) && { total: managed.total + native.total }),
      ...(Number.isInteger(managed.archivedTotal) && { archivedTotal: managed.archivedTotal + nativeArchivedTotal })
    });
  }

  async _overviewPage(params) {
    return this._withConversationTitles(await this._readOverviewPage(params, { includeMeta: false }));
  }

  async _readOverviewPage(params, options) {
    if (this.remote) return this.remote('ui.snapshot', { ...params, currentOnly: true });
    const page = await this.orchestrator.list(params, options);
    if (!this._nativeEnabled()) return page;
    const native = await this.hostNativeSubagents.list(params);
    const nativeArchivedTotal = !params.cursor && Number.isInteger(page.archivedTotal)
      ? Number(this.hostNativeSubagents.countArchived?.({ conversationId: params.conversationId, ownerKey: params.ownerKey, hostKind: params.hostKind, backend: params.backend }) || 0)
      : 0;
    return {
      ...page,
      sessions: mergeOverview(page.sessions, native.sessions),
      ...(Number.isInteger(page.archivedTotal) && { archivedTotal: page.archivedTotal + nativeArchivedTotal })
    };
  }

  async _listOverview(conversationId = '', limit = OVERVIEW_LIMIT, { includeArchived = false, ...filters } = {}) {
    if (this.remote) {
      const snapshot = await this.remote('ui.snapshot', {...filters,conversationId,limit,includeArchived});
      this.orchestrator.activeRuns.size = snapshot.activeRuns;
      return this._withConversationTitles(snapshot);
    }
    const activePages = async () => {
      const rows = [];
      let cursor = '';
      do {
        const page = await this.orchestrator.list({
          ...filters, activeOnly: true, excludeArchived: includeArchived !== true, limit: 100, cursor
        }, { includeMeta: false });
        rows.push(...(page.sessions || []));
        cursor = page.nextCursor;
      } while (cursor);
      return rows;
    };
    const [recent, active, archived, current] = await Promise.all([
      this._readOverviewPage({ ...filters, excludeArchived: true, limit }),
      activePages(),
      includeArchived === true ? this._readOverviewPage({ ...filters, status: 'archived', limit }, { includeMeta: false }) : null,
      conversationId ? this._readOverviewPage({ ...filters, conversationId, excludeArchived: true, includeCleanedWorktree: true, limit }, { includeMeta: false }) : null
    ]);
    return this._withConversationTitles({ ...recent, sessions: mergeOverview(recent.sessions, current?.sessions, active, archived?.sessions) });
  }

  async _handleRpc(sess, payload, contextId) {
    if (this.stopped || !payload?.id || !payload?.method) return;
    const { id, method, params = {}, deadlineMs } = payload;
    const timing = isSpaceWrite(method) && Number.isFinite(deadlineMs) ? { deadlineMs } : undefined;
    let reply;
    try {
      const sessionManageMethod = method === 'sessions.rename' || method === 'sessions.pin' || method === 'sessions.delete';
      if ((switchMethod(method) || sessionManageMethod) && (sess.isConsoleSession === false || sess.embedded === true || (sess.hostKind ?? this.hostKind) !== 'workbench')) {
        throw Object.assign(new Error('请在本机工作台执行此操作。'), { code: 'forbidden-method' });
      }
      const history = method === 'codex.history.inspect' || method === 'codex.history.organize';
      if (history) {
        if (sess.isConsoleSession === false || !['workbench', 'antigravity', 'agy'].includes(sess.hostKind ?? this.hostKind)) {
          throw Object.assign(new Error('请在本机工作台整理历史记录。'), { code: 'forbidden-method' });
        }
        const inspect = method === 'codex.history.inspect';
        if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length !== (inspect ? 0 : 1)
            || (!inspect && (!Object.hasOwn(params, 'action') || !['archive_completed', 'move_to_section'].includes(params.action)))) {
          throw Object.assign(new Error('请重新选择整理方式。'), { code: 'invalid-params' });
        }
      }
      const isOnboardingRpc = method.startsWith('onboarding.') || method.startsWith('gemini.access.');
      if (isOnboardingRpc) {
        const wrongHost = (sess.hostKind ?? this.hostKind) !== 'workbench';
        if (sess.isConsoleSession === false || wrongHost) {
          throw Object.assign(new Error('This action is only available in the standalone workbench.'), { code: 'forbidden-method' });
        }
      }
      const connector = CONNECTOR_SETUP_METHODS.includes(method);
      if (connector || method.startsWith('gemini.space.') || method.startsWith('claude.wake.') || method.startsWith('codex.remind.')) {
        const wrongHost = connector
          ? !['workbench', 'antigravity', 'agy'].includes(sess.hostKind ?? this.hostKind ?? 'antigravity')
          : sess.hostKind && sess.hostKind !== 'workbench';
        if (sess.isConsoleSession === false || wrongHost) {
          throw Object.assign(new Error('请在本机工作台执行此操作。'), { code: 'forbidden-method' });
        }
        if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key =>
            !['claude.wake.set', 'codex.remind.set'].includes(method) || key !== 'enabled') ||
            (method === 'codex.remind.set' && typeof params.enabled !== 'boolean')) {
          throw Object.assign(new Error('此操作无需额外参数。'), { code: 'invalid-params' });
        }
      }
      const derived = params?.worktreeFromSessionId !== undefined || params?.worktreeFromRunId !== undefined;
      if (params?.sourceIntent !== undefined && (method !== 'runs.start' || derived)) {
        throw Object.assign(new Error('普通继承仅适用于新会话。'), { code: 'invalid-retry-source' });
      }
      const handoff = method === 'runs.handoff' || method === 'sessions.handoffSummary' || derived;
      const authenticatedHost = sess.hostKind ?? this.hostKind ?? (connector ? 'antigravity' : '');
      if ((handoff || isMutation(method) || method.startsWith('worktree.') || method === 'runs.queue.get' || method === 'runs.verify') &&
          method !== 'sessions.archive' &&
          [params.sessionId, params.runId, params.parentSessionId, params.sourceSessionId, params.retryOfSessionId, params.worktreeFromSessionId, params.worktreeFromRunId, params.queueId].some(nativeTarget)) {
        throw Object.assign(new Error('Host-native subagent sessions are read-only.'), { code: 'host-native-read-only' });
      }
      const agyReview = method === 'runs.start' && params.role === 'Cross-Family Blind Reviewer' && params.backend === 'agy';
      if (agyReview) {
        const settings = this.settingsStore?.get?.();
        if (typeof params.model !== 'string' || !inferModelFamily('agy', params.model)
            || (settings?.global?.allowCallerModelOverride === false && settings.platforms.agy.defaultModel !== params.model)) {
          throw Object.assign(new Error('请重新选择明确的复核型号。'), { code: 'invalid-params' });
        }
      }
      const queue = isQueueRpc(method);
      if (queue) await checkQueueScope(this.orchestrator?.db ?? this.orchestrator?._db, authenticatedHost, params, Boolean(this.remote));
      if (handoff && !authenticatedHost) {
        throw Object.assign(new Error('当前宿主无法使用这条记录。'), { code: 'host-scope-denied' });
      }
      if (method === 'sessions.archive' && nativeTarget(params.sessionId) && !isHostNativeSessionId(String(params.sessionId ?? ''))) {
        throw Object.assign(new Error('Host-native subagent sessions are read-only.'), { code: 'host-native-read-only' });
      }
      if (method === 'clipboard.copy' && this.copyClipboard) {
        await this.copyClipboard(params?.text);
        reply = {ok:true};
      } else if (this.remote) {
        let revision;
        if (method === 'sessions.list') {
          revision = ++this.summaryRevision;
          if (params.overview) {
            sess.overviewConversationId = params.conversationId || '';
            sess.includeArchived = !!params.includeArchived;
          }
        }
        const scope = switchMethod(method) || sessionManageMethod || method === 'status.get' || connector || isOnboardingRpc || history || queue || handoff || method === 'runs.start' || method === 'runs.fork' || method === 'runs.verify' ? { hostKind: authenticatedHost } : {};
        reply = await this.remote('ui.rpc', {method, params, ...scope, ...timing});
        if (method === 'sessions.list') reply = this._withConversationTitles(reply);
        if (revision) reply.revision = revision;
        if (isMutation(method) || (method === 'nativeSubagents.report' && reply?.changed)) this.scheduleSnapshotPush();
      } else if (switchMethod(method)) {
        const queue = this.orchestrator.quotaSwitch;
        if (!queue) throw new Error('当前守护进程未启用 Codex 额度同步。');
        reply = method === 'quota.awaitSwitch' ? await queue.wait(params) : queue.cancel(params.runId);
      } else if (history) {
        const orch = this.orchestrator;
        reply = await orch.backends.codex.history(this.settingsStore.get(), params.action,
          () => orch.busyCodexThreads(), id => orch.reserveCodexThread(id));
      } else if (method === 'nativeSubagents.report') {
        const changed = !!(await this.hostNativeSubagents?.reportAntigravity(params.conversationId, params.items));
        if (changed) this.scheduleSnapshotPush();
        reply = {
          ok: true,
          changed,
          archivedIds: this.hostNativeSubagents?.listArchivedIds?.() || []
        };
      } else if (method === 'panel.preferences') {
        const probes = await this.orchestrator.probeBackends?.().catch(() => ({})) || {};
        let summary = probes.panelSummary;
        if (!summary) {
          const modelCatalog = await this.orchestrator.getModelCatalog?.() || MODEL_CATALOG;
          summary = { modelCatalog, capabilities: await this.orchestrator.getBackendCapabilities?.(modelCatalog) };
        }
        reply = panelPreferences(this.settingsStore.get(), sess.hostKind || this.hostKind || 'antigravity', probes, summary);
      } else if (method === 'templates.list') {
        reply = { templates: this.orchestrator.templates.list() };
      } else if (method === 'templates.save') {
        reply = { template: this.orchestrator.templates.save(params) };
      } else if (method === 'templates.remove') {
        reply = { removed: this.orchestrator.templates.remove(params.id) };
      } else if (method === 'templates.resolve') {
        reply = this.orchestrator.templates.resolve(this.orchestrator, params);
      } else if (method === 'workspaces.gitStatus') {
        reply = await gitStatus(params.cwd);
      } else if (method === 'workspaces.pickDirectory') {
        reply = await this.pickDirectory(sess.signal);
      } else if (method === 'attention.activateTarget') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        if (!sessionId) throw Object.assign(new Error('A sessionId is required.'), { code: 'invalid-params' });
        const reader = this._reader(sessionId, isHostNativeSessionId);
        const session = reader.db ? await reader.db.call('getSession', { sessionId })
          : (await reader.getSessionDetail({ sessionId }))?.session;
        if (!session) throw Object.assign(new Error('Session not found.'), { code: 'session-not-found' });
        reply = session.backend === 'gemini-desktop'
          ? await (this.activateGemini || activateRunningGemini)()
          : { ok: true, mode: 'in-app' };
      } else if (method === 'notifications.test') {
        const hostKind = VALID_UI_HOST_KINDS.includes(sess.hostKind) && sess.hostKind !== 'workbench'
          ? sess.hostKind : (this.hostKind || 'antigravity');
        const t = createNotificationTranslator(this.settingsStore?.get?.());
        sendMacNotification(t('Tensa · 测试通知'), t('点击通知切回对应主 Agent，或展开点「在控制台查看」。'), {
          hostKind,
          status: 'test',
          id: `test:${Date.now()}`
        });
        reply = { ok: true, hostKind };
      } else if (method === 'workspaces.recent') {
        const { sessions } = await this.orchestrator.list({ excludeArchived: true, limit: 80 });
        reply = await collectRecentWorkspaces(sessions, {
          limit: params.limit, pluginWorktreeRoot: this.orchestrator.paths?.worktreesDir
        });
      } else if (method === 'sessions.list') {
        const revision = ++this.summaryRevision;
        const filters = { ...ownerFilter(params), status: params.status || '', backend: params.backend || '', query: params.query || '' };
        if (params.overview === true && params.status !== 'archived') {
          sess.overviewConversationId = typeof params.conversationId === 'string' ? params.conversationId : '';
          sess.includeArchived = params.includeArchived === true;
          reply = await this._listOverview(sess.overviewConversationId, params.limit ?? OVERVIEW_LIMIT, { ...filters, includeArchived: sess.includeArchived });
        } else {
          reply = await this.listSessions({
            ...filters,
            history: params.history === true,
            excludeArchived: params.history === true
              ? (params.conversationId ? false : params.status !== 'archived')
              : params.excludeArchived === true,
            cursor: params.cursor,
            conversationId: params.conversationId || '',
            limit: params.limit ?? 60
          });
        }
        reply = { ...reply, revision };
      } else if (handoff) {
        const host = authenticatedHost;
        const db = this.orchestrator.db ?? this.orchestrator._db;
        const summary = method === 'sessions.handoffSummary';
        const sessionId = derived ? params.worktreeFromSessionId : summary ? params.sessionId : '';
        const runId = derived ? params.worktreeFromRunId : params.runId;
        if ((derived && method !== 'runs.start') || ((summary || derived) && !validManagedTarget(sessionId))
            || ((!summary || runId !== undefined) && !validManagedTarget(runId))
            || (host !== 'workbench' && !await db?.call?.('ownsTargets', {
              ownerKey: ['agy', 'antigravity'].includes(host) ? '' : host, sessionId, runIds: runId ? [runId] : [],
              ...(sessionId && runId ? { requireRunInSession: true } : {})
            }))) {
          throw Object.assign(new Error('当前宿主无法使用这条记录。'), { code: 'host-scope-denied' });
        }
        const { offset, limit } = params;
        if (derived) {
          const check = validateHandoffOperation(params);
          if (!check.ok) throw Object.assign(new Error('请检查交接选项。'), { code: check.errorCode });
          const request = runParams(method, {
            ...externalRunParams(params), hostKind: host === 'agy' ? 'antigravity' : host,
            conversationId: '', notifyOnComplete: false, noNativeWake: true
          });
          if (host === 'workbench') request[WORKBENCH_HANDOFF] = true;
          if (params.retryMode === 'handoff' && params.quotaOriginRunId) {
            Object.assign(request, { retryMode: 'handoff', quotaOriginRunId: params.quotaOriginRunId,
              retryOfSessionId: sessionId, retryOfRunId: runId, handoffSourceRunId: runId });
          }
          if (agyReview) await bindReviewModel(this.orchestrator, request, runId);
          reply = await this.orchestrator.run(request);
          this.scheduleSnapshotPush();
        } else if (summary) {
          const mode = ['context', 'handoff', 'quota'].includes(params.mode) ? params.mode : runId ? 'handoff' : 'quota';
          reply = await this.orchestrator.buildQuotaHandoffSummary({ sessionId, runId, mode, offset, limit });
        } else {
          reply = await this.orchestrator.read({ runId, section: 'handoff', offset, limit });
        }
        if (reply?.version === 1 && reply.changes) {
          const changes = Object.fromEntries(Object.entries(reply.changes).filter(([,v]) => !Array.isArray(v)));
          reply = { ...reply, changes };
        }
      } else if (method === 'sessions.detail') {
        reply = await this._reader(params.sessionId, isHostNativeSessionId).getSessionDetail({ sessionId: params.sessionId });
      } else if (method === 'sessions.dismissAttention') {
        const dismissals = this._attention();
        if (!dismissals) throw Object.assign(new Error('Attention state is unavailable.'), { code: 'not-supported' });
        reply = { ok: true, dismissed: dismissals.dismiss(params.items) };
        this.scheduleSnapshotPush();
      } else if (method === 'sessions.archive') {
        if (nativeTarget(params.sessionId)) {
          if (!this._nativeEnabled() || typeof this.hostNativeSubagents?.archiveSession !== 'function') {
            throw Object.assign(new Error('Host-native session unavailable.'), { code: 'session-not-found' });
          }
          reply = await this.hostNativeSubagents.archiveSession({
            sessionId: params.sessionId,
            archived: params.archived
          });
          if (reply?.ok) {
            this.orchestrator?.eventBus?.notifySessionsChanged?.({
              action: reply.status === 'archived' ? 'archived' : 'restored',
              sessionIds: [params.sessionId]
            });
          }
        } else {
          reply = await this.orchestrator.archiveSession({
            sessionId: params.sessionId,
            archived: params.archived
          });
        }
        this.scheduleSnapshotPush();
      } else if (method === 'sessions.rename') {
        reply = await this.orchestrator.renameSession({
          sessionId: params.sessionId,
          title: params.title
        });
        this.scheduleSnapshotPush();
      } else if (method === 'sessions.pin') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        if (!sessionId) throw Object.assign(new Error('A sessionId is required.'), { code: 'invalid-params' });
        const existing = await this.orchestrator.db.call('getSession', { sessionId });
        if (!existing) throw Object.assign(new Error(`Session "${sessionId}" not found.`), { code: 'session-not-found' });
        const pinned = this._pinned();
        if (!pinned) throw Object.assign(new Error('Pinned state is unavailable.'), { code: 'not-supported' });
        const nextPinned = params.pinned !== false;
        pinned.set(sessionId, nextPinned);
        this.orchestrator?.eventBus?.notifySessionsChanged?.({
          action: nextPinned ? 'pinned' : 'unpinned',
          sessionIds: [sessionId]
        });
        reply = { ok: true, sessionId, pinned: nextPinned, pinnedAt: pinned.pinnedAt(sessionId) };
        this.scheduleSnapshotPush();
      } else if (method === 'sessions.delete') {
        reply = await this.orchestrator.deleteSession({ sessionId: params.sessionId });
        if (reply?.ok) this._pinned()?.remove(params.sessionId);
        this.scheduleSnapshotPush();
      } else if (method === 'sessions.clearFinished' || method === 'sessions.previewArchive') {
        if (params.hostKind !== undefined && !VALID_UI_HOST_KINDS.includes(params.hostKind)) {
          throw Object.assign(new Error('Invalid UI host kind.'), { code: 'invalid-host-kind' });
        }
        const clearOwnerKey = ownerFilter(params).ownerKey ?? '';
        const clearConvId = typeof params.conversationId === 'string' ? params.conversationId : '';
        const clearUnattributed = params.unattributedOnly === true;
        const nativeIds = this._nativeEnabled() && typeof this.hostNativeSubagents?.listClearableIds === 'function'
          ? this.hostNativeSubagents.listClearableIds({
              ownerKey: clearOwnerKey,
              hostKind: params.hostKind || undefined,
              conversationId: clearConvId,
              unattributedOnly: clearUnattributed
            })
          : [];
        if (nativeIds.length === 0) {
          reply = await this.orchestrator.clearFinishedSessions({
            ownerKey: clearOwnerKey,
            conversationId: clearConvId,
            unattributedOnly: clearUnattributed,
            preview: method === 'sessions.previewArchive',
            expectedDigest: params.expectedDigest
          });
        } else {
          const dbPreview = await this.orchestrator.clearFinishedSessions({
            ownerKey: clearOwnerKey,
            conversationId: clearConvId,
            unattributedOnly: clearUnattributed,
            preview: true
          });
          const combinedDigest = createHash('sha256')
            .update(JSON.stringify([dbPreview?.digest || '', nativeIds]))
            .digest('hex');
          if (method === 'sessions.previewArchive') {
            reply = {
              eligibleCount: Number(dbPreview?.eligibleCount || 0) + nativeIds.length,
              digest: combinedDigest
            };
          } else {
            if (params.expectedDigest !== undefined && params.expectedDigest !== combinedDigest) {
              throw Object.assign(new Error('可归档会话已变化，请重新确认。'), { code: 'archive-set-changed' });
            }
            const dbRes = Number(dbPreview?.eligibleCount || 0) > 0
              ? await this.orchestrator.clearFinishedSessions({
                  ownerKey: clearOwnerKey,
                  conversationId: clearConvId,
                  unattributedOnly: clearUnattributed,
                  preview: false,
                  expectedDigest: dbPreview.digest
                })
              : { ok: true, clearedCount: 0, clearedSessionIds: [] };
            const archivedNative = this.hostNativeSubagents.archiveMany(nativeIds);
            const clearedSessionIds = [...(dbRes?.clearedSessionIds || []), ...archivedNative];
            if (archivedNative.length > 0) {
              this.orchestrator?.eventBus?.notifySessionsChanged?.({
                action: 'archived',
                sessionIds: clearedSessionIds
              });
            }
            reply = { ok: true, clearedCount: clearedSessionIds.length, clearedSessionIds };
          }
        }
        if (method==='sessions.clearFinished') this.scheduleSnapshotPush();
      } else if (method === 'runs.start' || method === 'runs.fork') {
        const reviewed = params.handoffSourceRunId;
        const reviewRunId = agyReview && (params.reviewSourceRunId || reviewed);
        const scoped = authenticatedHost && authenticatedHost !== 'workbench';
        if (scoped && (reviewRunId || reviewed || params.retryOfSessionId || params.retryOfRunId || params.quotaOriginRunId || params.sessionId)) {
          const ownerKey = ['agy','antigravity'].includes(authenticatedHost) ? '' : authenticatedHost;
          const db = this.orchestrator.db ?? this.orchestrator._db;
          for (const sessionId of new Set([params.sessionId, params.retryOfSessionId].filter(Boolean).concat(''))) {
            const runIds = [...new Set([reviewRunId,reviewed,params.retryOfRunId,params.quotaOriginRunId].filter(Boolean))];
            if (!sessionId && !runIds.length) continue;
            if (!db?.call || !await db.call('ownsTargets', { ownerKey, sessionId, runIds }))
              throw Object.assign(new Error('当前宿主无法使用这条记录。'), { code: 'host-scope-denied' });
          }
        }
        const { _inheritedOwner, _verifiedAttribution, _verifiedOwner, _quotaRetry, ...input } = params;
        if (input.sourceIntent !== undefined) {
          await inheritSource(this.orchestrator.db ?? this.orchestrator._db, authenticatedHost, input);
        }
        if (scoped) input.hostKind = authenticatedHost === 'agy' ? 'antigravity' : authenticatedHost;
        const request = runParams(method, input);
        if (input.instructions !== undefined || input.templateId !== undefined) {
          if (method !== 'runs.start' || input.sessionId || input.template !== undefined ||
              typeof input.instructions !== 'string' || input.instructions.length > 4000 ||
              (input.templateId !== undefined && (typeof input.templateId !== 'string' ||
                !/^(cross-review|tpl_[\w-]+)$/.test(input.templateId)))) {
            throw Object.assign(new Error('请检查模板附加要求（最多 4000 字）。'), { code: 'invalid-params' });
          }
        }
        if (reviewed) {
          const pkg = await this.orchestrator.buildQuotaHandoffSummary({ runId: reviewed, mode: 'handoff' });
          const db = this.orchestrator.db ?? this.orchestrator._db;
          const source = await db.call('getSession', { sessionId: pkg.sessionId });
          if (!source) throw Object.assign(new Error('Handoff session unavailable.'), { code: 'session-not-found' });
          request[MEMORY_SOURCE] = source;
          if (!request.sessionId) request[HANDOFF_LINEAGE] = reviewed;
          if (!pkg.continuation?.canStartWritable) request.permission = 'read-only';
        }
        if (agyReview) await bindReviewModel(this.orchestrator, request, reviewRunId);
        reply = method === 'runs.fork' ? await this.orchestrator.fork(request) : await this.orchestrator.run(request);
        this.scheduleSnapshotPush();
      } else if (method === 'runs.enqueue') {
        reply = await this.orchestrator.enqueue(params);
      } else if (method === 'runs.steer') {
        reply = await this.orchestrator.steer(params);
      } else if (method === 'runs.queue.get') {
        reply = await this.orchestrator.getQueuedFollowUp(params);
      } else if (method === 'runs.queue.cancel') {
        reply = await this.orchestrator.cancelQueuedFollowUp(params);
      } else if (method === 'runs.queue.update') {
        reply = await this.orchestrator.updateQueuedFollowUp(params);
      } else if (method === 'runs.queue.retry') {
        reply = await this.orchestrator.retryQueuedFollowUp(params);
      } else if (method === 'runs.events') {
        const events = await this._reader(params.runId, isHostNativeRunId).getRunEvents({
          runId: params.runId,
          sinceSeq: Number(params.sinceSeq || 0)
        });
        reply = { runId: params.runId, events };
      } else if (method === 'runs.verify') {
        const { runId, output = false } = params;
        const host = authenticatedHost;
        const db = this.orchestrator.db ?? this.orchestrator._db;
        if (typeof runId !== 'string' || !runId || runId.trim() !== runId ||
            !host || (host !== 'workbench' && !await db.call('ownsTargets', {
              ownerKey: ['agy', 'antigravity'].includes(host) ? '' : host, sessionId: '', runIds: [runId]
            }))) {
          throw Object.assign(new Error('当前宿主无法查看这条记录。'), { code: 'host-scope-denied' });
        }
        const offset = Number.isSafeInteger(params.offset) && params.offset >= 0 ? params.offset : 0;
        const limit = Number.isSafeInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, 16384) : 16384;
        // Names are available in the detailed DB view. Keep output local until explicitly requested.
        const page = await readVerificationPage(this.orchestrator, {
          runId, offset, limit: output === true ? limit : 1, includeCommandOutputs: output !== true
        });
        const verification = page.verification && { ...toVerificationSummary(page.verification),
          workspaceScope: page.verification.workspaceScope, evidenceState: page.verification.evidenceState };
        reply = { found: page.found, configured: page.configured, verification,
          snapshot: page.snapshot, commands: (page.commands ?? []).slice(0, VERIFICATION_LIMITS.maxCommands).map(
            ({ index, label, commandPreview, status, durationMs, incomplete, truncated }) =>
              ({ index, label, commandPreview, status, durationMs, incomplete, truncated })),
          ...(output === true ? { text: page.text, nextOffset: page.nextOffset, totalChars: page.totalChars } : {}) };
      } else if (method === 'runs.prompt') {
        reply = await this._reader(params.runId, isHostNativeRunId).getRunPrompt({ runId: typeof params.runId === 'string' ? params.runId : '' });
      } else if (method === 'runs.abort') {
        reply = await this.orchestrator.abort({ runId: params.runId, pauseQueue: true });
        this.scheduleSnapshotPush();
      } else if (method === 'worktree.inspect') {
        const { sessionId, reviewProject } = params;
        const orch = this.orchestrator;
        let session = reviewProject === true ? await orch.db.call('getSession', { sessionId }) : null;
        if (session && !session.worktree) {
          reply = { sessionId, ...await reviewProjectState(orch, session.cwd, { shared: true }),
            activeRunInSession: orch.activeSessionRuns.has(sessionId) };
        } else {
          reply = await orch.inspectWorktree({
            sessionId,
            offset: Number(params.offset || 0),
            limit: Number(params.limit || 65536),
            expectedSnapshotHash: params.expectedSnapshotHash,
            maxLimit: 131_072
          });
          if (reviewProject === true && ['applied','merged','cleaned'].includes(reply.worktree?.status) && (!reply.cleaned || reply.landing)) {
            const state = reply.cleaned ? undefined : reply;
            reply = { ...reply, ...await reviewProjectState(orch, reply.worktree.source_cwd, { state }) };
          }
          if (!params.offset && !reply.verification && orch.db?.call) {
            session ??= await orch.db.call('getSession', { sessionId });
            reply = { ...reply, ...await verificationForDiff(orch, session?.latestRunId, reply) };
          }
        }
      } else if (method === 'worktree.apply') {
        reply = await this.orchestrator.applyWorktree(params);
        this.scheduleSnapshotPush();
      } else if (method === 'worktree.cleanup') {
        reply = await this.orchestrator.cleanupWorktree(params);
        this.scheduleSnapshotPush();
      } else if (method === 'storage.inventory') {
        reply = await this.orchestrator.storage.inventory(params);
      } else if (method === 'storage.cleanupWorktrees' || method === 'storage.cleanupBackups') {
        reply = method === 'storage.cleanupWorktrees'
          ? await this.orchestrator.storage.cleanupWorktrees(params)
          : await this.orchestrator.storage.cleanupBackups(params);
        this.scheduleSnapshotPush();
      } else if (method === 'settings.get') {
        reply = {
          settings: this.settingsStore?.get?.() || null,
          tamperedAlert: this.settingsStore?.tamperedAlert || null,
          modelCatalog: await this.orchestrator.getModelCatalog?.() || MODEL_CATALOG
        };
      } else if (method === 'settings.save') {
        reply = { settings: await updateSettings(this, params) };
        if (params.patch?.global?.showHostNativeSubagents !== undefined) this.scheduleSnapshotPush();
      } else if (method === 'probes.get') {
        reply = { probes: await this.orchestrator.probeBackends({ force: params?.force === true }) };
      } else if (method === 'status.get') {
        reply = this.buildStatusPayload ? await this.buildStatusPayload() : { ok: true };
        if (authenticatedHost === 'workbench' && this.orchestrator?.quotaSwitch) {
          reply = { ...reply, quotaSwitches: this.orchestrator.quotaSwitch.snapshot() };
        }
      } else if (method === 'usage.insights') {
        reply = this._getPricing().apply(await this.orchestrator.getUsageInsights({
          days: params?.days,
          backend: typeof params?.backend === 'string' ? params.backend.trim() : '',
          hostKind: typeof params?.hostKind === 'string' ? params.hostKind.trim() : ''
        }));
      } else if (method === 'usage.prices') {
        const pricing = this._getPricing();
        if (typeof params?.auto === 'boolean') pricing.setAuto(params.auto);
        reply = { pricing: params?.refresh === true ? await pricing.refresh() : pricing.status() };
      } else if (method === 'backend.scheduleQuotaReminder' || method === 'backend.cancelQuotaReminder') {
        const backend = typeof params.backend === 'string' ? params.backend.trim() : '';
        reply = method === 'backend.scheduleQuotaReminder'
          ? this.orchestrator.scheduleQuotaReminder(backend) : this.orchestrator.cancelQuotaReminder(backend);
      } else if (method === 'backend.refreshQuota') {
        const backend = typeof params.backend === 'string' ? params.backend.trim() : '';
        reply = typeof this.orchestrator.refreshBackendQuota === 'function'
          ? await this.orchestrator.refreshBackendQuota({ backend, force: params.force === true })
          : { ok: false, code: 'not-supported', error: '当前守护进程不支持刷新额度。' };
        this.scheduleSnapshotPush();
      } else if (method === 'backend.clearCooldown') {
        reply = this.orchestrator.clearBackendCooldown
          ? this.orchestrator.clearBackendCooldown(typeof params.backend === 'string' ? params.backend.trim() : '')
          : { ok: true, cleared: false, backendHealth: {} };
        this.scheduleSnapshotPush();
      } else if (method === 'codex.remind.status' || method === 'codex.remind.set') {
        reply = await codexReminder(method === 'codex.remind.status' ? 'status' : params.enabled ? 'install' : 'uninstall');
      } else if (method === 'claude.wake.status' || method === 'claude.wake.set') {
        reply = await claudeWake(method === 'claude.wake.status' ? 'status' : params.enabled === true ? 'install' : 'uninstall');
      } else if (method.startsWith('gemini.space.')) {
        const backend = this.orchestrator?.backends?.['gemini-desktop'];
        const enabled = backend?.enabled !== false && this.settingsStore?.get?.()?.platforms?.['gemini-desktop']?.enabled !== false;
        if (enabled && method === 'gemini.space.status' && typeof backend?.spaceStatus === 'function') {
          reply = await backend.spaceStatus();
        } else if (enabled && method === 'gemini.space.isolate' && typeof backend?.isolateSpace === 'function') {
          reply = timing ? await backend.isolateSpace(timing) : await backend.isolateSpace();
        } else if (enabled && method === 'gemini.space.recall' && typeof backend?.recallSpace === 'function') {
          reply = timing ? await backend.recallSpace(timing) : await backend.recallSpace();
        } else {
          reply = { ok: false, code: 'not-supported', message: '当前环境不支持 Gemini 桌面空间切换。' };
        }
      } else if (connector) {
        const backend = this.orchestrator?.backends?.['gemini-desktop'];
        const action = method.slice('gemini.'.length);
        const disabled = action === 'prepareConnector' && (this.orchestrator?.stopping || backend?.enabled === false
          || this.settingsStore?.get?.()?.platforms?.['gemini-desktop']?.enabled === false);
        if (disabled || typeof backend?.[action] !== 'function') reply = { ok: false, code: 'not-supported' };
        else if (action === 'connectorSetupStatus') reply = { ok: true, state: backend.connectorSetupStatus() };
        else reply = await backend[action]();
      } else if (method === 'gemini.authorizeFolder' || method === 'gemini.folderAuthorization') {
        const gemini = this.orchestrator?.backends?.['gemini-desktop'];
        if (typeof gemini?.authorizeFolder !== 'function') {
          reply = { ok: false, code: 'not-supported', message: '当前后台不支持授权文件夹。' };
        } else if (method === 'gemini.authorizeFolder') {
          reply = gemini.authorizeFolder(params.path, { activate: this.activateGemini || activateRunningGemini });
        } else {
          const recent = params.suggest === true
            ? (await this.orchestrator.list({ excludeArchived: true, limit: 80 })).sessions.map(row => row.cwd) : null;
          reply = { ok: true, state: gemini.folderAuthorizationStatus(), ...(recent && { suggest: suggestFolders(recent), home: homedir() }) };
        }
      } else if (method === 'slots.releaseIsolated') {
        if (typeof this.orchestrator?.releaseIsolatedSlots !== 'function') {
          throw Object.assign(new Error('Method slots.releaseIsolated is not mounted.'), { code: 'method-not-found' });
        }
        reply = await this.orchestrator.releaseIsolatedSlots(params || {});
        this.scheduleSnapshotPush();
      } else if (method === 'daemon.restartIfIdle') {
        reply = this.requestIdleRestart
          ? await this.requestIdleRestart({
              force: params?.force === true,
              excludeRpc: sess?.excludeRpc || null,
              excludeWeb: sess?.excludeWeb || null
            })
          : { ok: false, restarting: false, reason: 'not-supported' };
      } else if (method === 'update.status') {
        const svc = this._getUpdateCheckService();
        const dismissVersion = typeof params?.dismissVersion === 'string' && params.dismissVersion.length <= 64
          ? params.dismissVersion : undefined;
        const dismissedVersion = typeof params?.dismissedVersion === 'string' && params.dismissedVersion.length <= 64
          ? params.dismissedVersion : undefined;
        reply = await svc.getStatus({
          autoCheck: params?.autoCheck === true,
          ...(dismissVersion !== undefined ? { dismissVersion } : {}),
          ...(dismissedVersion !== undefined ? { dismissedVersion } : {}),
          ...(typeof params?.autoCheckDaily === 'boolean' ? { autoCheckDaily: params.autoCheckDaily } : {})
        });
      } else if (method === 'update.check') {
        const svc = this._getUpdateCheckService();
        const dismissVersion = typeof params?.dismissVersion === 'string' && params.dismissVersion.length <= 64
          ? params.dismissVersion : undefined;
        reply = await svc.check({
          manual: params?.manual !== false,
          ...(dismissVersion !== undefined ? { dismissVersion } : {}),
          ...(typeof params?.autoCheckDaily === 'boolean' ? { autoCheckDaily: params.autoCheckDaily } : {})
        });
      } else if (method === 'onboarding.status') {
        reply = await getOnboardingStatus({
          orchestrator: this.orchestrator,
          settingsStore: this.settingsStore,
          macAgentController: this.macAgentController,
          dataDir: this.orchestrator?.paths?.root,
          force: params?.force === true
        });
      } else if (method === 'onboarding.dismiss') {
        const next = dismissOnboarding(this.orchestrator?.paths?.root);
        reply = { ok: true, state: next.state };
      } else if (method === 'onboarding.trial') {
        reply = await startTrialRun({
          orchestrator: this.orchestrator,
          settingsStore: this.settingsStore,
          macAgentController: this.macAgentController,
          dataDir: this.orchestrator?.paths?.root,
          retryBackend: typeof params?.retryBackend === 'string' ? params.retryBackend : '',
          uiLanguage: typeof params?.uiLanguage === 'string' ? params.uiLanguage : ''
        });
        this.scheduleSnapshotPush();
      } else if (method === 'gemini.access.request') {
        markGeminiAsked(this.orchestrator?.paths?.root);
        const backend = this.orchestrator?.backends?.['gemini-desktop'];
        if (typeof backend?.requestAccess === 'function') {
          reply = await backend.requestAccess();
        } else {
          reply = { ok: false, code: 'not-supported' };
        }
      } else if (method === 'gemini.access.reveal') {
        const backend = this.orchestrator?.backends?.['gemini-desktop'];
        if (typeof backend?.revealAccessTarget === 'function') {
          reply = await backend.revealAccessTarget();
        } else {
          reply = { ok: false, code: 'not-supported' };
        }
      } else {
        throw new Error(`Unsupported RPC method: ${method}`);
      }
      // Session refreshes and preferences replace the UI's entire capability map.
      if (this.serviceCapabilities && (method === 'status.get' || reply?.capabilities)) {
        reply.capabilities = { ...reply.capabilities, ...this.serviceCapabilities };
      }
    } catch (err) {
      // backend.refreshQuota always answers in its own shape, even when the owner daemon is unreachable.
      if (method === 'backend.refreshQuota') {
        reply = { ok: false, code: typeof err?.code === 'string' && err.code ? err.code : 'rpc-error', error: '刷新额度失败。' };
      } else {
        const safeConflict = (err?.code === 'cwd-write-conflict' || err?.code === 'quota-retry-conflict')
          ? sanitizeConflict(err?.conflict)
          : null;
        reply = {
          error: err?.message || String(err),
          ...(Number.isFinite(err?.retryAfterMs) ? {retryAfterMs:err.retryAfterMs} : {}),
          ...(Number.isFinite(err?.resetAtMs) ? { resetAtMs: err.resetAtMs } : {}),
          ...(typeof err?.resetLabel === 'string' && err.resetLabel ? { resetLabel: err.resetLabel } : {}),
          ...(typeof err?.backend === 'string' && err.backend ? { backend: err.backend } : {}),
          code: err?.code || 'rpc-error',
          ...(safeConflict ? { conflict: safeConflict } : {}),
          ...(Array.isArray(err?.ignoredFiles) ? { ignoredFiles: err.ignoredFiles } : {}),
          ...(Number.isFinite(err?.ignoredFileCount) ? { ignoredFileCount: err.ignoredFileCount } : {}),
          ...(typeof err?.ignoredFilesTruncated === 'boolean' ? { ignoredFilesTruncated: err.ignoredFilesTruncated } : {}),
          ...(Array.isArray(err?.overlappingDirtyFiles) ? { overlappingDirtyFiles: err.overlappingDirtyFiles } : {}),
          ...(Number.isFinite(err?.targetDirtyCount) ? { targetDirtyCount: err.targetDirtyCount } : {})
        };
      }
    }
    try {
      await sess.sendRpcReply(id, reply, contextId);
    } catch (err) {
      // Never leave the page waiting for a 20s timeout: deliver an explicit small error reply instead
      try {
        await sess.sendRpcReply(id, {
          error: `RPC 回复投递失败（${method}）：${err?.message || String(err)}`,
          code: 'rpc-reply-failed'
        }, contextId);
      } catch {}
    }
  }

}
