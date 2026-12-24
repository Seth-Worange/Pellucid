import { hubUnavailable } from './hub-client.ts';
import { canRestart } from './Updates.tsx';

export type AttachmentApi = <T>(path:string,token:string,body:unknown,method?:string,signal?:AbortSignal)=>Promise<T>;
export type AttachmentSummary = {
  count:number; bytes:number; stamp:string; removed:number; failed:number; changed:boolean;
};

// Send only managed filenames. A storage access error must abort cleanup rather
// than silently turning an unreadable recovery buffer into an empty one.
function recoveryImages() {
  const names = new Set<string>();
  for (let i=0; i<localStorage.length; i++) {
    const key=localStorage.key(i);
    if (!key || !/^pellucid-(note-recovery|pdf-drawings):/.test(key)) continue;
    const value=localStorage.getItem(key) ?? '';
    for (const match of value.matchAll(/[a-f0-9]{64}\.(?:png|jpg|webp)/gi)) names.add(match[0].toLowerCase());
  }
  return [...names];
}

// Coalesce concurrent previews, never reuse a result across edits or a cleanup.
let inspection:{api:AttachmentApi;token:string;key:string;request:Promise<AttachmentSummary>}|undefined;
async function inspect(api:AttachmentApi,token:string,names:string[]) {
  for(let attempt=0;;attempt++) {
    const signal=AbortSignal.timeout(6000);
    try {
      return await api<AttachmentSummary>('/v1/storage/attachments',token,{action:'inspect',protected:names},'POST',signal);
    } catch(error) {
      if (attempt || (!signal.aborted && !hubUnavailable(error) && !(error instanceof TypeError))) throw error;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
  }
}

export async function checkAttachments(api:AttachmentApi,token:string,action:'inspect'|'clean'|'maintain',stamp?:string) {
  if (action!=='inspect' && !canRestart()) throw new Error('Pending edits',{cause:'attachmentBusy'});
  const names=recoveryImages();
  if (action!=='inspect') {
    inspection=undefined;
    return api<AttachmentSummary>('/v1/storage/attachments',token,{action,protected:names,stamp});
  }
  const key=names.join(',');
  if (inspection?.api===api && inspection.token===token && inspection.key===key) return inspection.request;
  const request=inspect(api,token,names).finally(()=>{if(inspection?.request===request)inspection=undefined;});
  inspection={api,token,key,request};
  return request;
}

export function maintainAttachments(api:AttachmentApi,token:string) {
  // Never hold up startup. If a tab is editing or a sync is active, try later.
  const run=()=>{ void checkAttachments(api,token,'maintain').catch(()=>{}); };
  const first=window.setTimeout(run,30_000);
  const hourly=window.setInterval(run,60*60_000);
  return ()=>{
    window.clearTimeout(first);
    window.clearInterval(hourly);
  };
}
