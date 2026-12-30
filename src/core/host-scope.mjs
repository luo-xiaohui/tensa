import { createHash } from 'node:crypto';
import { ACTIVE_BACKENDS, LIMITS, PERMISSION_LEVELS } from '../shared/constants.mjs';
import { SAFE_IDENT_RE, SAFE_TOKEN_RE } from '../shared/profiles.mjs';
import { redactText } from '../shared/redact.mjs';
import { isHostNativeRunId, isHostNativeSessionId } from './host-native-subagents.mjs';
import { SAFE_CONV_ID_RE } from './orchestrator-helpers.mjs';

export const validManagedTarget = id => typeof id === 'string' && /^[^\s\p{Cc}]+$/u.test(id) && !/^(native|nativerun):/i.test(id);
const deny = () => { throw Object.assign(new Error('Session or run is unavailable to this host.'), { code: 'host-scope-denied' }); };

export const isQueueRpc = method => method === 'runs.enqueue' || method === 'runs.steer' || method.startsWith('runs.queue.');

export async function checkQueueScope(db, host, params, forwarding = false) {
  if (!['antigravity', 'agy', 'codex', 'claude', 'workbench'].includes(host)) deny();
  const { sessionId, expectedRunId } = params || {};
  if (!validManagedTarget(sessionId)) deny();
  if (forwarding || host === 'workbench') return;
  const ownerKey = ['antigravity', 'agy'].includes(host) ? '' : host;
  if (!await db?.call?.('ownsTargets', { ownerKey, sessionId,
    runIds: expectedRunId ? [expectedRunId] : [], requireRunInSession: true })) deny();
}

export const SCOPED_IDEMPOTENCY_KEY_SYM = Symbol.for('tensa.scopedIdempotencyKey');
export const MCP_SCOPED_SYM = Symbol.for('tensa.mcpScoped');

// Only the local UI router can inherit ownership from SQLite. Attribution is set by MCP scoping.
export function externalRunParams({
  ownerKey,
  allowCrossOwnerHandoff,
  trustedUiWake,
  _fromUi,
  sourceIntent,
  retryOfSessionId,
  retryOfRunId,
  quotaOriginRunId,
  retryMode,
  _verifiedOwner,
  _verifiedAttribution,
  _inheritedOwner,
  _quotaRetry,
  ...params
} = {}) {
  return params;
}

const attributionSources = {
  codex: ['mcp-meta-thread', 'mcp-meta-turn-thread', 'mcp-meta-session'],
  claude: ['claude-env-session', 'mcp-meta-session']
};

function verifyAttribution(hostKind, context) {
  const { conversationId, source } = context ?? {};
  if (Object.hasOwn(attributionSources, hostKind) && attributionSources[hostKind].includes(source) &&
      typeof conversationId === 'string' && SAFE_CONV_ID_RE.test(conversationId)) {
    return { verified: true, conversationId, source };
  }
  return { verified: false, conversationId: '', source: '' };
}

// Called for every MCP request, including Antigravity. Legacy rows belong to
// the original host. The trusted user-facing workbench retains its global view.
export async function scopeMcpRequest(db, peer, method, args, connectionId, { findClaudeConversation } = {}) {
  if (!['antigravity', 'agy', 'codex', 'claude'].includes(peer?.hostKind)) deny();
  const ownerKey = ['antigravity', 'agy'].includes(peer.hostKind) ? '' : peer.hostKind;
  if (peer.ownerKey !== ownerKey) deny();
  const { _hostContext, ...params } = args ?? {};
  const p = { ...externalRunParams(params), ownerKey, _verifiedOwner: null };
  Object.defineProperty(p, MCP_SCOPED_SYM, { value: true, enumerable: false, configurable: true });
  if (method === 'subagent_run' || method === 'subagent_fork') delete p.conversationId;
  if (p.waitId) p.waitId = connectionId + ':' + p.waitId;
  if (peer.hostKind !== 'antigravity') {
    if (method === 'subagent_wait') p.waitMs ??= 240000;
    p.noNativeWake = true;
    p.notifyOnComplete = false;
    p._verifiedOwner = { verified: false, conversationId: '' };
  }
  if (ownerKey) {
    p._verifiedAttribution = verifyAttribution(peer.hostKind, _hostContext);
    const hostSupplied = p._verifiedAttribution.conversationId;
    if (!hostSupplied && peer.hostKind === 'claude' && findClaudeConversation &&
        ['subagent_run', 'subagent_fork', 'subagent_list'].includes(method)) {
      const { waitId: _waitId, reportProgress: _reportProgress, ...asked } = params; // added in transit
      const conversationId = await findClaudeConversation(method, asked);
      if (SAFE_CONV_ID_RE.test(conversationId)) p._verifiedAttribution = { verified: true, conversationId, source: 'claude-transcript' };
    }
    const key = p.idempotencyKey?.trim();
    if (key) {
      // A prefix plus a SHA-512 hex digest cannot collide with any legacy
      // MCP key (maximum 128 characters).
      // An inferred conversation may resolve on one attempt and not on the retry, so it never
      // takes part in the retry key.
      const convId = hostSupplied;
      const parts = convId ? [ownerKey, convId, key] : [ownerKey, key];
      p.idempotencyKey = 'host:' + createHash('sha512').update(JSON.stringify(parts)).digest('hex');
      Object.defineProperty(p, SCOPED_IDEMPOTENCY_KEY_SYM, { value: p.idempotencyKey, enumerable: false, configurable: true });
    }
  } else if (p.idempotencyKey?.trim().length > 128) {
    deny();
  }
  if (p.worktreeFromSessionId !== undefined || p.worktreeFromRunId !== undefined) {
    if (method !== 'subagent_run' || !validManagedTarget(p.worktreeFromSessionId) || !validManagedTarget(p.worktreeFromRunId)
        || !await db.call('ownsTargets', { ownerKey, sessionId: p.worktreeFromSessionId,
          runIds: [p.worktreeFromRunId], requireRunInSession: true })) deny();
  }
  let sessionId = '', runIds = [];
  switch (method) {
    case 'panel.read': return scopePanel(db, peer, p, p._verifiedAttribution);
    case 'subagent_run':
    case 'subagent_fork':
      sessionId = String(p.sessionId || '').trim();
      if (!sessionId && (method === 'subagent_fork' || ['worktree_apply', 'worktree_cleanup', 'enqueue_cancel', 'enqueue_resume'].includes(p.operation))) deny();
      break;
    case 'subagent_wait':
      if (!Array.isArray(p.runIds) || !p.runIds.length || p.runIds.length > LIMITS.MAX_WAIT_RUN_IDS) deny();
      runIds = p.runIds;
      break;
    case 'subagent_read':
      if (['verify', 'handoff'].includes(p.section) && !validManagedTarget(p.runId)) deny();
      runIds = [p.runId];
      break;
    case 'subagent_abort':
      runIds = [p.runId];
      break;
    case 'subagent_list':
    case 'cancel_wait':
      break;
    default: deny();
  }
  if ((sessionId || runIds.length) && !await db.call('ownsTargets', { ownerKey, sessionId, runIds })) deny();
  return p;
}

export function hostResult(peer, method, result, scopedParams) {
  const attribution = scopedParams?._verifiedAttribution;
  const hostConversationId = attribution?.verified ? attribution.conversationId : '';
  const attributedHost = peer?.hostKind === 'codex' || peer?.hostKind === 'claude';
  if (method === 'panel.read') {
    const panel = { ...result };
    if (attributedHost && scopedParams?.method === 'panel.preferences') {
      panel.hostConversationId = hostConversationId;
      panel.bound = Boolean(hostConversationId);
    }
    for (const key of ['queuedFollowUp', 'queued']) {
      if (typeof panel[key]?.text === 'string') panel[key] = { ...panel[key], text: redactText(panel[key].text) };
    }
    if (Array.isArray(panel.queuedFollowUps)) {
      panel.queuedFollowUps = panel.queuedFollowUps.map(item => ({ ...item, text: redactText(item.text) }));
    }
    return panel;
  }
  if (peer && method === 'subagent_run' && result?.queued?.item) {
    // Other pending prompts and UI-only queue details don't belong in an MCP receipt.
    const { itemId, commandId, revision, notifyParent, position } = result.queued.item;
    result = { ...result, queued: {
      item: { itemId, commandId, revision, notifyParent, position },
      deduplicated: Boolean(result.queued.deduplicated)
    } };
  }
  if (!peer || peer.hostKind === 'antigravity') return result;
  if (method === 'subagent_list') {
    return { ...result, hostKind: peer.hostKind, wakeupCapability: { nativePushAvailable: false },
      ...(attributedHost ? { _panelContext: {
        version: 1, hostKind: peer.hostKind, hostConversationId, bound: Boolean(attribution?.verified)
      } } : {}) };
  }
  if (['subagent_run', 'subagent_fork', 'subagent_wait'].includes(method)) {
    if (method === 'subagent_run' && ['worktree_apply', 'worktree_cleanup', 'enqueue_cancel', 'enqueue_resume'].includes(scopedParams?.operation)) {
      return { ...result, hostKind: peer.hostKind };
    }
    return { ...result, hostKind: peer.hostKind, wakeArmed: false, wakeMode: 'blocking_wait',
      wakeFallbackReason: 'host-without-native-push' };
  }
  return result;
}

// Resource reads are untrusted even when the client advertises MCP Apps.
// No access to full settings, global navigation, arbitrary UI RPC or mutation APIs.
export async function scopePanel(db, peer, {method,params={}}, verifiedAttribution) {
  if (!['', 'claude', 'codex'].includes(peer?.ownerKey)) deny();
  const {sessionId,runId}=params;
  if (method === 'panel.preferences') {
    const host = params.host && typeof params.host === 'object' ? { write: params.host.write === true, fullscreen: params.host.fullscreen === true,
      ...Object.fromEntries(['readyMs', 'scriptMs', 'connectedMs', 'firstReadMs', 'listMs', 'hiddenListMs', 'listedMs', 'listThereMs', 'listServedMs'].filter(k => Number.isSafeInteger(params.host[k]) && params.host[k] >= 0)
        .map(k => [k, params.host[k]])) } : null;
    return { method, params: {}, ...(host ? { panelHost: host } : {}), ...(params.quick === true && { quick: true }), ...(params.start === true && { start: true }), ...(verifiedAttribution?.verified ? { _verifiedAttribution: verifiedAttribution } : {}) };
  }
  if(method==='sessions.list'){
    // Only the authenticated product can define ownership, even on later pages.
    const scoped={limit:60,excludeArchived:params.includeArchived!==true,ownerKey:peer.ownerKey};
    if(typeof params.backend==='string'&&params.backend)scoped.backend=params.backend;
    if(typeof params.conversationId==='string'&&params.conversationId)scoped.conversationId=params.conversationId;
    if(typeof params.status==='string'&&params.status){
      scoped.status=params.status;
      if(params.status==='archived')scoped.excludeArchived=false;
    }
    if(typeof params.query==='string')scoped.query=params.query.slice(0,256);
    if(params.history===true){
      scoped.history=true;
      scoped.cursor=typeof params.cursor==='string'?params.cursor:'';
      scoped.excludeArchived=params.status!=='archived';
    }
    return {method,params:scoped};
  }
  if (method === 'runs.handoff') {
    if (!validManagedTarget(runId)) deny();
    if (!await db.call('ownsTargets', { ownerKey: peer.ownerKey, sessionId: '', runIds: [runId] })) deny();
    return { method, params: { runId, offset: params.offset, limit: params.limit } };
  }
  const peerNativeHost = peer.hostKind === 'agy' ? 'antigravity' : peer.hostKind;
  if(['sessions.detail','worktree.inspect','runs.queue.get'].includes(method)){
    if(typeof sessionId!=='string'||!sessionId||sessionId!==sessionId.trim())deny();
    if(sessionId.startsWith('native:')){
      if(method!=='sessions.detail'||!isHostNativeSessionId(sessionId)||sessionId.split(':')[1]!==peerNativeHost)deny();
      return {method,params:{sessionId}};
    }
    if(!await db.call('ownsTargets',{ownerKey:peer.ownerKey,sessionId,runIds:[]}))deny();
    return {method,params:{sessionId,offset:params.offset,limit:params.limit,expectedSnapshotHash:params.expectedSnapshotHash}};
  }
  if(['runs.events','runs.prompt','runs.verify'].includes(method)){
    if(typeof runId!=='string'||!runId||runId!==runId.trim())deny();
    if(runId.startsWith('nativerun:')){
      if(method==='runs.verify'||!isHostNativeRunId(runId)||runId.split(':')[2]!==peerNativeHost)deny();
    }else if(!await db.call('ownsTargets',{ownerKey:peer.ownerKey,sessionId:'',runIds:[runId]}))deny();
    if(method==='runs.verify')return {method,params:{runId,offset:params.offset,limit:params.limit,output:params.output===true}};
    return {method,params:{runId,sinceSeq:params.sinceSeq}};
  }
  deny();
}

export function summarizeModels(catalog) {
  return Object.fromEntries(ACTIVE_BACKENDS.map(backend => [backend,
    (Array.isArray(catalog?.[backend]) ? catalog[backend] : [])
      .filter(model => typeof model?.id === 'string' && SAFE_IDENT_RE.test(model.id))
      .map(({ id, efforts, supportsImages }) => ({
        id,
        ...(typeof supportsImages === 'boolean' ? { supportsImages } : {}),
        efforts: Array.isArray(efforts)
          ? efforts.filter(value => typeof value === 'string' && SAFE_TOKEN_RE.test(value)) : []
      }))
  ]));
}

function summarizeCapabilities(capabilities) {
  return Object.fromEntries(ACTIVE_BACKENDS.map(backend => {
    const entry = capabilities[backend] || {};
    return [backend, {
      modelSource: ['dynamic', 'cache', 'static', 'static-fallback'].includes(entry.modelSource) ? entry.modelSource : 'static',
      catalogUpdatedAt: Number.isFinite(entry.catalogUpdatedAt) ? entry.catalogUpdatedAt : null,
      catalogStale: entry.catalogStale === true,
      supportsResume: entry.supportsResume === true,
      supportsFork: entry.supportsFork === true,
      supportsImages: entry.supportsImages === true,
      supportsEffort: entry.supportsEffort === true,
      supportsWebSearch: entry.supportsWebSearch === true,
      supportedPermissions: PERMISSION_LEVELS.filter(level => Array.isArray(entry.supportedPermissions) && entry.supportedPermissions.includes(level))
    }];
  }));
}

// This is a display projection, never the configuration object. Do not spread
// settings or include filesystem paths, environment, raw diagnostics or credentials.
export function panelPreferences(settings,hostKind,probes={},summary=probes.panelSummary) {
  const {defaultBackend,defaultPermission,permissionCeiling,maxConcurrent}=settings.global;
  const permission=value=>PERMISSION_LEVELS.includes(value)?value:'';
  const platforms={};
  for(const id of ACTIVE_BACKENDS){
    const p=settings.platforms[id];
    platforms[id]={available:typeof probes[id]?.available==='boolean'?probes[id].available:null,
      enabled:p.enabled===true,
      defaultModel:typeof p.defaultModel==='string'&&SAFE_IDENT_RE.test(p.defaultModel)?p.defaultModel:'',
      defaultEffort:typeof p.defaultEffort==='string'&&SAFE_TOKEN_RE.test(p.defaultEffort)?p.defaultEffort:'',
      defaultPermission:permission(p.defaultPermission),permissionCeiling:permission(p.permissionCeiling)};
  }
  const preferences={hostKind,global:{defaultBackend:ACTIVE_BACKENDS.includes(defaultBackend)?defaultBackend:'',
    showHostNativeSubagents:settings.global.showHostNativeSubagents!==false,
    defaultPermission:permission(defaultPermission),permissionCeiling:permission(permissionCeiling),
    maxConcurrent:Number.isFinite(maxConcurrent)?maxConcurrent:null},platforms};
  if(summary?.capabilities) preferences.capabilities=summarizeCapabilities(summary.capabilities);
  if(summary?.modelCatalog) preferences.modelCatalog=summarizeModels(summary.modelCatalog);
  return preferences;
}
