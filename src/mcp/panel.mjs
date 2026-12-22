import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SAFE_CONV_ID_RE } from '../core/orchestrator-helpers.mjs';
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
    return { conversationId, source, ...(callId ? { callId } : {}) };
  }
  return null;
}

export const panelUri='ui://tensa/workbench.html';
export function registerPanel(server, client){
  const mimeType='text/html;profile=mcp-app';
  server.registerResource('Tensa workbench',panelUri,{title:'Tensa 工作台',description:'Tensa 的会话、运行进度与设置。',mimeType},async()=>({
    contents:[{uri:panelUri,mimeType,text:readFileSync(join(getPluginRoot(),'dist/ui/panel.html'),'utf8'),
      _meta:{ui:{csp:{connectDomains:[],resourceDomains:[]}}}}]
  }));
  // No admin token, ticket, filesystem path or command is supplied by a resource request.
  server.registerResource('Host-scoped views',new ResourceTemplate('agy-view://local/{query}',{list:undefined}),
    {title:'Tensa 宿主视图',description:'按宿主范围读取的 Tensa 数据。',mimeType:'application/json'},async(uri,{query},extra)=>{
      if(typeof query!=='string'||query.length>8192||!/^[a-zA-Z0-9_-]+$/.test(query))throw Error('Invalid panel query');
      const {method,params}=JSON.parse(Buffer.from(query,'base64url').toString());
      const hostContext = extractHostContext(extra);
      const result = await client.call('panel.read', { method, params, ...(hostContext ? { _hostContext: hostContext } : {}) });
      return {contents:[{uri:uri.href,mimeType:'application/json',text:JSON.stringify(result)}]};
    });
}
