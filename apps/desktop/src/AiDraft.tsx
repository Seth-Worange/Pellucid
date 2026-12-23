import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { WandSparkles, LoaderCircle, RotateCcw, Sparkles, X } from 'lucide-react';
import type { ReasoningEffort, SynthesizeEvent } from '../../../shared/protocol.ts';
import { api, consumeSSE, hubRequest } from './hub-client.ts';
import { AssetImage } from './AssetImage.tsx';
import { L, type Locale } from './i18n.ts';
import { useUpdateGuard } from './Updates.tsx';
import './ai-draft.css';

export type DraftOptions={path:string;token:string;locale:Locale;model?:string;reasoningEffort?:ReasoningEffort};
type Props=DraftOptions & {
  image:boolean; text:string; onClose:()=>void;
  accept:(result:string)=>void; attach?:boolean;
};
export function AiDraft({path,token,model,reasoningEffort,locale,image,text,onClose,accept,attach}:Props) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [prompt,setPrompt]=useState(image?text:'');
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState('');
  const [error,setError]=useState('');
  const dialog=useRef<HTMLDialogElement>(null);
  const field=useRef<HTMLTextAreaElement>(null);
  const work=useRef<AbortController|null>(null);
  useUpdateGuard(()=>!!work.current || !!result);
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    field.current?.focus();
    return ()=>{work.current?.abort();el.close();};
  },[]);
  async function generate() {
    if (!prompt.trim() || work.current) return;
    const controller=new AbortController();
    const {signal}=controller;
    work.current=controller;
    setBusy(true);setError('');
    try {
      if (image) {
        const response=await api<{asset:string}>(path+'/note/image',token,{model,prompt},'POST',signal);
        if (!signal.aborted) setResult(response.asset);
      } else {
        const res=await hubRequest(path+'/note/rewrite',token,{method:'POST',signal,
          body:JSON.stringify({text,instruction:prompt,model,reasoningEffort})});
        let preview='',last=0,final='';
        await consumeSSE<SynthesizeEvent>(res,event=>{
          if (event.type==='error') throw Error(event.message);
          if (event.type==='done') final=event.note;
          if (event.type==='delta') {
            preview+=event.text;
            if (performance.now()-last>90) {setResult(preview);last=performance.now();}
          }
        });
        signal.throwIfAborted();
        if (!final) throw Error(l('未收到完整结果','Incomplete response'));
        setResult(final);
      }
    } catch(e) {
      if (!image) setResult('');
      if (!signal.aborted) setError(e instanceof Error?e.message:String(e));
    } finally {work.current=null;setBusy(false);}
  }
  const title=image?l('生成图片','Generate image'):l('修改选文','Edit selection');
  const Icon=image?WandSparkles:Sparkles;
  return createPortal(<dialog ref={dialog} data-liquid-glass="popover" className="ai-draft" aria-label={title}
    onCancel={e=>{e.preventDefault();onClose();}}>
    <header><Icon size={17}/><strong>{title}</strong>
      <button className="icon-btn sm" type="button" aria-label={l('关闭','Close')} onClick={onClose}><X size={16}/></button>
    </header>
    {!image && <blockquote>{text}</blockquote>}
    <textarea ref={field} value={prompt} onChange={e=>{setPrompt(e.target.value);setResult('');setError('');}}
      disabled={busy} rows={image?3:2} maxLength={image?4000:1000} aria-label={l('要求','Instructions')}
      placeholder={image?l('描述画面、构图与风格…','Describe the image, composition and style…'):l('希望怎样修改？','How should this change?')}
      onKeyDown={e=>{if (e.key==='Enter' && !e.nativeEvent.isComposing && !e.shiftKey) {e.preventDefault();void generate();}}}/>
    {!image && !result && <div className="ai-presets">{[l('润色','Polish'),l('精简','Shorten'),l('扩写','Expand'),l('翻译成英文','Translate to Chinese')].map(s=>
      <button key={s} className="tool-btn" disabled={busy} onClick={()=>{setPrompt(s);field.current?.focus();}}>{s}</button>)}</div>}
    {result && (image?<AssetImage asset={result} token={token} locale={locale} alt={title}/>:
      <textarea className="ai-result" aria-label={l('修改预览','Proposed text')} readOnly={busy} value={result} onChange={e=>setResult(e.target.value)}/>)}
    {error && <div role="alert" className="error">{error}</div>}
    <footer>
      {busy?<><span role="status"><LoaderCircle className="spin" size={15}/>{l('生成中…','Generating…')}</span>
        <button className="tool-btn" onClick={()=>work.current?.abort()}>{l('停止','Stop')}</button></>:
        <>{image && !result && <small>Codex · {l('使用模型额度','Uses model quota')}</small>}
        <button type="button" disabled={!prompt.trim()} className={result?'tool-btn':'primary'} onClick={()=>void generate()}>
          {result?<><RotateCcw size={14}/>{l('重新生成','Regenerate')}</>:l('生成','Generate')}</button>
        {result && <button className="primary" type="button" disabled={!result.trim() || !image && result===text}
          onClick={()=>{try {accept(result);onClose();} catch(e){setError(e instanceof Error?e.message:String(e));}}}>
          {attach?l('附到提问','Attach to question'):image?l('插入笔记','Insert in note'):l('替换选文','Replace selection')}</button>}</>}
    </footer>
  </dialog>,document.body);
}
