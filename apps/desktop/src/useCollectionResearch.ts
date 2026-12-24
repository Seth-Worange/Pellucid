import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ResearchEvidence, type ResearchMode, researchMarkdown } from '../../../shared/collection-research.ts';
import { type Reading, type SynthesizeEvent } from '../../../shared/protocol.ts';
import { api, consumeSSE, hubRequest } from './hub-client.ts';
import { L, type Locale } from './i18n.ts';

export type ResearchResult = ResearchEvidence & {question:string; answer:string; scope:string};
type Tab = {draft?:string; result?:ResearchResult};
type Options = {token:string; collectionId:string; path:string; locale:Locale};

export function useCollectionResearch({token,collectionId,path,locale}:Options, ids:string[]) {
  const [mode,select]=useState<ResearchMode>('ask');
  const [tabs,setTabs]=useState<Partial<Record<ResearchMode,Tab>>>({});
  const [preview,setPreview]=useState('');
  const [error,setError]=useState('');
  const [running,setRunning]=useState(false);
  const [saving,setSaving]=useState(false);
  const active=useRef<AbortController>(undefined);
  useEffect(()=>()=>active.current?.abort(),[]);
  const {draft:question='',result:previous}=tabs[mode] ?? {};
  const scope=useMemo(()=>ids.slice().sort().join(','),[ids]);
  const result=previous?.scope===scope ? previous : undefined;
  const canFollow=!!result && mode==='ask';
  const clearError=useCallback(()=>setError(''),[]);
  const busy=running || saving;
  const enough=ids.length>=(mode==='compare'?2:1);
  const ready=!busy && enough && (mode!=='ask' || !!question.trim());

  const setQuestion=(draft:string)=>setTabs(prev=>({...prev,[mode]:{...prev[mode],draft}}));
  const setMode=(next:ResearchMode)=>{select(next);setError('');};
  async function submit() {
    if (!ready || active.current) return;
    const controller=new AbortController();
    active.current=controller;
    setRunning(true);setError('');setPreview('');
    const prompt=question.trim();
    // Never send a previous answer after deselecting any of its sources.
    const history=canFollow ? [{question:result.question,answer:result.answer.slice(0,2400)}] : [];
    let answer='', done=false, frame=0;
    try {
      const response=await hubRequest('/v1/collections/research',token,{
        method:'POST',signal:controller.signal,body:JSON.stringify({collectionId,ids,mode,question:prompt,history,english:locale==='en'}),
      });
      await consumeSSE<SynthesizeEvent>(response,event=>{
        if (controller.signal.aborted) return false;
        if (event.type==='error') throw Error(event.message);
        if (event.type==='delta') {
          answer+=event.text;
          if (!frame) frame=requestAnimationFrame(()=>{frame=0;setPreview(answer);});
        }
        if (event.type==='done' && event.evidence) {
          const value:ResearchResult={...event.evidence,answer:event.note,question:prompt,scope};
          setTabs(prev=>({...prev,[mode]:{result:value}}));
          done=true;
          return false;
        }
      });
      if (!done) throw Error(L(locale,'响应已中断，请重试','Interrupted. Try again.'));
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message);
    } finally {
      cancelAnimationFrame(frame);
      active.current=undefined;
      setRunning(false);
    }
  }

  async function save(label:string) {
    if (busy || !result) return;
    setSaving(true);setError('');
    try {
      const body=researchMarkdown(result.answer,result.citations,locale==='en');
      const {reading}=await api<{reading:Reading}>('/v1/notes',token,{
        title:(result.question || label+' · '+path).slice(0,120),collection:path,initial:{body,collectionId},
      });
      return reading;
    } catch (err) { setError((err as Error).message); }
    finally { setSaving(false); }
  }
  return {mode,setMode,question,setQuestion,result,canFollow,error,preview,running,saving,busy,enough,ready,
    submit,save,stop:()=>active.current?.abort(),clearError};
}
