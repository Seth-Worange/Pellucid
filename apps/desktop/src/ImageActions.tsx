import { useEffect, useRef, useState } from 'react';
import { Copy, Expand, MessageSquare, X } from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import { desktopBridge } from './desktop-bridge.ts';

async function copyBitmap(image: HTMLImageElement) {
  const canvas=document.createElement('canvas');
  const {naturalWidth:w,naturalHeight:h}=image;
  if (!w || !h || w*h>32_000_000) throw Error('Cannot copy image');
  canvas.width=w;
  canvas.height=h;
  canvas.getContext('2d')!.drawImage(image,0,0);
  const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject()));
  try { await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]); }
  catch { if (!await desktopBridge?.copyImage?.(canvas.toDataURL())) throw Error('Clipboard unavailable'); }
}

// Widgets have independent React roots. One delegated menu avoids a listener and
// a full-size duplicate per image, and only copies already rendered pixels.
export function ImageActions({locale}:{locale:Locale}) {
  const menu=useRef<HTMLDivElement>(null);
  const modal=useRef<HTMLDialogElement>(null);
  const target=useRef<HTMLImageElement | null>(null);
  const [canAsk,setCanAsk]=useState(false);
  const [preview,setPreview]=useState<{src:string;alt:string}>();
  const [status,setStatus]=useState('');
  const l=(zh:string,en:string)=>L(locale,zh,en);
  function copy(img:HTMLImageElement) {
    void copyBitmap(img).then(()=>setStatus(l('图片已复制','Image copied')),()=>setStatus(l('图片复制失败','Could not copy image')));
  }
  function show(img:HTMLImageElement) {
    if (!img.currentSrc) return;
    setPreview({src:img.currentSrc,alt:img.alt});
    modal.current?.showModal();
  }
  useEffect(()=>{
    if (!status) return;
    const timer=setTimeout(()=>setStatus(''),1600);
    return ()=>clearTimeout(timer);
  },[status]);
  useEffect(()=>{
    const controller=new AbortController();
    const options={capture:true,signal:controller.signal};
    const popup=menu.current!;
    function imageOf(target:EventTarget|null) {
      if (!(target instanceof Element)) return null;
      if (target.closest('.image-grip, .image-sizes, .md-img-ask-btn')) return null;
      return target.closest<HTMLImageElement>('img.asset-thumb,.prose img,.markdown img,.image-viewer img') ??
        target.closest('.note-image')?.querySelector('img') ?? null;
    }
    document.addEventListener('click',e=>{
      const img=imageOf(e.target);
      if (!img || img.closest('a,button,.note-image,.image-viewer')) return;
      img.tabIndex=0;
      img.focus({preventScroll:true});
    },options);
    document.addEventListener('dblclick',e=>{
      const img=imageOf(e.target);
      if (!img || modal.current?.open) return;
      e.preventDefault();e.stopPropagation();show(img);
    },options);
    document.addEventListener('contextmenu',e=>{
      const img=imageOf(e.target);
      if (!img) return;
      e.preventDefault();e.stopPropagation();
      target.current=img;
      setCanAsk(!!img.closest('.md-img-wrap')?.querySelector('.md-img-ask-btn'));
      popup.style.left=Math.max(8,Math.min(e.clientX,innerWidth-184))+'px';
      popup.style.top=Math.max(8,Math.min(e.clientY,innerHeight-140))+'px';
      if (!popup.matches(':popover-open')) popup.showPopover();
      popup.querySelector('button')?.focus({preventScroll:true});
    },options);
    document.addEventListener('keydown',e=>{
      if (e.isComposing || e.altKey || e.shiftKey) return;
      const img=modal.current?.open ? modal.current.querySelector('img') : imageOf(e.target);
      if (!img) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='c') {
        e.preventDefault(); e.stopPropagation(); copy(img);
      } else if (e.key==='Enter' && !modal.current?.open && !img.closest('a,button')) {
        e.preventDefault(); show(img);
      }
    },options);
    return ()=>controller.abort();
  },[locale]);
  return <>
    <div popover="auto" className="image-menu" data-liquid-glass="popover" ref={menu}
      onToggle={e=>{if(e.newState==='closed')target.current=null;}}
      onClick={()=>{ if (menu.current?.matches(':popover-open')) menu.current.hidePopover(); }}>
      <button type="button" onClick={()=>target.current && copy(target.current)}><Copy size={15}/>{l('复制图片','Copy image')}</button>
      <button type="button" onClick={()=>target.current && show(target.current)}><Expand size={15}/>{l('放大查看','Preview')}</button>
      {canAsk && <button type="button" onClick={()=>target.current?.closest('.md-img-wrap')?.querySelector<HTMLButtonElement>('.md-img-ask-btn')?.click()}><MessageSquare size={15}/>{l('问 AI','Ask AI')}</button>}
    </div>
    <dialog className="image-viewer" ref={modal} aria-label={l('图片预览','Image preview')} onClose={()=>setPreview(undefined)}
      onClick={e=>{if(e.target===e.currentTarget) modal.current?.close();}} onKeyDown={e=>e.stopPropagation()}>
      {preview && <img src={preview.src} alt={preview.alt}/>}
      <div data-liquid-glass="popover">
        <button type="button" className="icon-btn" aria-label={l('复制图片','Copy image')} onClick={()=>copy(modal.current!.querySelector('img')!)}><Copy size={16}/></button>
        <button type="button" className="icon-btn" aria-label={l('关闭','Close')} onClick={()=>modal.current?.close()}><X size={18}/></button>
      </div>
      {status && <output>{status}</output>}
    </dialog>
    {status && !preview && <output className="image-copied">{status}</output>}
  </>;
}
