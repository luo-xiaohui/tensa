// Keep the embedded view on host-mediated resources and public MCP tools.
// It never exchanges browser tickets or talks to the loopback HTTP service.
const tools = { 'runs.start':'subagent_run', 'runs.abort':'subagent_abort', 'runs.fork':'subagent_fork' };
const reads = new Set(['panel.preferences','sessions.list','sessions.detail','runs.events','runs.prompt','runs.verify','runs.queue.get','worktree.inspect']);
// Queueing goes through the same public tool, with its own operation.
const followUps = {
  'runs.enqueue': ({ sessionId, prompt, model, effort, commandId, permission, notifyOnComplete, expectedRunId }) => ({ operation: 'enqueue', sessionId, prompt,
    ...(model !== undefined && { model }), ...(effort !== undefined && { effort }),
    ...(expectedRunId ? { expectedRunId } : {}),
    ...(commandId ? { idempotencyKey: commandId } : {}), ...(permission ? { permission } : {}), notifyOnComplete: notifyOnComplete === true }),
  'runs.queue.cancel': ({ sessionId, itemId, expectedRevision }) => ({ operation: 'enqueue_cancel', sessionId, queueItemId: itemId,
    ...(expectedRevision ? { expectedRevision } : {}) }),
  'runs.queue.retry': ({ sessionId, itemId, expectedRevision }) => ({ operation: 'enqueue_resume', sessionId, queueItemId: itemId,
    ...(expectedRevision ? { expectedRevision } : {}) })
};
const unavailable = () => { throw Error('请在本机工作台完成此操作。'); };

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
  if (theme === 'dark' || theme === 'light') element.style.colorScheme = theme;
}

const FIRST_LIST_MS = 1500;
// The page may first wait for its conversation to be named, so the list outlasts that.
const FIRST_LIST_FRESH_MS = 5000;

/** What the list that came along says about one conversation, or null when it has to be asked for. */
function ownPart(list, conversationId) {
  if (list.conversationId === conversationId) return list;
  if (list.conversationId) return null;
  const sessions = list.sessions.filter(s => s.conversationId === conversationId);
  const partial = Boolean(list.nextCursor);
  // Older sessions may be missing: show what is there and let the panel ask for the rest right away.
  return sessions.length || !partial ? { ...list, conversationId, sessions, nextCursor: null, partial } : null;
}

/** When the panel got where, in ms after its first byte. A slow opening is either the handshake or a read, both up to the host. */
export const panelMarks = {};
export function markPanel(name) {
  panelMarks[name] ??= Math.round(performance.now());
}

export function createPanelCall(app) {
  const lists = new Map();
  let first = null, opening = null;
  async function read(method, params) {
    const data = new TextEncoder().encode(JSON.stringify({method,params}));
    if (data.length > 6144) throw Error('面板查询过长。');
    const key = btoa(String.fromCharCode(...data)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    const response = await app.readServerResource({uri:'agy-view://local/'+key});
    return JSON.parse(response.contents[0].text);
  }
  return async (method, params = {}) => {
    if (method === 'status.get') return {embedded:true};
    if (method === 'settings.get') return {settings:null};
    const caps = capabilities(app);
    if (!caps.read) unavailable();
    if (Object.hasOwn(tools, method) || Object.hasOwn(followUps, method)) {
      if (!caps.write) unavailable();
      first = null;
      let args = Object.hasOwn(followUps, method) ? followUps[method](params) : params;
      if (method === 'runs.start') {
        const { hostKind: _stripHostKind, operation: _stripOp, ...rest } = params || {};
        args = { ...rest, waitMs: 0 };
      }
      const send = arguments_ => app.callServerTool({name:tools[method] || 'subagent_run', arguments:arguments_});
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
        throw Object.assign(Error(result?.error || '宿主未确认操作，请先检查任务状态。'), {
          code:result?.code || 'outcome-unknown', retryAfterMs:result?.retryAfterMs
        });
      }
      if (queueNotPaused) return { ...result, queueNotPaused };
      // The receipt of the tool nests the queued item.
      return method === 'runs.enqueue' && result.queued?.item ? { ...result, queued: result.queued.item } : result;
    }
    if (!reads.has(method)) unavailable();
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
  if (/disconnect|transport closed|connection (?:closed|lost|reset)|timed? ?out|failed to fetch|network error|ECONN|超时|断开|中断/i.test(reason)) return 'reconnecting';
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
    if (!fullscreen) throw Error('当前宿主不支持展开。');
    const token = revision;
    const mode = expanded ? 'inline' : 'fullscreen';
    const result = await app.requestDisplayMode({mode});
    if (token !== revision) return;
    if (result.mode !== mode) throw Error('宿主未切换显示模式。');
    update({displayMode:mode});
  }};
}

// Hosts may accept ordinary web links but not custom application schemes.
// Never take a URL, query, or ticket from a tool result. This address is an
// unauthenticated landing page; a local user must launch the installed app.
export function settingsDestination(port) {
  if(!Number.isSafeInteger(port)||port<1||port>65535)return null;
  return 'http://127.0.0.1:'+port+'/console?tab=settings';
}

export async function requestLocalSettings(app,port){
  const url=settingsDestination(port);
  if(!url||!app.getHostCapabilities()?.openLinks)return false;
  const reply=await app.openLink({url},{timeout:8000});
  return Boolean(reply)&&!reply.isError;
}
