// Keep the embedded view on host-mediated resources and public MCP tools.
// It never exchanges browser tickets or talks to the loopback HTTP service.
const tools = { 'runs.start':'subagent_run', 'runs.abort':'subagent_abort', 'runs.fork':'subagent_fork' };
const reads = new Set(['panel.preferences','sessions.list','sessions.detail','runs.events','runs.prompt','runs.queue.get','worktree.inspect']);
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

export function createPanelCall(app) {
  return async (method, params = {}) => {
    if (method === 'status.get') return {embedded:true};
    if (method === 'settings.get') return {settings:null};
    const caps = capabilities(app);
    if (!caps.read) unavailable();
    if (Object.hasOwn(tools, method)) {
      if (!caps.write) unavailable();
      let args = params;
      if (method === 'runs.start') {
        const { hostKind: _stripHostKind, operation: _stripOp, ...rest } = params || {};
        args = { ...rest, waitMs: 0 };
      }
      const response = await app.callServerTool({name:tools[method], arguments:args});
      const body = response.content?.find(c => c.type === 'text')?.text;
      let result;
      try { result = JSON.parse(body); } catch {}
      if (response.isError || !result || typeof result !== 'object') {
        throw Object.assign(Error(result?.error || '宿主未确认操作，请先检查任务状态。'), {
          code:result?.code || 'outcome-unknown', retryAfterMs:result?.retryAfterMs
        });
      }
      return result;
    }
    if (!reads.has(method)) unavailable();
    const data = new TextEncoder().encode(JSON.stringify({method,params}));
    if (data.length > 6144) throw Error('面板查询过长。');
    const key = btoa(String.fromCharCode(...data)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    const response = await app.readServerResource({uri:'agy-view://local/'+key});
    return JSON.parse(response.contents[0].text);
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
