import React,{createElement as h} from 'react';
import {renderReleaseInfo} from '../shared/release-info.mjs';
import {settingsDestination} from './panel-api.mjs';
import {formatModelLabel} from '../native/shared.mjs';
import {effortLabel} from '../../shared/model-catalog.mjs';
import {createSettingsIndex} from '../shared/settings-index.mjs';

const paths={
 folder:'M3 7V5.5A1.5 1.5 0 0 1 4.5 4H9l2.5 3h8A1.5 1.5 0 0 1 21 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5V7ZM3 10h18',
 settings:'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0M13 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
 chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 2-2M8 9h9M8 13h6',
 external:'M13 4h7v7M20 4l-9 9M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4',
 add:'M12 5v14M5 12h14', refresh:'M20 11a8 8 0 1 0-2 6M20 5v6h-6',
 fork_right:'M7 4a2 2 0 1 0 0 4a2 2 0 1 0 0-4M7 16a2 2 0 1 0 0 4a2 2 0 1 0 0-4M17 5a2 2 0 1 0 0 4a2 2 0 1 0 0-4M7 8v8M17 9v2a4 4 0 0 1-4 4H7',
 archive:'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v2A1.5 1.5 0 0 1 18.5 9h-13A1.5 1.5 0 0 1 4 7.5zM5.5 9v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9M10 13h4',
 unarchive:'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v2A1.5 1.5 0 0 1 18.5 9h-13A1.5 1.5 0 0 1 4 7.5zM5.5 9v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9M12 17v-5m-2.5 2.5L12 12l2.5 2.5',
 dock_to_right:'M3 5h18v14H3zM10 5v14',
 open_in_full:'M14 4h6v6M4 14v6h6m10-16-6 6m-4 4-6 6',
 close_fullscreen:'M4 10h6V4m10 10h-6v6M4 4l6 6m4 4 6 6',
 account_tree:'M12 7v5M6 17v-2.5A2.5 2.5 0 0 1 8.5 12h7A2.5 2.5 0 0 1 18 14.5V17M9.5 3.5h5a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1ZM3.5 17h5a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1ZM15.5 17h5a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z',
 check_circle:'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0m5 0 3 3 5-6',
 check:'M5 12l4 4L19 6', close:'M6 6l12 12M6 18 18 6',
 content_copy:'M9 9h11v12H9zM5 15H4V3h11v2',
 search:'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M20 20l-4-4', back:'M15 6l-6 6 6 6',
 chevron_right:'M9 6l6 6-6 6', expand_more:'M6 9l6 6 6-6'
};
export function icon(name,size=15,props={}){
  return paths[name]&&h('svg',{'aria-hidden':true,width:size,height:size,viewBox:'0 0 24 24',
    fill:'none',stroke:'currentColor',strokeWidth:1.9,strokeLinecap:'round',strokeLinejoin:'round',...props},h('path',{d:paths[name]}));
}

export const BACKEND_LABELS=Object.freeze({
  claude:'Claude Code',
  codex:'OpenAI Codex',
  agy:'Antigravity CLI',
  'gemini-desktop':'Gemini Desktop'
});
const perms=Object.freeze({
  'read-only':'只读',
  'workspace-write':'编辑',
  'workspace-exec':'编辑与命令',
  'full-access':'完全访问'
});

export function backendLabel(id){
  const raw=String(id||'').trim();
  return BACKEND_LABELS[raw]||raw||'未设置';
}

export function permLabel(value){
  const raw=String(value||'').trim();
  return perms[raw]||raw||'未设置';
}

export function CopyableCommand({text,onCopy,label='复制',copiedLabel='已复制',className=''}){
  const [state,setState]=React.useState('idle');
  const timerRef=React.useRef(null);
  React.useEffect(()=>()=>{if(timerRef.current)clearTimeout(timerRef.current);},[]);
  function handleCopy(){
    const run=typeof onCopy==='function'
      ? ()=>Promise.resolve(onCopy(text))
      : ()=>navigator.clipboard?.writeText
        ? navigator.clipboard.writeText(text)
        : Promise.reject(new Error('clipboard unavailable'));
    void run().then(()=>{
      setState('copied');
      if(timerRef.current)clearTimeout(timerRef.current);
      timerRef.current=setTimeout(()=>setState('idle'),1500);
    }).catch(()=>{
      setState('failed');
      if(timerRef.current)clearTimeout(timerRef.current);
      timerRef.current=setTimeout(()=>setState('idle'),2400);
    });
  }
  const btnText=state==='copied'?copiedLabel:(state==='failed'?'复制失败':label);
  return h('div',{className:'web-copy-row'+(className?' '+className:'')},
    h('code',{style:{userSelect:'all'}},text),
    h('button',{
      type:'button',
      className:'web-copy-btn',
      'data-copied':state==='copied'?'true':undefined,
      'aria-label':btnText,
      onClick:handleCopy
    },icon(state==='copied'?'check':'content_copy',13),btnText));
}

export function geminiPanelHealth(p){
  const driver=String(p?.desktopDriver||p?.driver||p?.activeDriver||'').trim().toLowerCase();
  const forceCua=driver==='cua';
  const cua=p?.cuaCompat||p?.checks?.cuaCompat;
  const cuaBad=Boolean(cua&&(cua.ok===false||(cua.state&&cua.state!=='ok')));
  if(p?.available===true&&(!forceCua||!cuaBad))return {ready:true,text:'就绪'};
  if(p?.available==null&&(!forceCua||!cuaBad))return null;
  const cuaReason=(Array.isArray(cua?.errors)&&cua.errors.find(e=>typeof e==='string'&&e.trim())?.trim())
    ||(cua?.daemon==='offline'?'守护进程未运行':cua?.daemon==='unhealthy'?'守护进程异常'
      :(cua?.accessibility==='fail'||cua?.axCapability==='fail')?'缺少辅助功能权限'
      :cua?.windowServer==='fail'?'窗口服务不可用'
      :cua?.state==='incompatible'?'接口契约不兼容':'');
  const directReason=(typeof p?.error==='string'&&p.error.trim())||(typeof p?.reason==='string'&&p.reason.trim())||'';
  const hostReason=!p?.available&&p?.checks?.macAgentHost?.ok===false?'MCP 主机未就绪':'';
  const reason=forceCua?(cuaReason||directReason||hostReason):(directReason||cuaReason||hostReason);
  return {ready:false,text:reason?`不可用 · ${reason}`:'不可用'};
}

/** The ⋯ menu of the host panel. It looks like the one of an open session. */
export function PanelMenu({items}){
  const [open,setOpen]=React.useState(false);
  const root=React.useRef(null);
  React.useEffect(()=>{
    if(!open)return undefined;
    const outside=e=>{if(!root.current?.contains(e.target))setOpen(false);};
    const key=e=>{if(e.key==='Escape'&&!e.isComposing){e.preventDefault();setOpen(false);root.current?.querySelector('button')?.focus();}};
    document.addEventListener('mousedown',outside);
    document.addEventListener('keydown',key);
    return ()=>{document.removeEventListener('mousedown',outside);document.removeEventListener('keydown',key);};
  },[open]);
  return h('div',{ref:root,className:'asub-more-wrap'},
    h('button',{type:'button',className:'bar-icon',title:'更多','aria-label':'更多','aria-haspopup':'menu','aria-expanded':open,'data-testid':'agysub-panel-more',
      onClick:()=>setOpen(!open)},h('span',{className:'asub-more-dots','aria-hidden':true},'⋯')),
    open&&h('div',{className:'asub-more-menu',role:'menu','aria-label':'面板操作'},items.map(({id,label,onClick})=>h('button',{
      key:id,type:'button',role:'menuitem',className:'asub-more-item','data-testid':`agysub-panel-more-${id}`,onClick:()=>{setOpen(false);onClick();}
    },h('span',{className:'asub-more-item-label'},label)))));
}

export function PanelSettings({send,openSettings,mark}){
  const [config,set]=React.useState(null);
  const [launchState,report]=React.useState('idle');
  const [revision,reload]=React.useState(0);
  React.useEffect(()=>{
    let live=true;
    set(null);
    send('panel.preferences',{}).then(v=>{if(live)set(v?.global&&v?.platforms?v:false);},()=>{if(live)set(false);});
    return ()=>{live=false;};
  },[revision]);
  async function launch(){
    report('opening');
    const opened=await openSettings(config?.consolePort).catch(()=>false);
    report(opened?'sent':'manual');
  }
  const copyText=text=>{
    if(navigator.clipboard?.writeText){
      return navigator.clipboard.writeText(text).catch(()=>send('clipboard.copy',{text}));
    }
    return send('clipboard.copy',{text});
  };
  const address=settingsDestination(config?.consolePort);
  const g=config?.global;
  const canOpen=address&&openSettings&&launchState!=='manual';
  const backendRow=([id,label])=>{
    const p=config.platforms[id];
    if(!p)return null;
    // "Gemini Neon (High)" already names the effort that follows.
    const model=(formatModelLabel(id,p.defaultModel)||p.defaultModel||'').replace(/ \((?:low|medium|high|xhigh|max)\)$/i,'');
    const health=!p.enabled?null:id==='gemini-desktop'?geminiPanelHealth(p):(p.available!=null?{ready:p.available,text:p.available?'就绪':'检测没通过'}:null);
    return h('li',{key:id,'data-off':p.enabled?undefined:'true'},
      h('i',{className:'asub-backend-dot','data-backend':id,'aria-hidden':true}),
      h('strong',null,label),
      h('span',{className:'pref-state','data-ready':health?.ready},!p.enabled?'已停用':health&&h(React.Fragment,null,
        h('i',{className:'asub-status-dot','data-tone':health.ready?'ok':'warn','aria-hidden':true}),health.text)),
      p.enabled&&h('small',null,[model,p.defaultEffort&&effortLabel(p.defaultEffort),permLabel(p.defaultPermission),
        p.permissionCeiling!==g.permissionCeiling&&`上限 ${permLabel(p.permissionCeiling)}`].filter(Boolean).map((part,i)=>h('span',{key:i},part))));
  };
  return h('section',{className:'panel-settings view', 'aria-label':'Tensa 设置'},
    h('div',{className:'preferences'},
      h('div',{className:'pref-open'},
        h('span',null,'这里只能看，修改要到工作台'),
        canOpen&&h('button',{type:'button',className:'primary utility',disabled:launchState==='opening',onClick:launch},icon('external',13),launchState==='opening'?'正在打开…':'在 Tensa 中打开设置')),
      launchState==='sent'&&h('p',{role:'status'},'已经请求打开。请在浏览器里点「启动 Tensa 设置」。'),
      launchState==='manual'&&h('p',{role:'status'},'没能打开页面，请用下面的其他办法。'),
      config===null?h('p',{role:'status'},'正在读取设置…'):!g?h('p',{role:'status'},'暂时读不到设置。',h('button',{type:'button',className:'utility',onClick:()=>reload(x=>x+1)},'重试')):h(React.Fragment,null,
        h('div',{className:'pref-title'},h('h2',null,'后端'),
          h('button',{type:'button',className:'pref-refresh',title:'重新检测','aria-label':'重新检测后端',onClick:()=>reload(x=>x+1)},icon('refresh',13))),
        h('ul',{className:'pref-card pref-backends'},...Object.entries(BACKEND_LABELS).map(backendRow)),
        h('div',{className:'pref-title'},h('h2',null,'默认')),
        h('dl',{className:'pref-card'},...[
          ['后端',backendLabel(g.defaultBackend)],
          ['权限',permLabel(g.defaultPermission)],
          ['权限上限',permLabel(g.permissionCeiling)],
          ['最多同时运行',g.maxConcurrent??'未设置']
        ].map(([k,v])=>h('div',{key:k},h('dt',null,k),h('dd',null,v))))),
      h('details',{className:'web-details',open:launchState==='manual'||undefined},
        h('summary',null,icon('chevron_right',14,{className:'web-details-chevron'}),'打开设置的其他办法'),
        h('p',null,'按 ⌘ 空格搜索「Tensa」，打开后点「设置」。'),
        address&&h('p',null,'或者把地址复制到浏览器，再点「启动 Tensa 设置」：'),
        address&&h(CopyableCommand,{text:address,onCopy:copyText,label:'复制'}),
        h('p',null,'或者在终端执行：'),
        h(CopyableCommand,{text:'tensa settings',onCopy:copyText,label:'复制'})),
      h('div',{className:'pref-version'},mark,renderReleaseInfo(h,config))));
}

export const SettingsIndex = createSettingsIndex(React);
