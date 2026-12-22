import { canRestart } from './Updates.tsx';

export type AttachmentApi = <T>(path:string,token:string,body:unknown)=>Promise<T>;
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

export async function checkAttachments(api:AttachmentApi,token:string,action:'inspect'|'clean'|'maintain',stamp?:string) {
  if (action!=='inspect' && !canRestart()) throw new Error('Pending edits',{cause:'attachmentBusy'});
  return api<AttachmentSummary>('/v1/storage/attachments',token,{action,protected:recoveryImages(),stamp});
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
