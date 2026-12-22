import { useLayoutEffect, useRef, useState } from 'react';
import { Check, CloudOff, Columns2, LockKeyhole, Pencil, RefreshCw } from 'lucide-react';
import type { createNoteEditor } from './note-editor.ts';
import type { NoteAccess, NoteLeaseCommand, NoteLeaseReply } from './note-lease.ts';

type Options={
  editor:ReturnType<typeof createNoteEditor>;
  path:string; token:string; visible:boolean; en?:boolean;
  onReview?:()=>void;
  api:<T>(path:string,token:string,body:NoteLeaseCommand)=>Promise<T>;
};
type State=NoteAccess|'checking'|'starting'|'finishing';
const writing=(s:State)=>s==='editing' || s==='offline';

// One active controller per visible editor. Merely reading a synced note does
// not reserve it. The browser talks to the paired Hub, never to Supabase.
export function useNoteAccess({editor,path,token,visible,api,en,onReview}:Options) {
  const [state,setState]=useState<State>('checking');
  const action=useRef<()=>void>(()=>{});
  useLayoutEffect(()=>{
    if (!visible) return;
    const client=crypto.randomUUID();
    let active=true, held=false, working=false, closing=false;
    let current:State='checking', deadline=0, sequence=0;
    let heartbeat:ReturnType<typeof setTimeout>, expiry:ReturnType<typeof setTimeout>;
    const request=(action:NoteLeaseCommand['action'])=>api<NoteLeaseReply>(path+'/note/edit',token,{action,client});
    function display(s:State) {
      current=s;
      if (active) setState(s);
    }
    function clearTimers() { clearTimeout(heartbeat); clearTimeout(expiry); }
    function stop(s:State) {
      clearTimers();
      held=false;
      editor.setEditClient();
      display(s);
    }
    async function check(op:'status'|'start'|'renew') {
      if (!active || working || closing) return;
      working=true;
      if (!held) display(op==='start' ? 'starting' : 'checking');
      const resuming=held;
      const id=++sequence;
      try {
        if (current==='offline' && editor.getSnapshot().status==='editing') await editor.save();
        if (id!==sequence || !active) return;
        const sent=Date.now();
        const result=await request(op);
        if (id!==sequence) return;
        if (!active || (resuming && !held)) {
          if (writing(result.state)) await request('finish');
          return;
        }
        if (!writing(result.state)) return stop(result.state);
        deadline=sent+(result.validFor ?? 0)-2000;
        if (deadline<=Date.now()) return stop('lost');
        clearTimers();
        held=true;
        editor.setEditClient(client);
        if (result.note) editor.load(result.note);
        display(result.state);
        heartbeat=setTimeout(renew,Math.min(40_000,Math.max(500,(deadline-Date.now())/2)));
        expiry=setTimeout(()=>stop('lost'),deadline-Date.now());
      } catch { if (active && id===sequence) stop('unavailable'); }
      finally { if (id===sequence) working=false; }
    }
    function renew() {
      if (held) void check(current==='offline' ? 'start':'renew');
    }
    async function finish() {
      if (closing) return;
      closing=true;
      sequence++;
      working=false;
      clearTimers();
      display('finishing');
      try {
        const status=editor.getSnapshot().status;
        if (status==='editing' || status==='saving' || status==='failed') await editor.save();
        const result=await request('finish');
        if (active) stop(result.state);
      } catch {
        await request('finish').catch(()=>{});
        if (active) stop('pending');
      } finally { closing=false; }
    }
    function wake() {
      if (!held || closing) return;
      if (Date.now()>=deadline) stop('lost');
      else if (current==='offline') renew();
    }
    function scopeChanged() {
      if (!working && current!=='finishing') void check('status');
    }
    function refreshConflict() {
      if (!held && (current==='conflict' || current==='ready' || current==='busy' || current==='pending')) void check('status');
    }
    action.current=()=>{ if (held) void finish(); else void check('start'); };
    void check('status');
    window.addEventListener('online',wake);
    window.addEventListener('focus',wake);
    window.addEventListener('pellucid-note-scope',scopeChanged);
    window.addEventListener('pellucid-note-conflicts',refreshConflict);
    return ()=>{
      active=false;
      action.current=()=>{};
      window.removeEventListener('online',wake);
      window.removeEventListener('focus',wake);
      window.removeEventListener('pellucid-note-scope',scopeChanged);
      window.removeEventListener('pellucid-note-conflicts',refreshConflict);
      clearTimers();
      if (held && current!=='finishing') void finish();
      editor.setEditClient();
    };
  },[editor,path,token,visible,api]);

  const label=(zh:string,english:string)=>en?english:zh;
  const messages:Partial<Record<State,string>>={
    busy:label('另一端正在编辑，点击「只读」重试','Editing elsewhere. Click Read only to retry.'),
    lost:label('编辑已结束，点击重新编辑','Editing expired. Click to resume.'),
    conflict:onReview ? label('本机和云端都有修改','Both versions have changes') :
      label('请在桌面端「存储与同步」中核对两个版本','Review both versions in Storage & sync on desktop.'),
    pending:label('更改保留在本机，等待同步','Changes kept on this device, pending sync.'),
    offline:label('离线编辑，联网后同步','Editing offline. Will sync when connected.'),
    limit:label('请先结束其他笔记的编辑','Finish editing another note first.'),
    unavailable:label('无法确认编辑权限，请重试','Could not confirm edit access. Retry.'),
  };
  const message=messages[state];
  const editing=writing(state);
  const waiting=state==='checking'||state==='starting'||state==='finishing';
  const review=state==='conflict' && onReview;
  const Icon=review ? Columns2 : waiting ? RefreshCw : state==='offline' ? CloudOff : editing ? Check : message ? LockKeyhole : Pencil;
  const text=review ? label('核对版本','Review versions') : state==='finishing' ? label('正在保存','Saving') :
    state==='starting' ? label('正在连接','Connecting') : editing ? label('完成','Done') :
    state==='busy' ? label('只读','Read only') : message ? label('重试','Retry') : label('编辑','Edit');
  const run=()=>action.current();
  const control=state!=='local' && state!=='checking' && visible && <button type="button" className="tool-btn note-access"
    aria-pressed={editing} aria-busy={waiting} disabled={waiting} title={message ?? text} aria-label={message ? text+' · '+message : text}
    onClick={review || run}><Icon className={waiting?'spin':undefined} size={14} aria-hidden="true"/>{text}</button>;
  return {control,message:visible?message:undefined,readOnly:visible && state!=='local' && !editing,
    begin:visible && state==='ready' ? run : undefined, starting:visible && state==='starting'};
}
