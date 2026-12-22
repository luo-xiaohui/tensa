import React,{createElement as h} from 'react';
import {renderReleaseInfo} from '../shared/release-info.mjs';
import {settingsDestination} from './panel-api.mjs';
import {formatModelLabel} from '../native/shared.mjs';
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
  const terminalSettingsCmd='tensa settings';
  const g=config?.global;
  return h('section',{className:'panel-settings view', 'aria-label':'Tensa 设置'},
    h('div',{className:'preferences'},
      h('div',{className:'pref-head'},h('h2',null,mark,'Tensa 设置'),
        h('button',{type:'button',onClick:()=>reload(x=>x+1),className:'utility'},icon('refresh'),'刷新')),
      renderReleaseInfo(h,config),
      h('div',{className:'launcher-row'},
        h('span',null,h('kbd',null,'⌘'),h('kbd',null,'空格'),' 搜索「Tensa」后点「设置」'),
        address&&openSettings&&launchState!=='manual'&&h('button',{type:'button',className:'primary utility',disabled:launchState==='opening',onClick:launch},icon('external'),launchState==='opening'?'正在打开…':'打开完整设置')),
      launchState==='sent'&&h('div',{role:'status'},'已向宿主发送请求。请在浏览器点「启动 Tensa 设置」。'),
      launchState==='manual'&&h('div',{role:'status'},'宿主未打开页面。请用上方快捷键，或展开下方「浏览器打开方式」。'),
      h('p',null,'此处仅供查看。在本机工作台修改设置后，所有宿主都会生效。'),
      config===null?h('p',{role:'status'},'正在读取设置…'):!g?h('p',{role:'status'},'当前无法读取设置摘要。'):h(React.Fragment,null,
        h('div',{className:'pref-grid'},...Object.entries(BACKEND_LABELS).map(([id,label])=>{
          const p=config.platforms[id];
          const health=p&&p.enabled?(id==='gemini-desktop'?geminiPanelHealth(p):(p.available!=null?{ready:p.available,text:p.available?'就绪':'探测未通过'}:null)):null;
          return p&&h('article',{key:id,'data-backend':id},
            h('strong',null,h('i',{className:'asub-backend-dot','data-backend':id}),label),
            h('span',null,p.enabled?[formatModelLabel(id,p.defaultModel)||p.defaultModel,p.defaultEffort].filter(Boolean).join(' · '):'已停用'),
            p.enabled&&h('small',null,permLabel(p.defaultPermission),' · 上限 ',permLabel(p.permissionCeiling)),
            health&&h('small',{className:'health-label','data-ready':health.ready},
              h('i',{className:'asub-status-dot','data-tone':health.ready?'ok':'warn','aria-hidden':true}),
              health.text));
        })),
        h('dl',null,...[
          ['默认执行后端',backendLabel(g.defaultBackend)],
          ['默认权限',permLabel(g.defaultPermission)],
          ['全局权限上限',permLabel(g.permissionCeiling)],
          ['最大并发',g.maxConcurrent??'未设置']
        ].map(([k,v])=>h('div',{key:k},h('dt',null,k),h('dd',null,v))))),
      address&&h('details',{className:'web-details'},
        h('summary',null,icon('chevron_right',14,{className:'web-details-chevron'}),'浏览器打开方式'),
        h('p',null,'复制本机地址到浏览器，然后点「启动 Tensa 设置」。'),
        h(CopyableCommand,{text:address,onCopy:copyText,label:'复制地址'})),
      terminalSettingsCmd&&h('details',{className:'web-details'},
        h('summary',null,icon('chevron_right',14,{className:'web-details-chevron'}),'终端打开方式'),
        h(CopyableCommand,{text:terminalSettingsCmd,onCopy:copyText,label:'复制命令'}))));
}

export const SettingsIndex = createSettingsIndex(React);
