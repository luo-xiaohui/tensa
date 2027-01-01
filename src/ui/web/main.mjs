import {toRpcErrorReply} from './panel-api.mjs';
import {t,getUiLocale,subscribeUiLocale,useUiLocale,watchSystemLanguages} from '../../i18n/ui.mjs';
import {settingsPage} from '../shared/settings-index.mjs';
import {renderStatusMark} from '../shared/status-mark.mjs';
import {hoverTipEvents,renderHoverTip} from '../shared/hover-tip.mjs';
import {PLUGIN_VERSION} from '../../shared/release.mjs';
import {setHostTabTitle} from '../shared/api.mjs';
import {describeRecoverableError} from '../shared/diagnostics-model.mjs';
import {createSelection,subscribeInboxTitle} from './selection.mjs';
import {icon,PanelMenu,PanelSettings,SettingsIndex,CopyableCommand,backendLabel} from './navigation.mjs';
import {createSubmission} from './dispatch.mjs';
import {createNewRunDialog} from '../shared/new-run-dialog.mjs';
import {trustedCliCommand} from '../shared/release-info.mjs';
import {createHomeComposer} from '../shared/home-composer.mjs';
import {UiPushHub} from '../shared/push-hub.mjs';
import React, {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {createUiKit} from '../native/bindings.mjs';
import {ensureNativeStyles} from '../native/styles.mjs';
import {createRpcStore,useStoreSlices} from '../native/rpc-store.mjs';
import {createSharedWidgets} from '../native/shared.mjs';
import {createWorkspaceView} from '../native/components/workspace.mjs';
import {createSettingsView} from '../native/components/settings-view.mjs';
import {pickDirectory,connect,subscribe,send,currentId,expand,embedded,openSettings,canOpenSettings,subscribeHostBinding,getHostBinding,applyHostBindingHint} from './browser.mjs';

const EMBEDDED_SCOPE_STORAGE_KEY='agysub:embedded-scope-v1';
const embeddedScopeMemory=new Map();
function embeddedScopeKey(hostKind,hostConversationId){
  return `${hostKind||''}:${hostConversationId||''}`;
}
function readEmbeddedScope(hostKind,hostConversationId){
  if(!hostConversationId)return 'all';
  const key=embeddedScopeKey(hostKind,hostConversationId);
  if(embeddedScopeMemory.has(key))return embeddedScopeMemory.get(key);
  try{
    const raw=globalThis.localStorage?.getItem(EMBEDDED_SCOPE_STORAGE_KEY);
    if(raw){
      const parsed=JSON.parse(raw);
      if(parsed && (parsed[key]==='session' || parsed[key]==='all')){
        embeddedScopeMemory.set(key,parsed[key]);
        return parsed[key];
      }
    }
  }catch{}
  return 'session';
}
function writeEmbeddedScope(hostKind,hostConversationId,scope){
  if(!hostConversationId || (scope!=='session' && scope!=='all'))return;
  const key=embeddedScopeKey(hostKind,hostConversationId);
  embeddedScopeMemory.set(key,scope);
  try{
    const raw=globalThis.localStorage?.getItem(EMBEDDED_SCOPE_STORAGE_KEY);
    const parsed=raw?JSON.parse(raw):{};
    const next=parsed && typeof parsed==='object'?{...parsed,[key]:scope}:{[key]:scope};
    globalThis.localStorage?.setItem(EMBEDDED_SCOPE_STORAGE_KEY,JSON.stringify(next));
  }catch{}
}

let activeEmbeddedBinding=embedded?getHostBinding():{hostKind:'',hostConversationId:'',bound:false,ready:true};
let activeEmbeddedScope=embedded && activeEmbeddedBinding.bound
  ? readEmbeddedScope(activeEmbeddedBinding.hostKind,activeEmbeddedBinding.hostConversationId)
  : 'session';
if(embedded){
  subscribeHostBinding(next=>{
    const prevId=activeEmbeddedBinding.hostConversationId;
    activeEmbeddedBinding=next;
    if(next.bound && next.hostConversationId && next.hostConversationId!==prevId){
      activeEmbeddedScope=readEmbeddedScope(next.hostKind,next.hostConversationId);
    }else if(!next.bound){
      activeEmbeddedScope='all';
    }
  });
}

watchSystemLanguages(window);
const appRoot=document.getElementById('app');
function updateDocumentLanguage(){
  document.documentElement.lang=getUiLocale().locale;
  // Inside a host the title is the name of a tab next to others.
  document.title=embedded?'Tensa':t('Tensa 工作台');
  if(!appRoot.childElementCount)appRoot.textContent=t('正在连接工作台…');
}
updateDocumentLanguage();
subscribeUiLocale(updateDocumentLanguage);
const root=createRoot(appRoot);
const qs=new URLSearchParams(location.search);
// The local launcher opens another tab. Carry only a short-lived page name across that hop.
const sectionKey='tensa:settings-section';
function rememberSection(){
  try { localStorage.setItem(sectionKey,JSON.stringify({section:qs.get('section'),at:Date.now()})); } catch {}
}
if(!embedded&&qs.get('tab')==='settings'){
  try {
    const pending=JSON.parse(localStorage.getItem(sectionKey));
    localStorage.removeItem(sectionKey);
    settingsPage.open(qs.get('section')||(Date.now()-pending?.at<60000&&pending.section));
  } catch {}
}
if(!embedded && location.pathname!=='/embed'){
  document.documentElement?.setAttribute?.('data-surface','console');
}
const adapter={
  web:true,
  embedded,
  currentConversationId:()=>{
    if(!embedded)return qs.get('conversationId')||currentId()||'';
    const b=activeEmbeddedBinding;
    if(b.bound && b.hostConversationId && activeEmbeddedScope==='session')return b.hostConversationId;
    return '';
  }
};
const base=createUiKit({React});
const UI={...base,Icon:props=>icon(props.name,props.size,{className:props.className,style:props.style})||h(base.Icon,props)};
const Widgets=createSharedWidgets(UI);
const call=(method,params,deadlineMs)=>method==='clipboard.copy'
  ? navigator.clipboard.writeText(params.text).then(()=>({ok:true}))
  : send(method,params,deadlineMs);
const store=createRpcStore({getConversationId:adapter.currentConversationId,transport:wire=>{
  const {id,method,params,deadlineMs}=JSON.parse(wire);
  void call(method,params,deadlineMs).then(res=>store.receive(id,res),e=>store.receive(id,toRpcErrorReply(e)));
}});
store.hostScoped=embedded;
const {SubagentWorkspaceView}=createWorkspaceView({UI,Widgets,store,adapter});
const {SettingsView}=createSettingsView({UI,store,adapter,pickDirectory:embedded?undefined:pickDirectory});
const NewRunDialog=createNewRunDialog({React});
const HomeComposer=createHomeComposer({UI,Widgets});
ensureNativeStyles();

const spotlightOpenHint=()=>t('按 ⌘ 空格，搜索 Tensa 打开');
function resolveOpenCommand(cliCmd=store.state.status?.cliCommand,flag='--open'){
  const cli=trustedCliCommand(cliCmd);
  return cli ? `${cli} ${flag==='--settings'?'settings':'open'}` : '';
}
function Workbench(){
  useUiLocale(React);
  useStoreSlices(React, store, ['status']);
  const [display,setDisplay]=React.useState({});
  const [canList,setCanList]=React.useState(!embedded);
  const [help,showHelp]=React.useState(false);
  const [searchOpen,openSearch]=React.useState(false);
  const [settings,show]=React.useState(!embedded && qs.get('tab')==='settings');
  const [status,setStatus]=React.useState('正在连接');
  const [authError,setAuthError]=React.useState(0);
  const [streamDisconnected,setStreamDisconnected]=React.useState(false);
  const [authCopied,setAuthCopied]=React.useState(false);
  const [authCopyFailed,setAuthCopyFailed]=React.useState(false);
  const opener=React.useRef(null);
  const formGeneration=React.useRef(0);
  const [loadingConfig,loading]=React.useState(false);
  const [creating,setCreating]=React.useState(false);
  const [newRun,compose]=React.useState(false);
  const [error,setError]=React.useState('');
  const [selection]=React.useState(()=>createSelection({embedded:embedded||location.pathname==='/embed'}));
  const [homeSignal,goHome]=React.useState(0);
  const [seed,select]=React.useState(selection.initialId);
  const [submission]=React.useState(()=>createSubmission(store,{
    // The host conversation still owns the draft in the “all conversations” view.
    getScope:()=>embedded?JSON.stringify([activeEmbeddedBinding.hostKind,activeEmbeddedBinding.hostConversationId]):''
  }));
  const [hostBinding,setHostBinding]=React.useState(()=>embedded?getHostBinding():{hostKind:'',hostConversationId:'',bound:false,ready:true});
  const [embeddedScope,setEmbeddedScope]=React.useState(()=>embedded && activeEmbeddedBinding.bound
    ? readEmbeddedScope(activeEmbeddedBinding.hostKind,activeEmbeddedBinding.hostConversationId)
    : 'session');
  const prevHostConvRef=React.useRef(hostBinding.bound?hostBinding.hostConversationId:'');
  const hadHostConvRef=React.useRef(Boolean(prevHostConvRef.current));
  const guard=React.useRef();
  function handleEmbeddedScopeChange(nextScope){
    if(!embedded || (nextScope!=='session' && nextScope!=='all'))return;
    activeEmbeddedScope=nextScope;
    setEmbeddedScope(nextScope);
    if(hostBinding.bound && hostBinding.hostConversationId){
      writeEmbeddedScope(hostBinding.hostKind,hostBinding.hostConversationId,nextScope);
    }
  }
  React.useEffect(()=>{
    if(!embedded)return undefined;
    const sync=next=>{
      setHostBinding(next);
      const nextId=next.bound?next.hostConversationId:'';
      const prevId=prevHostConvRef.current;
      if(nextId===prevId)return;
      prevHostConvRef.current=nextId;
      // First empty-to-bound transition adopts the initial view; any subsequent switch resets detail and compose state.
      const switched=Boolean(prevId) || hadHostConvRef.current;
      if(nextId){
        hadHostConvRef.current=true;
        const nextScope=readEmbeddedScope(next.hostKind,nextId);
        activeEmbeddedScope=nextScope;
        setEmbeddedScope(nextScope);
      }else{
        activeEmbeddedScope='all';
        setEmbeddedScope('all');
      }
      if(switched){
        select('');
        selection.remember('');
        setCreating(false);
        formGeneration.current++;
        loading(false);
        compose(false);
        setError('');
        goHome(n=>n+1);
      }
    };
    sync(getHostBinding());
    return subscribeHostBinding(sync);
  },[]);
  function changeTab(next){
    show(next);
    if(!embedded){
      const url=new URL(location.href);
      if(next)url.searchParams.set('tab','settings');else url.searchParams.delete('tab');
      history.replaceState(null,'',url.pathname+url.search);
    }
  }
  function openHealth(backend){settingsPage.openBackend(typeof backend==='string'?backend:'');changeTab(true);}
  // Leaving settings can be held up by unsaved changes; the way home is remembered until it is settled.
  const homeAfterSettings=React.useRef(false);
  function leaveSettings(){
    changeTab(false);
    if(homeAfterSettings.current)goHome(n=>n+1);
    homeAfterSettings.current=false;
  }
  function returnToSessions(){
    setCreating(false);
    if(!settings){goHome(n=>n+1);return;}
    if(guard.current)guard.current();
    else leaveSettings();
  }
  // A blank task starts on the home page; the dialog is for prepared drafts such as recovery or cross review.
  function openForm(draft={}){
    if(!Object.keys(draft||{}).length){goHome(n=>n+1);return;}
    opener.current=document.activeElement;
    const generation=++formGeneration.current;
    loading(true);
    setError('');
    compose(draft);
    void store.loadSettings().catch(()=>{}).finally(()=>{if(formGeneration.current===generation)loading(false);});
  }
  function closeForm(){
    formGeneration.current++;
    compose(false);setError('');
    const back=opener.current;
    setTimeout(()=>{(back?.isConnected?back:document.querySelector('[data-testid="agysub-new-run-btn"]'))?.focus?.();});
  }
  React.useEffect(()=>{
    const stopTitle = !embedded && location.pathname !== '/embed' ? subscribeInboxTitle(store, setHostTabTitle) : null;
    const hub=new UiPushHub(store);
    let generation=0;
    const stop=subscribe({
      onDisplay:setDisplay,
      onListAccess:setCanList,
      onReady(){
        hub.ready({refresh:!embedded});
        const token=++generation;
        setAuthError(0);
        setStreamDisconnected(false);
        setAuthCopyFailed(false);
        setStatus('已连接');
        void store.loadStatus().then(s=>{
          if(generation===token)setStatus(embedded?'全部对话':s?.standalone?'独立后台':'内置连接');
        }).catch(()=>{});
        if (!embedded) {
          void store.loadSettings().catch(()=>{});
        } else {
          // A settings view opened during startup may already have loaded the full projection.
          const initialSettings=store.state.settings;
          void call('panel.preferences', {ready:true,quick:true}).then(pref=>{
            if (generation!==token || !pref || typeof pref!=='object') return;
            if ('hostConversationId' in pref || 'bound' in pref || 'hostKind' in pref) {
              applyHostBindingHint({
                hostKind: pref.hostKind,
                hostConversationId: pref.hostConversationId,
                bound: pref.bound
              });
            }
            if (pref.global && typeof pref.global==='object' && store.state.settings===initialSettings) {
              store.state.settings = {
                ...(store.state.settings || {}),
                hostKind: pref.hostKind, platforms: pref.platforms, global: { ...(store.state.settings?.global || {}), ...pref.global }
              };
              store.applyLanguage(pref.global.uiLanguage,pref.settingsVersion);
              if (pref.consolePort) store.state.status={...store.state.status,consolePort:pref.consolePort};
              if (pref.modelCatalog) store.state.modelCatalog = pref.modelCatalog;
              if (pref.capabilities) store.state.capabilities = pref.capabilities;
              store.emit();
            }
          }).catch(()=>{});
        }
      },
      onBatch(items){
        hub.accept(items);
      },
      onAuthError(httpStatus){
        generation++;
        const code = httpStatus === 403 ? 403 : 401;
        setAuthError(code);
        setStreamDisconnected(false);
        setStatus(code === 403 ? '无访问权限' : '请重新打开工作台');
        hub.disconnected();
      },
      onStateChange(s){
        if(s==='denied'||s==='read_error'){
          generation++;
          setAuthError(s==='denied'?403:0);
          setStreamDisconnected(false);
          setStatus(s==='denied'?'无访问权限':'读取失败');
          store.handlePush({kind:'connection',ready:true});
        }else if(s==='unauthorized'){
          generation++;
          setAuthError(401);
          setStreamDisconnected(false);
          setStatus('请重新打开工作台');
          hub.disconnected();
        }else if(s==='reconnecting'||s==='auth_error'){
          generation++;
          if(s==='auth_error'){
            setAuthError(prev=>prev||401);
            setStreamDisconnected(false);
          }else{
            setAuthError(0);
            setStreamDisconnected(true);
          }
          setStatus(s==='auth_error'?'请重新打开工作台':'正在重连');
          hub.disconnected();
        }
      }
    },store);
    return ()=>{generation++;hub.dispose();stop?.();stopTitle?.();};
  },[]);
  const connection={text:t.group('connection',status),connecting:status.startsWith('正在'),ok:['独立后台','内置连接','已连接'].includes(status)};
  const online=['独立后台','内置连接','已连接','全部对话'].includes(status);
  const drafts=React.useSyncExternalStore(submission.subscribe,submission.unconfirmed);
  const openCmd=settings?resolveOpenCommand(undefined,'--settings'):resolveOpenCommand();
  const chooseFolder=embedded?null:async()=>{
    const {path}=await pickDirectory();
    if(path && (!path.startsWith('/') || /[\r\n]/.test(path))) throw Error(t('无法使用该路径，请另选文件夹。'));
    return path||'';
  };
  const panelReady=!embedded||Array.isArray(store.state.status?.supportedMethods);
  const canStart=canList&&!adapter.readOnly&&panelReady&&(!embedded||store.supportsMethod('runs.start'));
  function toggleCreate(){
    setCreating(!creating);
    openSearch(false);
    goHome(n=>n+1);
    if(!creating)void store.loadSettings().catch(()=>{});
  }
  async function openWorkbenchPage(page){
    if(!canOpenSettings()||!await openSettings(store.state.status?.consolePort,page).catch(()=>false))showHelp(true);
  }
  const panelActions=embedded?[
    ...(!settings&&canStart?[{id:'create',label:creating?t('返回会话'):t('新建任务'),onClick:toggleCreate}]:[]),
    ...(display.fullscreen?[{id:'expand',label:display.expanded?t('收起面板'):t('展开面板'),onClick:()=>expand().catch(()=>showHelp(true))}]:[]),
    ...(store.state.status?.panelAction===false?[{id:'workbench',label:adapter.readOnly?t('这里只能查看，去工作台操作'):t('去工作台切号、归档'),onClick:()=>openWorkbenchPage('health')}]:[]),
    {id:'web',label:t('在网页版打开'),onClick:()=>showHelp(true)}
  ]:undefined;
  const openSettingsAction={id:'settings',label:t('设置'),onClick:()=>changeTab(true)};
  const unreachable=['无访问权限','读取失败','请重新打开工作台','正在重连'].includes(status);
  return h(React.Fragment,null,
    embedded&&h('nav',{className:'bar','aria-label':t('工作台导航'),'data-embedded':true,'data-alert':unreachable?'true':undefined},
      settings
        ? h('button',{type:'button',className:'bar-back','aria-label':t('返回会话'),onClick:returnToSessions},icon('back',16),t('设置'))
        : hostBinding.bound && !unreachable
          ? h('div',{className:'asub-embedded-scope',role:'group','aria-label':t('会话范围'),'data-testid':'agysub-embedded-scope'},
              h('button',{type:'button','aria-pressed':embeddedScope==='session','data-testid':'agysub-embedded-scope-session',onClick:()=>handleEmbeddedScopeChange('session')},t('本对话')),
              h('button',{type:'button','aria-pressed':embeddedScope==='all','data-testid':'agysub-embedded-scope-all',onClick:()=>handleEmbeddedScopeChange('all')},t.in('会话范围','全部')))
          : h('span',{className:'connection',role:'status','data-online':online},renderStatusMark(h,online?'ok':connection.connecting?'run':'warn',{decorative:true}),h('span',null,connection.text)),
      h('span',{className:'bar-gap'}),
      !settings&&canStart&&h('button',{type:'button',className:'bar-back',onClick:toggleCreate},creating?t('返回会话'):t('新建')),
      !settings&&!creating&&canList&&h('button',{type:'button',className:'bar-icon','aria-label':t('搜索会话'),'aria-expanded':searchOpen,'data-testid':'agysub-panel-search',
        ...hoverTipEvents,onClick:()=>openSearch(!searchOpen)},icon('search',15),renderHoverTip(h,t('搜索会话'))),
      h(PanelMenu,{items:[...(settings?[]:[openSettingsAction]),...panelActions]})),
    !embedded&&!canList&&h('nav',{className:'bar','aria-label':t('工作台导航'),'data-embedded':false},
      h('div',{className:'brand'},h(UI.Icon,{name:'subagents',size:20}),h('strong',null,'Tensa')),
      h('div',{className:'tabs',role:'tablist','aria-label':t('主视图切换')},
        h('button',{type:'button',role:'tab','aria-selected':!settings,'aria-label':settings?t('返回会话'):t('会话'),title:settings?undefined:t('会话列表'),onClick:returnToSessions},icon('chat',14),t('会话')),
        h('button',{type:'button',role:'tab','aria-selected':settings,onClick:()=>changeTab(true)},icon('settings',14),t('设置'))),
      h('span',{className:'connection',role:'status','data-online':online},renderStatusMark(h,online?'ok':connection.connecting?'run':'warn',{decorative:true}),connection.text)),
    !embedded&&(authError>0||streamDisconnected)&&(()=>{
      const errCard=describeRecoverableError(
        authError===403
          ? {kind:'auth-403',status:403}
          : authError===401
            ? {kind:'auth-401',status:401}
            : {kind:'disconnect'}
      );
      return h('div',{className:'asub-auth-banner',role:'alert','data-testid':'agysub-auth-banner'},
        renderStatusMark(h,'err',{decorative:true}),
        h('div',{className:'asub-auth-banner-copy'},
          h('strong',{className:'asub-auth-banner-title'},errCard.title),
          h('span',{className:'asub-auth-banner-text'},`${errCard.cause} ${errCard.nextStep}`)),
        openCmd
          ? h('div',{className:'asub-auth-banner-actions'},
              h('code',{className:'asub-auth-banner-cmd',style:{userSelect:'all'}},openCmd),
              h('button',{type:'button',className:'compact',onClick:()=>{
                setAuthCopyFailed(false);
                void call('clipboard.copy',{text:openCmd}).then(()=>{
                  setAuthCopied(true);
                  setTimeout(()=>setAuthCopied(false),1500);
                }).catch(()=>{
                  setAuthCopied(false);
                  setAuthCopyFailed(true);
                });
              }},authCopied?t('已复制'):t('复制打开命令')),
              authCopyFailed&&h('small',{className:'asub-auth-copy-error',role:'status'},t('浏览器不允许复制，请手动选中上方命令')))
          : h('span',{className:'asub-auth-banner-fallback'},spotlightOpenHint()));
    })(),
    help&&h('div',{className:'web-help','data-testid':'agysub-web-help'},
      h('div',{className:'web-help-head'},
        h('span',null,openCmd?t('按 ⌘ 空格搜索「Tensa」，或在终端执行'):spotlightOpenHint()),
        h('button',{type:'button',className:'web-help-close','aria-label':t('关闭提示'),...hoverTipEvents,onClick:()=>showHelp(false)},icon('close',14),renderHoverTip(h,t('关闭')))),
      openCmd&&h(CopyableCommand,{text:openCmd,onCopy:text=>call('clipboard.copy',{text}),label:t('复制命令')})),
    !settings&&!canList&&status!=='正在连接'&&h('div',{className:'web-help',role:'status'},t('暂时无法读取会话。面板会自动重试，也可打开网页版。')),
    canList&&error&&!newRun&&h('div',{className:'alert-banner',role:'alert','data-testid':'agysub-web-error-banner'},
      renderStatusMark(h,'err',{decorative:true}),
      h('span',{className:'alert-banner-text'},error),
      h('div',{className:'alert-banner-actions'},
        h('button',{type:'button',className:'alert-banner-btn',onClick:()=>{
          setError('');
          void store.refreshSessions?.().catch(e=>setError(e?.message||String(e)));
        }},t('重试')),
        h('button',{type:'button',className:'alert-banner-btn',onClick:()=>setError('')},t('关闭')))),
    canStart&&!newRun&&!settings&&drafts.length>0&&h('div',{className:'receipts'},
      renderStatusMark(h,'warn',{decorative:true}),
      h('span',null,t('派发未确认，请先检查会话。')),
      ...drafts.map((draft,i)=>h('button',{type:'button',key:i,onClick:()=>openForm(draft)},
        t`恢复填写 · ${backendLabel(draft.backend)} · ${String(draft.prompt||'').slice(0,28)}`))),
    h('section',{className:'view',hidden:settings||!canList},h(SubagentWorkspaceView,{
      visible:!settings&&canList,initialSessionId:seed,homeSignal,
      renderHome:canStart&&(!embedded||creating)?extra=>h(HomeComposer,{
        store,embedded,surface:'web',submission,pickDirectory:chooseFolder,canSubmit:canList,onOpenHealth:openHealth,
        draftKey:embedded?(hostBinding.bound?hostBinding.hostConversationId:''):'',...extra,
        onSubmitted:result=>{setCreating(false);if(result?.sessionId)select(result.sessionId);},onRefreshError:setError
      }):null,
      shellNav:embedded?null:{onSettings:()=>changeTab(true),status:connection},
      onOpenNewRunDraft:canStart?openForm:undefined,
      onSelectionChange:id=>{if(id)setCreating(false);selection.remember(id);select(id||'');},
      conversationId:embedded?(embeddedScope==='session'&&hostBinding.bound?hostBinding.hostConversationId:''):adapter.currentConversationId(),
      embeddedScope:embedded?embeddedScope:undefined,
      embeddedBound:embedded?hostBinding.bound:false,
      embeddedHostKind:embedded?hostBinding.hostKind:'',
      onEmbeddedScopeChange:embedded?handleEmbeddedScopeChange:undefined,
      dialogOpen:Boolean(newRun&&canList),
      // An open session hides the bar above, so its menu has the same buttons.
      panelActions:panelActions&&[openSettingsAction,...panelActions],
      ...(embedded&&{searchOpen,onSearchOpen:openSearch,onOpenHealth:openHealth})
    })),
    settings&&!panelReady&&h('div',{role:'status'},t('正在读取面板设置…')),
    settings&&panelReady&&(embedded&&!store.supportsMethod('panel.settings')?h(PanelSettings,{mark:h(UI.Icon,{name:'subagents',size:19}),send,openSettings:canOpenSettings()?openSettings:null}):
      h('section',{className:'view asub-page settings-page'},
        h(SettingsIndex,{brandIcon:h(UI.Icon,{name:'subagents',size:18}),onBack:returnToSessions,
          onHome:()=>{homeAfterSettings.current=true;returnToSessions();},
          status:{text:connection.ok?`v${PLUGIN_VERSION}`:connection.text,ok:connection.ok}}),
        h(SettingsView,{onBack:leaveSettings,onOpenWorkbench:openWorkbenchPage,onCancelLeave:()=>{homeAfterSettings.current=false;},onNavigateSession:sid=>{
          if(sid){
            if(embedded&&hostBinding.bound&&!store.state.sessions.some(s=>s.sessionId===sid))handleEmbeddedScopeChange('all');
            setCreating(false);select(sid);selection.remember(sid);
          }
          changeTab(false);
        },registerBackGuard:f=>{guard.current=f;}}))),
    newRun&&canList&&h(NewRunDialog,{
      store,
      surface:'web',
      embedded,
      draft:newRun,
      returnConvId:adapter.currentConversationId(),
      submission,
      pickDirectory:chooseFolder,
      loadingConfig,
      canSubmit:canList,
      onClose:closeForm,
      onSubmitted:result=>{setCreating(false);if(result?.sessionId)select(result.sessionId);},
      onRefreshError:setError
    }));
}
function LockedView({auth,landing,settingsCmd,openConsoleCmd}){
  useUiLocale(React);
  return landing?h('div',{className:'locked settings-gate'},
    h('section',null,
      h('div',{className:'brand'},h(UI.Icon,{name:'subagents',size:20}),h('strong',null,t('Tensa 设置'))),
      h('h1',null,t('在这台 Mac 上打开设置')),
      h('p',null,t('本机应用将在新标签页打开完整工作台，你可以在那里修改四个后端的配置。')),
      h('a',{href:'tensa://settings',onClick:rememberSection,className:'utility'},icon('external',15),t('启动 Tensa 设置')),
      h('p',null,t('没有响应时，按 ⌘ 空格搜索「Tensa」后点「设置」。')),
      settingsCmd&&h('details',{className:'web-details'},
        h('summary',null,icon('chevron_right',14,{className:'web-details-chevron'}),t('终端打开方式')),
        h(CopyableCommand,{text:settingsCmd,label:t('复制命令')}))
    )):h('div',{className:'locked'},
    h('section',null,
      h('div',{className:'brand'},h(UI.Icon,{name:'subagents',size:20}),h('strong',null,t('Tensa 工作台'))),
      auth.error!==spotlightOpenHint()&&h('p',null,auth.error),
      h('p',{className:'locked-hint'},openConsoleCmd?t('按 ⌘ 空格搜索「Tensa」，或在终端执行'):spotlightOpenHint()),
      openConsoleCmd&&h(CopyableCommand,{text:openConsoleCmd,label:t('复制命令')})));
}
connect().catch(()=>({ok:false,error:t('请从本机打开工作台。')})).then(auth=>{
  adapter.readOnly=!!auth.readOnly;
  const landing=!embedded&&location.pathname==='/console'&&qs.get('tab')==='settings';
  const settingsCmd=resolveOpenCommand(auth?.cliCommand,'--settings');
  const openConsoleCmd=resolveOpenCommand(auth?.cliCommand,'--open');
  root.render(auth.ok?h(Workbench):h(LockedView,{auth,landing,settingsCmd,openConsoleCmd}));
});
