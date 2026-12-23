import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { suggestFolders } from '../backends/gemini-desktop/folder-authorization.mjs';
import { OVERVIEW_LIMIT } from '../shared/overview.mjs';
import { MODEL_CATALOG } from '../shared/profiles.mjs';
import { LIMITS } from '../shared/constants.mjs';
import { compareOverview, compareRecent, isHostNativeRunId, isHostNativeSessionId } from './host-native-subagents.mjs';
import { panelPreferences } from './host-scope.mjs';
import { collectRecentWorkspaces } from './recent-workspaces.mjs';
import { readConversationTitles } from './conversation-titles.mjs';
import { sendMacNotification } from './notifications.mjs';
import { AttentionDismissals } from './attention-dismissals.mjs';
import { ModelPricingService } from './model-pricing.mjs';
import { UpdateCheckService } from './update-check-service.mjs';

export const VALID_UI_HOST_KINDS = Object.freeze(['workbench', 'antigravity', 'claude', 'codex']);

export const SUPPORTED_UI_RPC_METHODS = Object.freeze([
  'clipboard.copy',
  'nativeSubagents.report',
  'panel.preferences',
  'workspaces.recent',
  'workspaces.pickDirectory',
  'attention.activateTarget',
  'notifications.test',
  'sessions.list',
  'sessions.detail',
  'sessions.handoffSummary',
  'sessions.archive',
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
  'gemini.authorizeFolder',
  'gemini.folderAuthorization',
  'slots.releaseIsolated',
  'daemon.restartIfIdle',
  'update.status',
  'update.check'
]);

export const isMutation = method => /^(sessions\.(archive|clearFinished|dismissAttention)|runs\.(start|enqueue|steer|fork|abort|queue\.(cancel|retry|update))|worktree\.(cleanup|apply)|storage\.(cleanupWorktrees|cleanupBackups)|settings\.save|backend\.(clearCooldown|scheduleQuotaReminder|cancelQuotaReminder|refreshQuota)|gemini\.authorizeFolder|slots\.releaseIsolated|daemon\.restartIfIdle)$/.test(method);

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

const FROM_UI_SYM = Symbol.for('tensa.fromUi');
function markFromUi(obj) {
  Object.defineProperty(obj, FROM_UI_SYM, { value: true, enumerable: false, configurable: true });
  return obj;
}

function runParams(method, { hostKind, ownerKey, conversationId, trustedUiWake, ...params }) {
  const resume = Boolean(String(params.sessionId || '').trim());
  const retrySid = String(params.retryOfSessionId || '').trim();
  const normalized = retrySid ? { ...params, retryOfSessionId: retrySid } : params;
  const canWake = normalized.notifyOnComplete === true && (resume || Boolean(retrySid))
    && (hostKind === undefined || hostKind === 'antigravity' || hostKind === 'workbench');
  const wake = canWake ? { notifyOnComplete: true, noNativeWake: false, trustedUiWake: true }
    : { notifyOnComplete: false, noNativeWake: true };
  if (method === 'runs.fork') return markFromUi({ ...normalized, ...wake });
  const request = { ...normalized, waitMs: 0, notifyOnComplete: false };
  if (resume) return markFromUi({ ...request, ...wake });
  if (retrySid) {
    // Let 2A/2C inherit verified ownerKey & conversationId from the source session instead of
    // clearing conversationId or overwriting ownerKey for Codex/Claude.
    return markFromUi({ ...request, ...wake });
  }
  if (hostKind === undefined) return markFromUi({ ...request, conversationId });
  if (!VALID_UI_HOST_KINDS.includes(hostKind)) {
    throw Object.assign(new Error('Invalid UI host kind.'), { code: 'invalid-host-kind' });
  }
  if (hostKind === 'antigravity') {
    return markFromUi({ ...request, ownerKey: '', conversationId: typeof conversationId === 'string' ? conversationId : '' });
  }
  return markFromUi({ ...request, ownerKey: hostKind, noNativeWake: true, conversationId: '' });
}

// NSRunningApplication operates on an existing process handle. Even if it exits
// during activation, macOS never receives a request to launch an application.
export async function activateRunningGemini(execute = promisify(execFile)) {
  const script = `ObjC.import('AppKit');
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.google.GeminiMacOS');
    Number(apps.count) === 0 ? 'missing' : (apps.objectAtIndex(0).activateWithOptions(3) ? 'activated' : 'failed');`;
  const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000 });
  if (stdout.trim() === 'missing') return { ok: false, code: 'gemini-not-running', message: 'Gemini 未运行，请先手动打开。' };
  if (stdout.trim() !== 'activated') return { ok: false, code: 'activation-failed', message: '未能激活 Gemini 窗口。' };
  return { ok: true, mode: 'gemini-desktop' };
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

  async invoke({method,params}, callContext = {}) {
    let reply;
    await this._handleRpc({sendRpcReply: (_id, value) => { reply = value; }, ...callContext}, {id:1,method,params});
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

  _withConversationTitles(page) {
    if (!page?.sessions?.length) return page;
    const dismissals = this._attention();
    if (dismissals?.items.size) {
      page = { ...page, sessions: page.sessions.map(s => {
        const attentionDismissedRunId = dismissals.runFor(s.sessionId);
        return attentionDismissedRunId ? { ...s, attentionDismissedRunId } : s;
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

  async listSessions(params) {
    const managed = await this.orchestrator.list(params);
    if (!this._nativeEnabled()) return this._withConversationTitles(managed);
    const limit = Math.min(Number(params.limit) || 60, LIMITS.MAX_LIST_LIMIT);
    const native = await this.hostNativeSubagents.list({ ...params, limit, chronological: true });
    if (!native.sessions.length) return this._withConversationTitles(managed);
    const rows = [...managed.sessions, ...native.sessions].sort(compareRecent);
    const sessions = rows.slice(0, limit);
    const last = sessions.at(-1);
    const more = managed.nextCursor || native.hasMore || rows.length > limit;
    return this._withConversationTitles({ ...managed, sessions, nextCursor: more && last ? `${last.updatedAt}:${last.sessionId}` : null });
  }

  async _overviewPage(params) {
    return this._withConversationTitles(await this._readOverviewPage(params));
  }

  async _readOverviewPage(params) {
    if (this.remote) return this.remote('ui.snapshot', { ...params, currentOnly: true });
    const page = await this.orchestrator.list(params);
    if (!this._nativeEnabled()) return page;
    const native = await this.hostNativeSubagents.list(params);
    return { ...page, sessions: mergeOverview(page.sessions, native.sessions) };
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
        const page = await this.orchestrator.list({ ...filters, activeOnly: true, excludeArchived: includeArchived !== true, limit: 100, cursor });
        rows.push(...(page.sessions || []));
        cursor = page.nextCursor;
      } while (cursor);
      return rows;
    };
    const [recent, active, archived, current] = await Promise.all([
      this._readOverviewPage({ ...filters, excludeArchived: true, limit }),
      activePages(),
      includeArchived === true ? this._readOverviewPage({ ...filters, status: 'archived', limit }) : null,
      conversationId ? this._readOverviewPage({ ...filters, conversationId, excludeArchived: true, includeCleanedWorktree: true, limit }) : null
    ]);
    return this._withConversationTitles({ ...recent, sessions: mergeOverview(recent.sessions, current?.sessions, active, archived?.sessions) });
  }

  async _handleRpc(sess, payload, contextId) {
    if (this.stopped || !payload?.id || !payload?.method) return;
    const { id, method, params = {} } = payload;
    let reply;
    try {
      if ((isMutation(method) || method.startsWith('worktree.') || method === 'runs.queue.get') &&
          method !== 'sessions.archive' &&
          [params.sessionId, params.runId, params.parentSessionId, params.sourceSessionId, params.retryOfSessionId, params.queueId].some(nativeTarget)) {
        throw Object.assign(new Error('Host-native subagent sessions are read-only.'), { code: 'host-native-read-only' });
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
        reply = await this.remote('ui.rpc', {method, params});
        if (method === 'sessions.list') reply = this._withConversationTitles(reply);
        if (revision) reply.revision = revision;
        if (isMutation(method) || (method === 'nativeSubagents.report' && reply?.changed)) this.scheduleSnapshotPush();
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
        sendMacNotification('Tensa · 测试通知', '点击通知切回对应主 Agent，或展开点「在控制台查看」。', {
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
      } else if (method === 'sessions.handoffSummary') {
        reply = await this.orchestrator.buildQuotaHandoffSummary({
          sessionId: params.sessionId, mode: params?.mode === 'context' ? 'context' : 'quota'
        });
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
        } else {
          reply = await this.orchestrator.archiveSession({
            sessionId: params.sessionId,
            archived: params.archived
          });
        }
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
            reply = { ok: true, clearedCount: clearedSessionIds.length, clearedSessionIds };
          }
        }
        if (method==='sessions.clearFinished') this.scheduleSnapshotPush();
      } else if (method === 'runs.start' || method === 'runs.fork') {
        const request = runParams(method, params);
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
      } else if (method === 'runs.prompt') {
        reply = await this._reader(params.runId, isHostNativeRunId).getRunPrompt({ runId: typeof params.runId === 'string' ? params.runId : '' });
      } else if (method === 'runs.abort') {
        reply = await this.orchestrator.abort({ runId: params.runId, pauseQueue: true });
        this.scheduleSnapshotPush();
      } else if (method === 'worktree.inspect') {
        reply = await this.orchestrator.inspectWorktree({
          sessionId: params.sessionId,
          offset: Number(params.offset || 0),
          limit: Number(params.limit || 65536),
          expectedSnapshotHash: params.expectedSnapshotHash,
          maxLimit: 131_072
        });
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
        const updated = this.settingsStore.update(params.patch || {}, params.expectedVersion);
        this.orchestrator.onSettingsUpdated?.(updated);
        reply = { settings: updated };
        if (params.patch?.global?.showHostNativeSubagents !== undefined) this.scheduleSnapshotPush();
      } else if (method === 'probes.get') {
        reply = { probes: await this.orchestrator.probeBackends({ force: params?.force === true }) };
      } else if (method === 'status.get') {
        reply = this.buildStatusPayload ? await this.buildStatusPayload() : { ok: true };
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
      } else {
        throw new Error(`Unsupported RPC method: ${method}`);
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
