import { t, setHostLocale } from '../../i18n/ui.mjs';
import {App} from '@modelcontextprotocol/ext-apps';
import {LIVE_RUN_STATUSES} from '../../shared/status-phase.mjs';
import {PLUGIN_VERSION} from '../../shared/release.mjs';
const app=new App({name:'tensa',title:'Tensa',version:PLUGIN_VERSION},{},{autoResize:false});
import {applyTheme, capabilities, createPanelCall, markPanel, panelDisplay, panelFailure, requestLocalSettings} from './panel-api.mjs';

const ACTIVE_RUN_STATUSES=new Set([...LIVE_RUN_STATUSES,'cancel_unconfirmed']);
const POLL_ACTIVE_SELECTED_MS=2000;
const POLL_ACTIVE_BACKGROUND_MS=5000;
const POLL_IDLE_MS=18000;
const POLL_BACKOFF_CAP_MS=30000;
const MAX_SYNC_CONCURRENCY=2;
const CONTEXT_META_KEY='tensa/context';
const LEGACY_CONTEXT_META_KEY='agy-subagents/context';
const FIRST_POLL_BINDING_WAIT_MS=1500;
const COMPLETE_LIST_MS=50;
const FLEXIBLE_PANEL_HEIGHT=520;
const COMPACT_HEIGHT_THRESHOLD=280;

let hostBinding={hostKind:'',hostConversationId:'',bound:false,ready:false};
let bindingFromToolResult=false;
const bindingListeners=new Set();
let bindingReadyResolvers=[];
let bindingWaitOver=false;

function normalizeHostBinding(raw){
  const hostKind=typeof raw?.hostKind==='string'?raw.hostKind.trim():'';
  const hostConversationId=typeof raw?.hostConversationId==='string'?raw.hostConversationId.trim():'';
  const bound=Boolean(raw?.bound && hostConversationId);
  return {hostKind,hostConversationId:bound?hostConversationId:'',bound};
}

function flushBindingWaiters(){
  if(!bindingReadyResolvers.length)return;
  const list=bindingReadyResolvers;
  bindingReadyResolvers=[];
  for(const resolve of list){
    try{resolve();}catch{}
  }
}

function emitHostBinding(){
  const snap={...hostBinding};
  for(const fn of bindingListeners){
    try{fn(snap);}catch{}
  }
  if(hostBinding.ready)flushBindingWaiters();
}

export function extractHostBindingFromToolResult(result){
  const ctx=result?._meta?.[CONTEXT_META_KEY] || result?._meta?.[LEGACY_CONTEXT_META_KEY];
  if(!ctx || typeof ctx!=='object')return null;
  return normalizeHostBinding(ctx);
}

function applyToolResultBinding(result){
  const parsed=extractHostBindingFromToolResult(result);
  if(!parsed)return false;
  bindingFromToolResult=Boolean(parsed.bound && parsed.hostConversationId);
  const changed=hostBinding.hostKind!==parsed.hostKind
    || hostBinding.hostConversationId!==parsed.hostConversationId
    || hostBinding.bound!==parsed.bound
    || !hostBinding.ready;
  hostBinding={...parsed,ready:true};
  if(changed)emitHostBinding();
  else flushBindingWaiters();
  return true;
}

export function applyHostBindingHint(hint){
  const parsed=normalizeHostBinding(hint);
  if(bindingFromToolResult && hostBinding.bound && hostBinding.hostConversationId){
    if(!hostBinding.hostKind && parsed.hostKind){
      hostBinding={...hostBinding,hostKind:parsed.hostKind,ready:true};
      emitHostBinding();
    }else if(!hostBinding.ready){
      hostBinding={...hostBinding,ready:true};
      emitHostBinding();
    }
    return {...hostBinding};
  }
  if(!parsed.bound && !hostBinding.ready && !bindingWaitOver){
    // "Unknown" is no answer yet: the tool result that names the conversation may still be on its way.
    // Taking it for one would show the sessions of all conversations for a moment.
    hostBinding={...hostBinding,hostKind:parsed.hostKind || hostBinding.hostKind};
    return {...hostBinding};
  }
  const changed=hostBinding.hostKind!==parsed.hostKind
    || hostBinding.hostConversationId!==parsed.hostConversationId
    || hostBinding.bound!==parsed.bound
    || !hostBinding.ready;
  hostBinding={...parsed,ready:true};
  if(changed)emitHostBinding();
  else flushBindingWaiters();
  return {...hostBinding};
}

export function subscribeHostBinding(fn){
  if(typeof fn!=='function')return ()=>{};
  bindingListeners.add(fn);
  return ()=>{bindingListeners.delete(fn);};
}

export function getHostBinding(){
  return {...hostBinding};
}

function waitForInitialBinding(timeoutMs=FIRST_POLL_BINDING_WAIT_MS){
  if(hostBinding.ready)return Promise.resolve();
  return new Promise(resolve=>{
    let settled=false;
    let timer=null;
    const done=()=>{
      if(settled)return;
      settled=true;
      if(timer){clearTimeout(timer);timer=null;}
      resolve();
    };
    bindingReadyResolvers.push(done);
    timer=setTimeout(()=>{
      bindingWaitOver=true;
      if(!hostBinding.ready){hostBinding={...hostBinding,ready:true};emitHostBinding();}
      done();
    },timeoutMs);
  });
}

export function sessionChangeSignature(s){
  return JSON.stringify([
    s?.latestRunId ?? null,
    s?.latestRunStatus ?? null,
    s?.status ?? null,
    s?.detailRevision ?? null,
    s?.latestStatusPhase ?? null,
    s?.worktreeStatus ?? null
  ]);
}

export function computePollDelay({sessions=[],details,activeSessionId='',consecutiveFailures=0}={}){
  if(consecutiveFailures>0){
    return Math.min(POLL_BACKOFF_CAP_MS, POLL_ACTIVE_BACKGROUND_MS * (2 ** (consecutiveFailures - 1)));
  }
  const hasDetails=details && typeof details.has==='function';
  let hasSelectedActive=false;
  let hasBackgroundActive=false;
  for(const s of sessions){
    const active=ACTIVE_RUN_STATUSES.has(s?.latestRunStatus) || ACTIVE_RUN_STATUSES.has(s?.status);
    if(!active)continue;
    const isExpanded=(activeSessionId && s.sessionId===activeSessionId) || (hasDetails && details.has(s.sessionId));
    if(isExpanded)hasSelectedActive=true;
    else hasBackgroundActive=true;
  }
  if(hasSelectedActive)return POLL_ACTIVE_SELECTED_MS;
  if(hasBackgroundActive)return POLL_ACTIVE_BACKGROUND_MS;
  return POLL_IDLE_MS;
}

export async function syncRunsWithLimit(runIds,syncFn,maxConcurrency=MAX_SYNC_CONCURRENCY){
  const queue=[...new Set((runIds||[]).filter(Boolean))];
  if(!queue.length)return;
  const workers=Array.from({length:Math.min(Math.max(1,maxConcurrency),queue.length)},async()=>{
    while(queue.length){
      const id=queue.shift();
      if(!id)continue;
      await syncFn(id);
    }
  });
  await Promise.all(workers);
}

let display;
let activeStop=null;
let activeStore=null;
let mergedHostContext={};
let lastNotifiedHeight=0;
let lastSizingKey='';
let compactResizeListener=null;
let compactResizeWindow=null;

function resolveAvailableHeight(dims,win){
  if(Number.isFinite(dims?.height))return dims.height;
  if(Number.isFinite(dims?.maxHeight) && dims.maxHeight<=COMPACT_HEIGHT_THRESHOLD)return dims.maxHeight;
  if(win && Number.isFinite(win.innerHeight) && win.innerHeight>0)return win.innerHeight;
  if(Number.isFinite(dims?.maxHeight))return dims.maxHeight;
  return Infinity;
}

function applyCompactHeightAttr(appEl,availableHeight){
  const compact=availableHeight<=COMPACT_HEIGHT_THRESHOLD;
  if(appEl){
    if(compact)appEl.setAttribute('data-compact-height','true');
    else appEl.removeAttribute('data-compact-height');
  }
  return compact;
}

function mergeContainerDimensions(prevDims, incomingDims){
  const merged={...(prevDims || {})};
  if(!incomingDims || typeof incomingDims!=='object')return merged;
  const hasHeight=Object.hasOwn(incomingDims,'height');
  const hasMaxHeight=Object.hasOwn(incomingDims,'maxHeight');
  Object.assign(merged,incomingDims);
  if(hasMaxHeight && !hasHeight)delete merged.height;
  if(hasHeight && !hasMaxHeight)delete merged.maxHeight;
  return merged;
}

export function syncInlineAutoResize(ctx,{hostApp=app,doc=typeof document!=='undefined'?document:null,win=typeof window!=='undefined'?window:null}={}){
  const base=hostApp?.getHostContext?.();
  const baseObj=base && typeof base==='object'?base:{};
  const nextObj=ctx && typeof ctx==='object'?ctx:{};
  const prevMode=mergedHostContext.displayMode;
  const nextMode=nextObj.displayMode || baseObj.displayMode || prevMode || 'inline';
  const modeChanged=Boolean(prevMode && nextMode!==prevMode);
  let nextDims;
  if(modeChanged){
    nextDims=mergeContainerDimensions(null, nextObj.containerDimensions || baseObj.containerDimensions);
  }else{
    nextDims=mergeContainerDimensions(mergedHostContext.containerDimensions, baseObj.containerDimensions);
    nextDims=mergeContainerDimensions(nextDims, nextObj.containerDimensions);
  }
  mergedHostContext={
    ...mergedHostContext,
    ...baseObj,
    ...nextObj,
    displayMode:nextMode,
    containerDimensions:nextDims
  };
  const mode=mergedHostContext.displayMode || 'inline';
  const dims=mergedHostContext.containerDimensions || {};
  const flexible=mode==='fullscreen'?false:(mode==='inline' && !Number.isFinite(dims.height));
  const sizing=flexible?'flexible':'fixed';
  const sizingKey=`${mode}:${sizing}`;
  if(sizingKey!==lastSizingKey){
    lastSizingKey=sizingKey;
    lastNotifiedHeight=0;
  }
  const appEl=doc?.getElementById?.('app') || doc?.documentElement || null;
  appEl?.setAttribute?.('data-sizing',sizing);
  let targetH=null;
  if(flexible){
    targetH=Number.isFinite(dims.maxHeight) && dims.maxHeight>0
      ? Math.min(FLEXIBLE_PANEL_HEIGHT,Math.floor(dims.maxHeight))
      : FLEXIBLE_PANEL_HEIGHT;
    appEl?.style?.setProperty?.('--panel-height',`${targetH}px`);
    if(typeof hostApp?.sendSizeChanged==='function' && targetH!==lastNotifiedHeight){
      lastNotifiedHeight=targetH;
      try{void hostApp.sendSizeChanged({height:targetH});}catch{}
    }
  }else{
    appEl?.style?.removeProperty?.('--panel-height');
  }
  const compactHeight=applyCompactHeightAttr(appEl,resolveAvailableHeight(dims,win));
  if(win && typeof win.addEventListener==='function' && !compactResizeListener){
    compactResizeWindow=win;
    compactResizeListener=()=>{
      const curDims=mergedHostContext.containerDimensions || {};
      const el=doc?.getElementById?.('app') || doc?.documentElement || null;
      applyCompactHeightAttr(el,resolveAvailableHeight(curDims,win));
    };
    win.addEventListener('resize',compactResizeListener);
  }
  return {mode,sizing,flexible,targetH,compactHeight};
}

function releaseCompactResizeListener(){
  if(compactResizeListener && compactResizeWindow && typeof compactResizeWindow.removeEventListener==='function'){
    compactResizeWindow.removeEventListener('resize',compactResizeListener);
  }
  compactResizeListener=null;
  compactResizeWindow=null;
}

export function dispose(){
  const stop=activeStop;
  activeStop=null;
  activeStore=null;
  stop?.();
  releaseCompactResizeListener();
  lastNotifiedHeight=0;
  lastSizingKey='';
  display=undefined;
}
export const disconnect=dispose;

export async function connect(hostApp=app){
  let timer;
  hostApp.onteardown=async()=>{
    dispose();
    return {};
  };
  hostApp.ontoolinput=()=>{};
  markPanel('scriptMs');
  hostApp.ontoolresult=result=>{
    applyToolResultBinding(result);
  };
  hostApp.onhostcontextchanged = ctx => {
    setHostLocale(ctx?.locale);
    if(typeof document!=='undefined')applyTheme(document.documentElement,ctx);
    display?.update(ctx);
    if(capabilities(hostApp).read)syncInlineAutoResize(ctx,{hostApp});
  };
  try {
    await Promise.race([hostApp.connect(),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error(t('宿主连接超时。'))),10000);
    })]);
    markPanel('connectedMs');
    const ctx=hostApp.getHostContext?.();
    setHostLocale(ctx?.locale);
    if(typeof document!=='undefined')applyTheme(document.documentElement,ctx);
    const caps=capabilities(hostApp);
    if(!caps.read)return {ok:false,error:t('当前宿主不支持面板读取，请打开本机工作台。')};
    syncInlineAutoResize(ctx,{hostApp});
    return {ok:true,readOnly:!caps.write};
  } finally {clearTimeout(timer);}
}
export const expand=async()=>{
  await display.toggle();
  syncInlineAutoResize(app.getHostContext?.() || {},{hostApp:app});
};
export const panelCall=createPanelCall(app,{
  onCapabilitiesChanged(){
    void activeStore?.loadStatus?.()?.catch(()=>{});
  }
});
export function subscribe({onReady,onStateChange,onDisplay,onListAccess},store){
  activeStore=store;
  display=panelDisplay(app,info=>{
    onDisplay(info);
    if(info?.expanded===true || info?.expanded===false){
      syncInlineAutoResize({displayMode:info.expanded?'fullscreen':'inline'},{hostApp:app});
    }
  });
  let state;
  let busy=false, stopped=false, asked=false, incomplete=false;
  let pollTimer=null;
  let consecutiveFailures=0;
  const previous=new Map();

  function scheduleNext(){
    if(stopped)return;
    clearTimeout(pollTimer);
    const activeSessionId=store.state.fullPageSessionId || store.state.auxSessionId || '';
    const soon=incomplete && !consecutiveFailures;
    incomplete=false;
    const delay=soon ? COMPLETE_LIST_MS : computePollDelay({
      sessions:store.state.sessions,
      details:store.state.details,
      activeSessionId,
      consecutiveFailures
    });
    pollTimer=setTimeout(()=>{void poll();},delay);
  }

  async function poll(){
    if(stopped||busy)return;
    const hidden=typeof document!=='undefined' && document.hidden===true;
    // The first list is worth reading before the host shows the panel, so that it appears filled.
    if(hidden && asked){
      scheduleNext();
      return;
    }
    if(!asked)markPanel(hidden?'hiddenListMs':'listMs');
    asked=true;
    busy=true;
    let listing=true;
    try{
      incomplete=(await store.refreshSessions())?.partial===true;
      if(stopped)return;
      if (state === 'ready') void store.loadStatus?.().catch(()=>{});
      markPanel('listedMs');
      listing=false;
      consecutiveFailures=0;
      onListAccess(true);
      const live=new Set(store.state.sessions.map(s=>s.sessionId));
      for(const id of previous.keys())if(!live.has(id))previous.delete(id);
      const prioritizedRuns=[];
      const secondaryRuns=[];
      const activeSessionId=store.state.fullPageSessionId || store.state.auxSessionId || '';
      for(const s of store.state.sessions){
        const signature=sessionChangeSignature(s);
        if(s.latestRunId && store.state.details.has(s.sessionId)){
          if(previous.get(s.sessionId)!==signature) store.scheduleDetailRefresh(s.sessionId);
          if(ACTIVE_RUN_STATUSES.has(s.latestRunStatus)){
            if(activeSessionId && s.sessionId===activeSessionId) prioritizedRuns.push(s.latestRunId);
            else secondaryRuns.push(s.latestRunId);
          }
        }
        previous.set(s.sessionId,signature);
      }
      if(!stopped && (prioritizedRuns.length || secondaryRuns.length)){
        await syncRunsWithLimit([...prioritizedRuns,...secondaryRuns], runId => store.syncRunEvents(runId).catch(()=>{}), MAX_SYNC_CONCURRENCY);
      }
      if(!stopped && state!=='ready'){
        state='ready';
        onReady();
      }
    }catch(error){
      consecutiveFailures+=1;
      const next=panelFailure(error);
      if(!stopped && listing && (next==='denied' || next==='unauthorized'))onListAccess(false);
      if(!stopped && state!==next){
        state=next;
        onStateChange(next);
      }
    }finally{
      busy=false;
      if(!stopped)scheduleNext();
    }
  }

  let initialBindingDone=hostBinding.ready;
  const initialBindingPromise=(()=>{
    if(initialBindingDone)return Promise.resolve();
    if(capabilities(app).read){
      void panelCall('panel.preferences',{quick:true,start:true}).then(pref=>{
        markPanel('firstReadMs');
        if(stopped || !pref || typeof pref!=='object')return;
        if('hostConversationId' in pref || 'bound' in pref || 'hostKind' in pref){
          applyHostBindingHint({
            hostKind:pref.hostKind,
            hostConversationId:pref.hostConversationId,
            bound:pref.bound
          });
        }
      }).catch(()=>{});
    }
    return waitForInitialBinding().finally(()=>{initialBindingDone=true;});
  })();

  const onVisibility=()=>{
    if(stopped || (typeof document!=='undefined' && document.hidden))return;
    clearTimeout(pollTimer);
    if(!initialBindingDone){
      void initialBindingPromise.then(()=>{if(!stopped)void poll();});
      return;
    }
    void poll();
  };
  if(typeof document!=='undefined' && typeof document.addEventListener==='function'){
    document.addEventListener('visibilitychange',onVisibility);
  }

  const stop=()=>{
    stopped=true;
    clearTimeout(pollTimer);
    pollTimer=null;
    if(typeof document!=='undefined' && typeof document.removeEventListener==='function'){
      document.removeEventListener('visibilitychange',onVisibility);
    }
    releaseCompactResizeListener();
    lastNotifiedHeight=0;
    lastSizingKey='';
    display=undefined;
    if(activeStop===stop)activeStop=null;
    if(activeStore===store)activeStore=null;
  };
  activeStop=stop;
  void initialBindingPromise.then(()=>{
    if(!stopped)void poll();
  });
  return stop;
}
export const currentId=()=>hostBinding.hostConversationId || '';
// Only forward the paging controls for verification reads.
export const send=(method,params={})=>method==='runs.verify'
  ? panelCall(method,{runId:params.runId,offset:params.offset,limit:params.limit,output:params.output===true})
  : panelCall(method,params);
export const embedded=true;

export const openSettings=(port,section)=>requestLocalSettings(app,port,section);
export const canOpenSettings=()=>Boolean(app.getHostCapabilities()?.openLinks);

export const pickDirectory=async()=>({path:''});

export function _resetPanelStateForTest(){
  hostBinding={hostKind:'',hostConversationId:'',bound:false,ready:false};
  bindingFromToolResult=false;
  bindingWaitOver=false;
  bindingListeners.clear();
  flushBindingWaiters();
  mergedHostContext={};
  lastNotifiedHeight=0;
  lastSizingKey='';
  activeStore=null;
  releaseCompactResizeListener();
}
