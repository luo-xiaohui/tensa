import {initAuthSession,apiJson,authedFetch,clearConsoleToken,getConsoleToken,startEventStream,getHostConversationId} from '../shared/api.mjs';
export const connect=initAuthSession;
export const subscribe=startEventStream;
export const currentId=getHostConversationId;
export const embedded=false;
export const expand=()=>Promise.resolve();
export async function send(method,params,deadlineMs){
  const res=await authedFetch('/api/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params,deadlineMs})});
  const text=await res.text();
  let data={};
  try{data=text?JSON.parse(text):{};}catch{}
  if(!res.ok){
    if(res.status===401&&getConsoleToken())clearConsoleToken();
    const err=new Error(data.error||`HTTP ${res.status}`);
    err.status=res.status;
    err.code=data.code||'api-error';
    if(Number.isFinite(data.retryAfterMs))err.retryAfterMs=data.retryAfterMs;
    if(Array.isArray(data.overlappingDirtyFiles))err.overlappingDirtyFiles=data.overlappingDirtyFiles;
    if(Array.isArray(data.ignoredFiles))err.ignoredFiles=data.ignoredFiles;
    if(Number.isFinite(data.ignoredFileCount))err.ignoredFileCount=data.ignoredFileCount;
    if(typeof data.ignoredFilesTruncated==='boolean')err.ignoredFilesTruncated=data.ignoredFilesTruncated;
    if(Number.isFinite(data.targetDirtyCount))err.targetDirtyCount=data.targetDirtyCount;
    throw err;
  }
  return data;
}

export const openSettings=async()=>false;

export const canOpenSettings=()=>false;

export const pickDirectory=signal=>apiJson('/api/pick-directory',{method:'POST',signal});
export const subscribeHostBinding=()=>()=>{};
export const getHostBinding=()=>({hostKind:'',hostConversationId:'',bound:false,ready:true});
export const applyHostBindingHint=()=>{};
