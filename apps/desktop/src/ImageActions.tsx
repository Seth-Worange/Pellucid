import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Expand, MessageSquare, Minus, Plus, X } from 'lucide-react';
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

type Picture = {src:string;alt:string;width:number;height:number};

function Preview({picture,locale,copy,close}:{
  picture:Picture; locale:Locale; copy:(img:HTMLImageElement)=>void; close:()=>void;
}) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const stage=useRef<HTMLDivElement>(null);
  const image=useRef<HTMLImageElement>(null);
  const [zoom,setZoom]=useState(100);
  const [size,setSize]=useState({w:0,h:0});
  const [pan,setPan]=useState({x:0,y:0});
  const start=useRef<{x:number;y:number} | null>(null);
  const scale=Math.min(1,960/picture.width,size.w*.72/picture.width,size.h*.78/picture.height)*zoom/100;
  const bound=(v:number,limit:number)=>Math.sign(v)*Math.min(Math.abs(v),Math.max(0,limit));
  const x=bound(pan.x,(picture.width*scale-size.w)/2);
  const y=bound(pan.y,(picture.height*scale-size.h)/2);
  const movable=picture.width*scale>size.w || picture.height*scale>size.h;
  function adjust(delta:number) {
    setZoom(value=>delta ? Math.min(500,Math.max(25,value+delta)) : 100);
    setPan({x:0,y:0});
  }
  useEffect(()=>{
    const box=stage.current!;
    const observer=new ResizeObserver(([{contentRect:r}])=>setSize({w:r.width,h:r.height}));
    observer.observe(box);
    const wheel=(e:WheelEvent)=>{e.preventDefault();if(e.deltaY) adjust(e.deltaY>0?-25:25);};
    box.addEventListener('wheel',wheel,{passive:false});
    function key(e:KeyboardEvent) {
      if (e.isComposing || e.altKey) return;
      if (e.key==='Escape') close();
      else if (['+','=','-','0'].includes(e.key)) adjust(e.key==='0'?0:e.key==='-'?-25:25);
      else return;
      e.preventDefault(); e.stopPropagation();
    }
    window.addEventListener('keydown',key,true);
    return ()=>{observer.disconnect();box.removeEventListener('wheel',wheel);window.removeEventListener('keydown',key,true);};
  },[close]);
  return <>
    <div ref={stage} className="picture-stage" onClick={e=>{if(e.target===e.currentTarget)close();}}>
      <img ref={image} src={picture.src} alt={picture.alt} draggable={false}
        style={{width:picture.width*scale,height:picture.height*scale,transform:`translate(${x}px,${y}px)`,cursor:movable?'grab':'default'}}
        onPointerDown={e=>{
          if (!movable || e.button!==0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current={x:e.clientX-x,y:e.clientY-y};
        }}
        onPointerMove={e=>{
          if (start.current && e.currentTarget.hasPointerCapture(e.pointerId))
            setPan({x:e.clientX-start.current.x,y:e.clientY-start.current.y});
        }}
        onLostPointerCapture={()=>{start.current=null;}}/>
    </div>
    <div className="picture-tools" data-liquid-glass="popover">
      <button type="button" className="icon-btn" disabled={zoom<=25} aria-label={l('缩小','Zoom out')} onClick={()=>adjust(-25)}><Minus size={16}/></button>
      <button type="button" className="picture-reset" title={l('重置缩放','Reset zoom')} onClick={()=>adjust(0)}>{zoom}%</button>
      <button type="button" className="icon-btn" disabled={zoom>=500} aria-label={l('放大','Zoom in')} onClick={()=>adjust(25)}><Plus size={16}/></button>
      <button type="button" className="icon-btn" aria-label={l('复制图片','Copy image')} onClick={()=>copy(image.current!)}><Copy size={16}/></button>
      <button type="button" className="icon-btn" aria-label={l('关闭','Close')} onClick={close}><X size={18}/></button>
    </div>
  </>;
}

// Widgets have independent React roots. One delegated menu avoids a listener and
// a full-size duplicate per image, and only copies already rendered pixels.
export function ImageActions({locale}:{locale:Locale}) {
  const menu=useRef<HTMLDivElement>(null);
  const modal=useRef<HTMLDialogElement>(null);
  const close=useCallback(()=>modal.current?.close(),[]);
  const target=useRef<HTMLImageElement | null>(null);
  const [canAsk,setCanAsk]=useState(false);
  const [preview,setPreview]=useState<Picture>();
  const [status,setStatus]=useState('');
  const l=(zh:string,en:string)=>L(locale,zh,en);
  function copy(img:HTMLImageElement) {
    void copyBitmap(img).then(()=>setStatus(l('图片已复制','Image copied')),()=>setStatus(l('图片复制失败','Could not copy image')));
  }
  function show(img:HTMLImageElement) {
    if (!img.currentSrc || !img.naturalWidth || !img.naturalHeight || modal.current?.open) return;
    setPreview({src:img.currentSrc,alt:img.alt,width:img.naturalWidth,height:img.naturalHeight});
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
      return target.closest<HTMLImageElement>('img.asset-thumb,.note-diagram > img,.prose img,.markdown img,.image-viewer img') ??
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
      if (modal.current?.open) return;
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
      {preview && <Preview picture={preview} locale={locale} copy={copy} close={close}/>}
      {status && <output>{status}</output>}
    </dialog>
    {status && !preview && <output className="image-copied">{status}</output>}
  </>;
}
