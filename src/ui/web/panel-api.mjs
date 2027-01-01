import { t } from '../../i18n/ui.mjs';

// Keep the embedded view on host-mediated resources and negotiated MCP tools.
// It never exchanges browser tickets or talks to the loopback HTTP service.
const tools = { 'runs.start':'subagent_run', 'runs.abort':'subagent_abort', 'runs.fork':'subagent_fork' };
const optionalReads = ['panel.settings','usage.insights','claude.wake.status','codex.remind.status','templates.list','templates.resolve','workspaces.recent','workspaces.gitStatus','sessions.previewArchive','runs.handoff','sessions.handoffSummary'];
const actions = {
  'runs.steer': ({sessionId,itemId,expectedRevision,expectedRunId,commandId}) => ({sessionId,itemId,expectedRevision,expectedRunId,commandId}),
  'runs.queue.update': ({sessionId,itemId,expectedRevision,prompt}) => ({sessionId,itemId,expectedRevision,prompt}),
  'sessions.archive': ({sessionId,archived}) => ({sessionId,archived}),
  'sessions.clearFinished': ({conversationId,expectedDigest}) => ({conversationId,expectedDigest}),
  'worktree.apply': ({sessionId,mode,expectedSnapshotHash,expectedTargetHead,expectedTargetRef,commitMessage,allowDirtyNonOverlapping}) =>
    ({sessionId,mode,expectedSnapshotHash,expectedTargetHead,expectedTargetRef,commitMessage,allowDirtyNonOverlapping}),
  'worktree.cleanup': ({sessionId,force,expectedSnapshotHash,expectedCleanupHash}) => ({sessionId,force,expectedSnapshotHash,expectedCleanupHash}),
  'worktree.cleanupMissing': ({sessionId}) => ({sessionId}),
  'quota.awaitSwitch': ({sessionId,runId,permission}) => ({sessionId,runId,...(permission && {permission})}),
  'quota.cancelAwaitSwitch': ({sessionId,runId}) => ({sessionId,runId}),
  'quota.resume': ({sessionId,runId,permission,idempotencyKey,hitAt}) => ({sessionId,runId,permission,idempotencyKey,hitAt}),
  'quota.resumeOtherModel': ({sessionId,runId,permission,idempotencyKey}) => ({sessionId,runId,permission,idempotencyKey}),
  'attention.activateTarget': ({sessionId}) => ({sessionId}),
  'backend.refreshQuota': ({backend}) => ({backend}),
  'backend.scheduleQuotaReminder': ({backend}) => ({backend}),
  'backend.cancelQuotaReminder': ({backend}) => ({backend}),
  'handoff.start': p => Object.fromEntries(Object.entries({
    sessionId: p.retryOfSessionId || p.worktreeFromSessionId, runId: p.handoffSourceRunId,
    originRunId: p.quotaOriginRunId, backend: p.backend, permission: p.permission,
    prompt: p.prompt, model: p.model, effort: p.effort, worktree: p.worktree,
    worktreeBase: p.worktreeBase, verifyCommands: p.verifyCommands, allowWebSearch: p.allowWebSearch, cwd: p.cwd,
    expectedSnapshotHash: p.expectedSnapshotHash, hitAt: p.expectedCooldownHitAt, idempotencyKey: p.idempotencyKey
  }).filter(([, value]) => value != null && (typeof value !== 'string' || value.trim())))
};
const reads = new Set(['panel.preferences','sessions.list','sessions.detail','runs.events','runs.prompt','runs.verify','runs.queue.get','worktree.inspect']);
// Queueing goes through the same public tool, with its own operation.
const followUps = {
  'runs.steer': ({sessionId,prompt,expectedRunId,commandId,permission}) => {
    if (!prompt || !expectedRunId) unavailable();
    return {operation:'steer',fallback:'interrupt',sessionId,prompt,expectedRunId,idempotencyKey:commandId,permission,notifyOnComplete:false};
  },
  'worktree.apply': p => {
    const {mode,...args}=actions['worktree.apply'](p);
    return {operation:'worktree_apply',worktreeMode:mode,...args};
  },
  'worktree.cleanup': p => ({operation:'worktree_cleanup',...actions['worktree.cleanup'](p)}),
  'runs.enqueue': ({ sessionId, prompt, model, effort, commandId, permission, notifyOnComplete, expectedRunId }) => ({ operation: 'enqueue', sessionId, prompt,
    ...(model !== undefined && { model }), ...(effort !== undefined && { effort }),
    ...(expectedRunId ? { expectedRunId } : {}),
    ...(commandId ? { idempotencyKey: commandId } : {}), ...(permission ? { permission } : {}), notifyOnComplete: notifyOnComplete === true }),
  'runs.queue.cancel': ({ sessionId, itemId, expectedRevision }) => ({ operation: 'enqueue_cancel', sessionId, queueItemId: itemId,
    ...(expectedRevision ? { expectedRevision } : {}) }),
  'runs.queue.retry': ({ sessionId, itemId, expectedRevision }) => ({ operation: 'enqueue_resume', sessionId, queueItemId: itemId,
    ...(expectedRevision ? { expectedRevision } : {}) })
};
const unavailable = () => { throw Error(t('请在本机工作台完成此操作。')); };

export function capabilities(app) {
  const host = app.getHostCapabilities();
  const ctx = app.getHostContext();
  return {
    read: !!host?.serverResources,
    write: !!host?.serverTools,
    fullscreen: ctx?.availableDisplayModes?.includes('fullscreen') === true
  };
}

export function applyTheme(element, {theme} = {}) {
  if (theme === 'dark' || theme === 'light') {
    element.style.colorScheme = theme;
    element.dataset.theme = theme;
  }
}

const FIRST_LIST_MS = 1500;
// The page may first wait for its conversation to be named, so the list outlasts that.
const FIRST_LIST_FRESH_MS = 5000;

/** What the list that came along says about one conversation, or null when it has to be asked for. */
function ownPart(list, conversationId) {
  if (list.conversationId === conversationId) return list;
  if (list.conversationId) return null;
  const own = list.sessions.filter(s => s.conversationId === conversationId);
  const sessions = [...own, ...list.sessions.filter(s => s.conversationId !== conversationId && s.hasActiveRun)];
  const partial = Boolean(list.nextCursor);
  // Older sessions may be missing: show what is there and let the panel ask for the rest right away.
  return own.length || !partial ? { ...list, conversationId, sessions, nextCursor: null, partial } : null;
}

/** When the panel got where, in ms after its first byte. A slow opening is either the handshake or a read, both up to the host. */
export const panelMarks = {};
export function markPanel(name) {
  panelMarks[name] ??= Math.round(performance.now());
}

export const toRpcErrorReply=e=>({
  error:e?.message||String(e||t('RPC 请求失败')),
  code:e?.code,
  transport:e?.transport,
  retryAfterMs:e?.retryAfterMs,
  overlappingDirtyFiles:e?.overlappingDirtyFiles,
  ignoredFiles:e?.ignoredFiles,
  ignoredFileCount:e?.ignoredFileCount,
  ignoredFilesTruncated:e?.ignoredFilesTruncated,
  targetDirtyCount:e?.targetDirtyCount
});

function panelTransportError(error, write) {
  const message = String(error?.message || error);
  const timeout = /timed?[- ]?out|ETIMEDOUT|超时/i.test(message + ' ' + error?.code);
  if (!timeout && panelFailure(error) !== 'reconnecting') return error;
  const text = timeout
    ? (write ? t('请求超时，操作结果未确认，请重新打开面板核对，未自动重发。') : t('请求超时，请稍后重新打开面板。'))
    : (write ? t('与后台的连接已断开，操作结果未确认，请重新打开面板核对，未自动重发。') : t('与后台的连接已断开，请稍后重新打开面板。'));
  return Object.assign(new Error(text, { cause: error }), {
    code: error?.code, retryAfterMs: error?.retryAfterMs, transport: timeout ? 'timeout' : 'disconnect'
  });
}

function toolReplyError(result) {
  const error = Object.assign(Error(result?.error || t('宿主未确认操作，请先检查任务状态。')), {
    code: result?.code || 'outcome-unknown', retryAfterMs: result?.retryAfterMs
  });
  return panelTransportError(error, true);
}

export function createPanelCall(app, { onCapabilitiesChanged } = {}) {
  const lists = new Map();
  let displayStatus = {};
  let toolMissing = false;
  function unavailableTool(message) {
    if (!/(?:unknown tool|tool.*not found|no such tool|tool.*not (?:available|allowed))/i.test(message)) return;
    const wasMissing = toolMissing;
    toolMissing = true;
    for (const m of dedicated) {
      if (!Object.hasOwn(tools, m) && !Object.hasOwn(followUps, m)) supported.delete(m);
    }
    supported.delete('runs.queue.promote');
    dedicated.clear();
    if (!wasMissing) {
      try { onCapabilitiesChanged?.(); } catch {}
    }
    unavailable();
  }
  let supported = new Set(), dedicated = new Set();
  let first = null, opening = null, statusPromise = null;
  async function read(method, params) {
    const data = new TextEncoder().encode(JSON.stringify({method,params}));
    if (data.length > 6144) throw Error(t('面板查询过长。'));
    const key = btoa(String.fromCharCode(...data)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    let response;
    try { response = await app.readServerResource({uri:'agy-view://local/'+key}); }
    catch (error) { throw panelTransportError(error, false); }
    return JSON.parse(response.contents[0].text);
  }
  function loadStatus(caps) {
    return statusPromise ??= (async () => {
      const status = await read('panel.status', {}).catch(() => ({}));
      const advertised = new Set(status.supportedMethods || []);
      const canAct = caps.write && !toolMissing && status.panelAction === true;
      dedicated = new Set(canAct ? Object.keys(actions).filter(m => advertised.has(m)) : []);
      supported = new Set([...reads, ...optionalReads.filter(m => advertised.has(m)),
        ...(caps.write ? [...Object.keys(tools), ...Object.keys(followUps)] : []),
        ...dedicated, ...(dedicated.has('runs.steer') ? ['runs.queue.promote'] : [])]);
      return { ...displayStatus, ...status, embedded:true, panelAction:canAct, supportedMethods:[...supported] };
    })().finally(() => { statusPromise = null; });
  }
  return async (method, params = {}) => {
    const caps = capabilities(app);
    if (!caps.read) unavailable();
    if (method === 'status.get') return loadStatus(caps);
    if (method === 'settings.get') {
      if (!supported.size || statusPromise) await loadStatus(caps);
      if (supported.has('panel.settings')) {
        const view = await read('panel.settings', {});
        displayStatus = view.status;
        return view;
      }
      const {global, platforms, modelCatalog, capabilities, hostKind} = await read('panel.preferences',{});
      return {settings:{global, platforms, hostKind}, modelCatalog, capabilities};
    }
    if (method === 'runs.start' && params.handoffSourceRunId) method = 'handoff.start';
    if (method === 'worktree.cleanup' && params.allowMissingOnly) method = 'worktree.cleanupMissing';
    if (method === 'worktree.apply' && (!['merge','apply'].includes(params.mode) || !params.expectedSnapshotHash ||
        !params.expectedTargetHead || !params.expectedTargetRef) ||
        method === 'worktree.cleanup' && (!params.expectedSnapshotHash || !params.expectedCleanupHash)) {
      throw Error(t('复核信息不完整，请刷新改动后再确认。'));
    }
    if (dedicated.has(method) && !(method === 'runs.steer' && !params.itemId)) {
      if (!caps.write || !supported.has(method)) unavailable();
      first = null;
      const action = {method, ...actions[method](params)};
      // Some hosts advertise serverTools but withhold app-only tools. Never resend this write.
      let reply;
      try { reply = await app.callServerTool({name:'panel_action', arguments:{action}}); }
      catch (error) { unavailableTool(error?.message); throw panelTransportError(error, true); }
      if (reply.isError) unavailableTool(reply.content?.find(c=>c.type==='text')?.text);
      let result = reply.structuredContent;
      try { result ??= JSON.parse(reply.content?.find(c=>c.type==='text')?.text); } catch {}
      if (reply.isError || !result || typeof result !== 'object') {
        throw toolReplyError(result);
      }
      return result;
    }
    if (Object.hasOwn(tools, method) || Object.hasOwn(followUps, method)) {
      if (!caps.write) unavailable();
      first = null;
      let args = Object.hasOwn(followUps, method) ? followUps[method](params) : params;
      if (method === 'runs.start') {
        const { hostKind: _stripHostKind, operation: _stripOp, conversationId,
          sourceIntent, retryOfSessionId, instructions, templateId, ...rest } = params || {};
        args = { ...rest, ...(templateId && {template:templateId}), waitMs: 0 };
      }
      const send = async arguments_ => {
        try { return await app.callServerTool({name:tools[method] || 'subagent_run', arguments:arguments_}); }
        catch (error) { throw panelTransportError(error, true); }
      };
      let response, queueNotPaused = false;
      if (method === 'runs.abort') {
        // Stop means stop: what is queued waits for the user, as in the workbench. A host that still runs the previous
        // tool server refuses the unknown field before doing anything, and stopping itself has to work there too.
        const refused = reply => /unrecognized|invalid arguments|-32602/i.test(reply?.message || reply?.content?.map(c => c.text).join(' ') || '');
        try {
          response = await send({ ...args, pauseQueue: true });
          if (response.isError && refused(response)) { queueNotPaused = true; response = await send(args); }
        } catch (error) {
          if (!refused(error)) throw error;
          queueNotPaused = true;
          response = await send(args);
        }
      } else response = await send(args);
      const body = response.content?.find(c => c.type === 'text')?.text;
      let result;
      try { result = JSON.parse(body); } catch {}
      if (response.isError || !result || typeof result !== 'object') {
        throw toolReplyError(result);
      }
      if (queueNotPaused) return { ...result, queueNotPaused };
      // The receipt of the tool nests the queued item.
      return method === 'runs.enqueue' && result.queued?.item ? { ...result, queued: result.queued.item } : result;
    }
    if (!reads.has(method) && !(optionalReads.includes(method) && supported.has(method))) unavailable();
    // The daemon notes what this host allows, which decides whether stopping and follow-ups work here.
    if (method === 'panel.preferences') {
      const { quick, start } = params;
      params = { ...(quick && { quick }), ...(start && { start }), host: { write: caps.write, fullscreen: caps.fullscreen,
        // What the host needs before the first byte is not in it.
        ...(params.ready ? { readyMs: Math.round(performance.now()), ...panelMarks } : {}) } };
    }
    if (method !== 'sessions.list') {
      const reply = read(method, params).then(result => {
        if (result?.firstList) first = { at: Date.now(), until: Date.now() + FIRST_LIST_FRESH_MS, list: result.firstList };
        return result;
      });
      if (method === 'panel.preferences' && params.start) {
        const done = reply.then(() => {}, () => {}).then(() => { if (opening === done) opening = null; });
        opening = done;
      }
      return reply;
    }
    const { conversationId = '', overview: _overview, limit: _limit, ...filters } = params;
    const plain = !Object.keys(filters).length;
    // The first read brings this list along, so there is no need for a second trip through the host.
    if (plain && opening) await Promise.race([opening, new Promise(resolve => setTimeout(resolve, FIRST_LIST_MS))]);
    const along = plain && first && Date.now() < first.until ? ownPart(first.list, conversationId) : null;
    if (along) {
      // Everyone who asks right now gets this one, the next question goes to the service.
      const shown = first;
      shown.until = Math.min(shown.until, Math.max(shown.at + FIRST_LIST_MS, Date.now() + 50));
      if (along.partial) setTimeout(() => { if (first === shown) first = null; }, 0);
      return along;
    }
    // Several parts of the page ask for the same list while it opens.
    const key = JSON.stringify(params);
    if (!lists.has(key)) {
      const asked = Date.now();
      lists.set(key, read(method, params).then(list => {
        // Same clock on both sides: the way there, the work of the service, and the rest is the way back.
        if (list?.served) {
          panelMarks.listThereMs ??= Math.max(0, list.served.at - asked);
          panelMarks.listServedMs ??= list.served.ms;
        }
        return list;
      }).finally(() => lists.delete(key)));
    }
    return lists.get(key);
  };
}

export function panelFailure(error) {
  const reason = [error?.code,error?.message,error?.data?.code].join(' ');
  if (error?.status === 401 || /\b401\b|unauthorized|unauthenticated|登录失效|认证失效|令牌失效/i.test(reason)) return 'unauthorized';
  if (error?.status === 403 || /host-scope-denied|unavailable to this host|access denied|permission denied|forbidden|\b403\b|无访问权限|权限不足/i.test(reason)) return 'denied';
  if (error?.code === -32001) return 'reconnecting';
  if (/disconnect|(?:transport|connection|socket) (?:closed|lost|reset)|timed?[- ]?out|failed to fetch|network error|ECONN|EPIPE|超时|断开|中断/i.test(reason)) return 'reconnecting';
  return 'read_error';
}

// Context updates can be partial, unsolicited, or newer than an outstanding
// request-display-mode reply. Only display updates invalidate that reply.
export function panelDisplay(app, notify) {
  let expanded = false, fullscreen = false, revision = 0;
  function update(context = {}) {
    if (!context.displayMode && !context.availableDisplayModes) return;
    revision++;
    if (context.displayMode) expanded = context.displayMode === 'fullscreen';
    if (context.availableDisplayModes) fullscreen = context.availableDisplayModes.includes('fullscreen');
    notify({expanded,fullscreen});
  }
  update(app.getHostContext());
  return {update, async toggle() {
    if (!fullscreen) throw Error(t('当前宿主不支持展开。'));
    const token = revision;
    const mode = expanded ? 'inline' : 'fullscreen';
    const result = await app.requestDisplayMode({mode});
    if (token !== revision) return;
    if (result.mode !== mode) throw Error(t('宿主未切换显示模式。'));
    update({displayMode:mode});
  }};
}

// Hosts may accept ordinary web links but not custom application schemes.
// Never take a URL, query, or ticket from a tool result. This address is an
// unauthenticated landing page; a local user must launch the installed app.
export function settingsDestination(port, section) {
  if(!Number.isSafeInteger(port)||port<1||port>65535)return null;
  const page = ['health','usage','global','backends','storage','advanced'].includes(section) ? '&section='+section : '';
  return 'http://127.0.0.1:'+port+'/console?tab=settings'+page;
}

export async function requestLocalSettings(app,port,section){
  const url=settingsDestination(port,section);
  if(!url||!app.getHostCapabilities()?.openLinks)return false;
  const reply=await app.openLink({url},{timeout:8000});
  return Boolean(reply)&&!reply.isError;
}
