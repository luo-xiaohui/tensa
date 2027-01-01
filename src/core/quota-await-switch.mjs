import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PERMISSION_LEVELS } from '../shared/constants.mjs';
import { failureHint } from '../shared/failure-guide.mjs';
import { geminiNotBegun, intactQuotaPrompt, quotaHandoffRequest, quotaResumeMode, quotaResumeRequest } from '../shared/quota-resume.mjs';
import { redactText } from '../shared/redact.mjs';
import { quotaModel } from '../shared/gemini-models.mjs';
import { inferModelFamily } from '../shared/handoff-contract.mjs';
import { activateRunningGemini } from './gemini-activate.mjs';
import { validManagedTarget } from './host-scope.mjs';
import { runParams } from './ui-run-params.mjs';

const TTL = 2 * 60 * 60_000;
const WATCH_MS = 2000;
export const SWITCH_BACKENDS = ['codex', 'claude', 'agy', 'gemini-desktop'];
const NAMES = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity CLI', 'gemini-desktop': 'Gemini' };

/** Gemini keeps its accounts itself. CC Switch keeps those of the three command line tools. */
async function openSwitch(backend) {
  if (backend !== 'gemini-desktop') return void await promisify(execFile)('/usr/bin/open', ['-a', 'CC Switch'], { timeout: 10_000 });
  // Starting Gemini is left to the user, who may have a launcher of their own for it.
  const reply = await activateRunningGemini();
  if (!reply.ok) throw new Error(reply.message);
}
export const CHECK_QUOTA_SWITCH = Symbol('checkQuotaSwitch');

export class QuotaAwaitSwitch {
  constructor(orch, { open = openSwitch, now = Date.now, watchMs = WATCH_MS } = {}) {
    this.orch = orch;
    this.open = open;
    this.now = now;
    this.watchMs = watchMs;
    this.seen = new Map();
    this.syncedFp = {};
    this.guard = orch.quotaGuard;
    this.intents = this.guard.switchIntents;
    this.opening = new Map();
    this.pending = new Map();
    this.results = new Map();
    this.drain = Promise.resolve();
    this.expire();
  }

  restore(reading) {
    for (const item of this.intents.values()) {
      void this.source(item).then(source => {
        if (!source && this.intents.get(item.runId) === item) this.cancel(item.runId);
      }).catch(() => {});
    }
    // A crash may have persisted the new account before its probe completed.
    if (reading?.state === 'known' && [...this.intents.values()].some(i => i.backend === 'codex' && i.accountFp !== reading.fp)) {
      void this.orch.codexQuotaSync.requestProbe({ reason: 'restore' }).catch(() => {});
    }
  }

  expire() {
    clearTimeout(this.timer);
    const now = this.now();
    let next = Infinity;
    let changed = false;
    for (const { runId, clickedAt } of this.intents.values()) {
      if (clickedAt > now || clickedAt + TTL <= now) {
        this.intents.delete(runId);
        changed = true;
      } else next = Math.min(next, clickedAt + TTL);
    }
    if (changed) this.changed();
    if (Number.isFinite(next)) {
      this.timer = setTimeout(() => this.expire(), next - now);
      this.timer.unref();
    }
  }

  changed(persist = true) {
    this.guard._changed({ persist });
    this.orch.eventBus?.notifyQuotaSwitchChange?.();
  }

  cancel(runId) {
    this.opening.delete(runId);
    const removed = this.intents.delete(runId);
    if (this.results.delete(runId) || removed) this.changed(removed);
    return { ok: true };
  }

  clearSession(sessionId) {
    for (const entries of [this.opening, this.intents, this.results]) {
      for (const [id, item] of entries) if (item.sessionId === sessionId) this.cancel(id);
    }
  }

  snapshot() {
    this.expire();
    const rows = new Map(this.results);
    for (const { runId, sessionId } of this.intents.values()) if (!rows.has(runId)) rows.set(runId, { state: 'waiting', sessionId });
    return Object.fromEntries(rows);
  }

  async source({ runId, sessionId }) {
    const db = this.orch.db;
    const [run, receipt, session] = await Promise.all([
      db.call('getRun', { runId }),
      db.call('getQuotaRetryReceipt', { sourceRunId: runId }),
      db.call('getSession', { sessionId })
    ]);
    if (receipt || !SWITCH_BACKENDS.includes(session?.backend) || session.archived || session.status === 'archived' ||
        session.latestRunId !== runId || run?.sessionId !== sessionId || run.status !== 'paused_quota') return null;
    return { session, run };
  }

  async wait(params) {
    const { runId, sessionId } = params;
    if (!validManagedTarget(runId) || !validManagedTarget(sessionId)) throw new Error('请重新选择暂停的任务。');
    if (this.intents.get(runId)?.sessionId === sessionId && this.results.get(runId)?.state !== 'full') return { ok: true };
    const pending = this.pending.get(runId);
    if (pending) {
      if (pending.sessionId !== sessionId) throw new Error('请重新选择暂停的任务。');
      return pending.promise;
    }
    const promise = this.openAndWait(params).finally(() => this.pending.delete(runId));
    this.pending.set(runId, { sessionId, promise });
    return promise;
  }

  async openAndWait({ runId, sessionId, permission = '', notifyOnComplete = false }) {
    if (permission !== '' && !PERMISSION_LEVELS.includes(permission)) throw new Error('请重新选择暂停的任务。');
    const { backend } = await this.orch.db.call('getSession', { sessionId }) ?? {};
    if (!SWITCH_BACKENDS.includes(backend)) throw new Error('这个后端不支持切号后自动继续。');
    const reading = this.orch.checkBackendAccount(backend, { force: true, reason: 'await-switch' });
    if (reading?.state !== 'known' || !reading.fp || (backend === 'codex' && reading.mode !== 'chatgpt')) {
      throw new Error(backend === 'codex' ? '请使用可识别的 Codex ChatGPT 账号，API Key 模式无法自动继续。'
        : `认不出 ${NAMES[backend]} 现在用的是哪个账号，切号后请手动继续。`);
    }
    const item = { runId, sessionId, backend, accountFp: reading.fp, clickedAt: this.now(), permission, notifyOnComplete: notifyOnComplete === true };
    this.opening.set(runId, item);
    try {
      const source = await this.source(item);
      if (!source) throw new Error('该任务已恢复或不再是会话最新的暂停任务。');
      const { run, session } = source;
      const { canResumeAfterQuota, wasBlockedBeforeStart } = quotaResumeMode(session, run);
      const summary = await this.summary(item, session, run);
      // A thread that exists already holds the original task and its pictures. Only a replay needs them again.
      if (!summary && (!canResumeAfterQuota || wasBlockedBeforeStart || backend === 'gemini-desktop')) {
        if (run.hasImages || (run.turn === 1 && session.startFingerprint?.hasImages)) {
          throw new Error('本轮原任务包含图片附件，无法自动继续，请携带附件重新派发。');
        }
        intactQuotaPrompt(await this.orch.db.call('getRunPrompt', { runId }));
      }
      if (this.opening.get(runId) !== item) return { ok: false };
      try {
        await this.open(backend);
      } catch (error) {
        this.cancel(runId);
        throw new Error(backend === 'gemini-desktop' ? error.message : '没能打开 CC Switch，请手动切换账号后点「已切号，继续」');
      }
      if (this.opening.get(runId) !== item || this.orch.stopping) return { ok: false };
      this.results.delete(runId);
      this.intents.set(runId, item);
      this.expire();
      this.changed();
      this.watch();
      return { ok: true };
    } finally {
      if (this.opening.get(runId) === item) this.opening.delete(runId);
      // The user can switch while open is still returning.
      if (!this.opening.size && this.syncedFp.codex) this.synced(this.syncedFp.codex);
    }
  }

  /** Without another probe a task would wait until some other task happens to report the quota. */
  probeAgain(at) {
    clearTimeout(this.probeTimer);
    if (!this.intents.size) return;
    this.probeTimer = setTimeout(() => {
      this.expire();
      if (this.intents.size) void this.orch.codexQuotaSync.requestProbe({ reason: 'await-switch' }).catch(() => {});
    }, Math.max(0, Number.isFinite(at) ? at - this.now() : 0) + 50);
    this.probeTimer.unref();
  }

  /** The other three have nothing that reports a switch or a quota, so look while somebody is waiting. */
  watch() {
    clearTimeout(this.watchTimer);
    const backends = new Set([...this.intents.values()].map(item => item.backend).filter(backend => backend !== 'codex'));
    if (!backends.size || this.orch.stopping) return;
    this.watchTimer = setTimeout(() => {
      for (const backend of backends) {
        const reading = this.orch.checkBackendAccount(backend, { force: true, reason: 'await-switch' });
        const fp = reading?.state === 'known' ? reading.fp : '';
        // Seen twice: a switch may write its files one after another.
        // Also asks again now and then, for an account that was out of quota or a service that restarted. The sync spaces it out.
        // The settings page has no model identity. Only a real model cooldown can hold a Gemini retry.
        const sync = backend !== 'gemini-desktop' && this.orch.quotaSyncs?.[backend];
        if (sync && fp && [...this.intents.values()].some(item => item.backend === backend && item.accountFp !== fp)) {
          void sync.requestProbe({ reason: 'await-switch' }).catch(() => {});
        }
        const asking = sync && ['idle', 'probing', 'deferred-busy'].includes(this.guard.getQuotaSync(backend).state);
        if (fp && this.seen.get(backend) === fp && !asking) this.synced(fp, backend);
        this.seen.set(backend, fp);
      }
      this.watch();
    }, this.watchMs);
    this.watchTimer.unref();
  }

  synced(fp, backend = 'codex') {
    this.syncedFp[backend] = fp;
    if (!this.intents.size || this.opening.size) return;
    this.drain = this.drain.then(async () => {
      this.expire();
      for (const item of [...this.intents.values()].sort((a, b) => a.clickedAt - b.clickedAt)) {
        if (item.backend !== backend || item.accountFp === fp || this.intents.get(item.runId) !== item) continue;
        await this.resume(item, fp);
      }
    });
  }

  /** Gemini keeps a conversation with the account that began it, so another account starts a new one from a summary. */
  async summary({ backend, runId, sessionId }, session, run) {
    if (backend !== 'gemini-desktop' || (run.turn === 1 && geminiNotBegun(run))) return null;
    const summary = await this.orch.buildQuotaHandoffSummary({ sessionId, runId, mode: 'quota' });
    if (!summary?.summaryPrompt || summary.originalPromptIntact === false) {
      throw new Error('原任务的内容不完整，请切号后用「带摘要另开」核对再继续。');
    }
    return summary.summaryPrompt;
  }

  readiness(item, fp) {
    if (item.backend !== 'codex') {
      const reading = this.orch.checkBackendAccount(item.backend, { force: true, reason: 'auto-resume' });
      if (this.orch.stopping || reading?.fp !== fp || this.intents.get(item.runId) !== item || this.now() >= item.clickedAt + TTL) return 'waiting';
      // Antigravity CLI has a second quota for the models of others. Only that of the default model is read.
      const family = model => inferModelFamily(item.backend, model || '');
      const other = item.backend === 'agy' && family(item.sessionModel) !== family(this.orch.settingsStore?.get?.()?.platforms?.agy?.defaultModel);
      const quota = item.backend !== 'gemini-desktop' && !other && this.guard.getQuotaSync(item.backend).state === 'synced' ? this.guard.rateLimits.get(item.backend) : null;
      // Where the quota cannot be read, the task goes on. If there is none left it pauses again and the banner is back.
      return this.guard.getActive(item.backend, this.now(), item.model)
        || (quota?.accountFp === fp && quota.windows.some(w => w.usedPercent >= 100 && !(w.resetAtMs && w.resetAtMs <= this.now()))) ? 'full' : 'ready';
    }
    const sync = this.orch.codexQuotaSync;
    const reading = sync.check({ force: true, reason: 'auto-resume' });
    const now = this.now();
    if (this.orch.stopping || sync.disposed || sync.inflight || sync.pendingReprobe || sync.pendingAfterIdle ||
        reading?.state !== 'known' || reading.mode !== 'chatgpt' || reading.fp !== fp ||
        this.guard.currentAccountFp('codex') !== fp || this.guard.getQuotaSync('codex').state !== 'synced' ||
        this.intents.get(item.runId) !== item || now >= item.clickedAt + TTL) return 'waiting';
    const quota = this.guard.rateLimits.get('codex');
    if (quota?.accountFp !== fp || quota.updatedAt < item.clickedAt || !quota.windows.length ||
        this.guard.getSnapshot(['codex'], now).codex.quota?.stale ||
        quota.windows.some(w => w.resetAtMs && w.resetAtMs <= now)) return 'waiting';
    return this.guard.getActive('codex', now) || quota.windows.some(w => w.usedPercent >= 100) ? 'full' : 'ready';
  }

  async resume(item, fp) {
    const { runId, sessionId } = item;
    try {
      const source = await this.source(item);
      if (this.intents.get(runId) !== item) return;
      if (!source) return this.cancel(runId);
      item.model = quotaModel(item.backend, source.session.model);
      item.sessionModel = source.session.model;
      const state = this.readiness(item, fp);
      if (state === 'waiting') return;
      if (state === 'full') {
        if (this.results.get(runId)?.state === state) return;
        this.results.set(runId, { runId, sessionId, state });
        this.changed(false);
        return;
      }
      const summary = await this.summary(item, source.session, source.run);
      const { method, params } = summary ? quotaHandoffRequest(source.session, source.run, { ...item, text: summary })
        : quotaResumeRequest(source.session, source.run, { ...item, model: '', sessionModel: undefined, ...(item.backend === 'gemini-desktop' && { canResumeAfterQuota: false }) });
      const request = runParams(method, params);
      // Worktree preparation can outlive a cancellation or another account switch.
      request[CHECK_QUOTA_SWITCH] = () => {
        if (this.readiness(item, fp) !== 'ready') throw Object.assign(new Error('切号状态已变更。'), { code: 'switch-changed' });
      };
      const reply = method === 'runs.fork' ? await this.orch.fork(request) : await this.orch.run(request);
      if (!reply?.runId || !reply.sessionId) throw new Error(reply?.error || '守护进程未确认恢复续跑。');
      this.intents.delete(runId);
      this.results.set(runId, { runId, sessionId, state: 'accepted', sourceRunId: runId, targetSessionId: reply.sessionId, targetRunId: reply.runId });
    } catch (err) {
      if (this.intents.get(runId) !== item || err.code === 'switch-changed' || this.orch.stopping) return;
      this.intents.delete(runId);
      const error = failureHint(err.code, err.message) || redactText(err.message || '请手动继续。').slice(0, 200);
      this.results.set(runId, { runId, sessionId, state: 'failed', error });
    }
    this.changed();
  }
}
