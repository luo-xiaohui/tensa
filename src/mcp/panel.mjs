import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { SAFE_CONV_ID_RE } from '../core/orchestrator-helpers.mjs';
import { readSettingsUiLanguage } from '../i18n/system-locale.mjs';
import { getPluginRoot } from '../shared/constants.mjs';

export function extractHostContext(extra, env = process.env) {
  const meta = extra?._meta;
  for (const [value, source] of [
    [meta?.threadId, 'mcp-meta-thread'],
    [meta?.['x-codex-turn-metadata']?.thread_id, 'mcp-meta-turn-thread'],
    [meta?.sessionId, 'mcp-meta-session'],
    [env?.CLAUDE_CODE_SESSION_ID, 'claude-env-session']
  ]) {
    const conversationId = typeof value === 'string' ? value.trim() : '';
    if (!SAFE_CONV_ID_RE.test(conversationId)) continue;
    const callId = typeof meta?.callId === 'string' ? meta.callId.slice(0, 128) : '';
    // Tells whether this Claude session has the hook that wakes it, see claude-notifications.mjs.
    const claude = source === 'claude-env-session' && env.CLAUDE_CODE_ENTRYPOINT
      ? { entrypoint: String(env.CLAUDE_CODE_ENTRYPOINT).slice(0, 32), startedAt: Math.round(performance.timeOrigin) } : {};
    return { conversationId, source, ...claude, ...(callId ? { callId } : {}) };
  }
  return null;
}

export const panelUri='ui://tensa/workbench.html';

/**
 * What the list tool says about its panel. The thread entrypoint lets a person open the panel from the side panel of any
 * Codex conversation, also after they closed it and its card is far up the transcript.
 */
export const panelMeta = resourceUri => ({ ui: { resourceUri }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } });

/** The installed panel. A process that outlives an upgrade follows the `current` link instead of its own old folder. */
export function panelFile(root = getPluginRoot()) {
  const versions = dirname(root), current = join(dirname(versions), 'current/dist/ui/panel.html');
  return basename(versions) === 'versions' && existsSync(current) ? current : join(root, 'dist/ui/panel.html');
}

/**
 * Hosts keep a panel for as long as they run and never read the same address again. So the address names the
 * content, and `watch` reports a new one after an upgrade.
 */
export function createPanelAddress(file = panelFile) {
  let key = '', uri = panelUri;
  const current = () => {
    try {
      const path = file(), { ino, size, mtimeMs } = statSync(path);
      const next = `${path}:${ino}:${size}:${mtimeMs}`;
      if (next !== key) {
        uri = `ui://tensa/${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12)}/workbench.html`;
        key = next;
      }
    } catch { /* In the middle of an upgrade the last known address stays. */ }
    return uri;
  };
  return {
    current,
    watch(onChange, everyMs = 15_000) {
      let last = current();
      const timer = setInterval(() => { const now = current(); if (now !== last) { last = now; onChange(now); } }, everyMs);
      timer.unref?.();
      return () => clearInterval(timer);
    }
  };
}
/** The logo as the hosts take it: assets/logo.svg as an embedded PNG, because Claude paints an SVG in one colour. */
function logoIcons(){
  try{
    const src='data:image/png;base64,'+readFileSync(join(getPluginRoot(),'assets/logo.png')).toString('base64');
    return [{src,mimeType:'image/png',sizes:['128x128']}];
  }catch{return null;}
}

/** The SDK lists tools without their icons, although the protocol and the hosts know them. Call it after the last tool. */
export function addToolIcons(server){
  const icons=logoIcons(),listTools=server.server._requestHandlers?.get('tools/list');
  if(!icons||!listTools)return;
  server.server.setRequestHandler(ListToolsRequestSchema,async(request,extra)=>{
    const result=await listTools(request,extra);
    return {...result,tools:result.tools.map(tool=>({...tool,icons}))};
  });
}

/** The panel in the chosen language. Without a choice it follows the host. */
export function panelHtml(language = readSettingsUiLanguage()) {
  const html = readFileSync(panelFile(), 'utf8');
  return language ? html.replace('<html>', `<html data-language="${language}">`) : html;
}

export function registerPanel(server, client, canAct = () => false){
  const mimeType='text/html;profile=mcp-app';
  const info={title:'Tensa',description:'Tensa 的会话、运行进度与设置。',mimeType};
  // Every address, old ones included, answers with the installed panel.
  const read=async uri=>({
    contents:[{uri:uri.href,mimeType,text:panelHtml(),
      // Codex opens an app that carries `openai/ui` in the side panel on every call unless told otherwise.
      _meta:{ui:{csp:{connectDomains:[],resourceDomains:[]}},'openai/ui':{preferredDisplayMode:'inline'}}}]
  });
  server.registerResource('Tensa workbench',panelUri,info,read);
  server.registerResource('Tensa workbench by content',new ResourceTemplate('ui://tensa/{build}/workbench.html',{list:undefined}),info,read);
  // No admin token, ticket, filesystem path or command is supplied by a resource request.
  server.registerResource('Host-scoped views',new ResourceTemplate('agy-view://local/{query}',{list:undefined}),
    {title:'Tensa 宿主视图',description:'按宿主范围读取的 Tensa 数据。',mimeType:'application/json'},async(uri,{query},extra)=>{
      if(typeof query!=='string'||query.length>8192||!/^[a-zA-Z0-9_-]+$/.test(query))throw Error('Invalid panel query');
      const parsed = JSON.parse(Buffer.from(query,'base64url').toString());
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid panel query');
      const { method, params } = parsed;
      const hostContext = extractHostContext(extra);
      if (method === 'panel.preferences' && params?.host) params.host.act = canAct();
      const result = await client.call('panel.read', { method, params, ...(hostContext ? { _hostContext: hostContext } : {}) });
      const view = method === 'panel.status' ? { ...result, panelAction: canAct() } : result;
      return {contents:[{uri:uri.href,mimeType:'application/json',text:JSON.stringify(view)}]};
    });
}
