import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Camera, Minus, Plus, RotateCcw } from 'lucide-react';
import { avatarSize, type Plan } from '../../../shared/account.ts';
import { L, type Locale } from './i18n.ts';

import { Portrait } from './TitleAccount.tsx';
import { portraitImage } from './account-profile.ts';
const names = {free:'Free',plus:'Plus',pro:'Pro'};

export function AccountAvatar({pixels,name,plan,changeImage,disabled,pick}:{
  pixels?:string|null; name:string; plan:Plan; changeImage:string; disabled:boolean; pick:()=>void;
}) {
  const label=disabled ? names[plan] : names[plan]+' · '+changeImage;
  return <button type="button" className="account-avatar" data-plan={plan} disabled={disabled}
    aria-label={label} title={label} onClick={pick}>
    <span className="account-portrait portrait-ring" aria-hidden="true">
      <Portrait name={name} pixels={pixels}/>
      <span className="account-camera"><Camera size={18}/></span>
    </span>
    {plan!=='free' && <span className="account-plan" aria-hidden="true">{names[plan]}</span>}
  </button>;
}

// Decode one still frame locally. Keep only a bounded working copy while framing.
export async function readPhoto(file:File) {
  if (!file.size || file.size > 5*1024*1024) throw Error();
  const header=new Uint8Array(await file.slice(0,12).arrayBuffer());
  const matches=(...bytes:number[])=>bytes.every((b,i)=>header[i]===b);
  const mime=matches(137,80,78,71,13,10,26,10) ? 'image/png' : matches(255,216,255) ? 'image/jpeg' :
    matches(82,73,70,70) && String.fromCharCode(...header.slice(8))==='WEBP' ? 'image/webp' : null;
  if (!mime || file.type!==mime) throw Error();
  const url=URL.createObjectURL(file);
  try {
    const image=new Image();
    await new Promise<void>((resolve,reject)=>{
      image.onload=()=>resolve();
      image.onerror=reject;
      image.src=url;
    });
    const {naturalWidth:w,naturalHeight:h}=image;
    if (!w || !h || w*h>25_000_000 || Math.max(w,h)>10000) throw Error();
    const scale=Math.min(1,1536/Math.max(w,h));
    const frame=document.createElement('canvas');
    frame.width=Math.max(1,Math.round(w*scale));
    frame.height=Math.max(1,Math.round(h*scale));
    const bitmap=await createImageBitmap(file,{
      resizeWidth:frame.width,resizeHeight:frame.height,resizeQuality:'high',
    });
    try { frame.getContext('2d')!.drawImage(bitmap,0,0); }
    finally { bitmap.close(); }
    return frame;
  } finally { URL.revokeObjectURL(url); }
}

export function savedPhoto(pixels:string) {
  const frame=document.createElement('canvas');
  frame.width=frame.height=avatarSize;
  frame.getContext('2d')!.putImageData(portraitImage(pixels),0,0);
  return frame;
}

export function avatarPixels(preview:HTMLCanvasElement) {
  const target=document.createElement('canvas');
  target.width=target.height=avatarSize;
  const ctx=target.getContext('2d')!;
  ctx.drawImage(preview,0,0,avatarSize,avatarSize);
  return btoa(String.fromCharCode(...ctx.getImageData(0,0,avatarSize,avatarSize).data));
}

// x and y are source-pixel offsets from the image centre. Zoom keeps the
// chosen focal point unless it would expose an empty edge.
const centre={x:0,y:0,zoom:1};
export function AvatarCrop({photo,preview,locale,disabled,pick}:{
  photo:HTMLCanvasElement; preview:RefObject<HTMLCanvasElement|null>; locale:Locale; disabled:boolean; pick:()=>void;
}) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [view,setView]=useState(centre);
  const drag=useRef<{id:number;x:number;y:number;scale:number}|null>(null);
  const pending=useRef<{frame:number;x:number;y:number}|undefined>(undefined);
  function cancelFrame() {
    if (pending.current) cancelAnimationFrame(pending.current.frame);
    pending.current=undefined;
  }
  useLayoutEffect(()=>cancelFrame,[]);
  const size=Math.min(photo.width,photo.height);
  const side=size/view.zoom;
  const reset=l('重置裁剪','Reset crop');
  const shrink=l('缩小','Zoom out');
  const enlarge=l('放大','Zoom in');
  const maxZoom=4;
  const move=l('拖动或用方向键移动图片','Drag or use arrow keys to move the picture');
  function adjust(x:number,y:number,zoom=view.zoom,redraw=false) {
    zoom=Math.min(maxZoom,Math.max(1,Math.round(zoom*100)/100));
    const clamp=(n:number,length:number)=>Math.sign(n)*Math.min(Math.abs(n),(length-size/zoom)/2);
    const nextX=clamp(x,photo.width),nextY=clamp(y,photo.height);
    setView(v=>!redraw && v.x===nextX && v.y===nextY && v.zoom===zoom ? v : {x:nextX,y:nextY,zoom});
  }
  useLayoutEffect(()=>{
    const canvas=preview.current!;
    const wheel=(event:WheelEvent)=>{
      if (disabled || event.ctrlKey || drag.current) return;
      event.preventDefault();
      const rect=canvas.getBoundingClientRect();
      if (!event.deltaY) return;
      const zoom=Math.max(1,Math.min(maxZoom,view.zoom+(event.deltaY < 0 ? .1 : -.1)));
      const shift=side-size/zoom;
      adjust(view.x+shift*((event.clientX-rect.left)/rect.width-.5),
        view.y+shift*((event.clientY-rect.top)/rect.height-.5),zoom);
    };
    canvas.addEventListener('wheel',wheel,{passive:false});
    return ()=>canvas.removeEventListener('wheel',wheel);
  },[preview,view,disabled,photo]);
  useLayoutEffect(()=>{
    const canvas=preview.current!;
    const ctx=canvas.getContext('2d')!;
    ctx.imageSmoothingQuality=drag.current ? 'low' : 'high';
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(photo,(photo.width-side)/2+view.x,(photo.height-side)/2+view.y,side,side,0,0,canvas.width,canvas.height);
  },[photo,preview,side,view]);
  return <div className="account-crop">
    <canvas ref={preview} width={avatarSize*4} height={avatarSize*4} tabIndex={disabled?-1:0}
      role="img" aria-label={move} title={move}
      onPointerDown={e=>{
        if (disabled || e.button!==0 || !e.isPrimary) return;
        const scale=side/e.currentTarget.getBoundingClientRect().width;
        drag.current={id:e.pointerId,x:view.x+e.clientX*scale,y:view.y+e.clientY*scale,scale};
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerUp={e=>{
        const d=drag.current;
        if (!d || d.id!==e.pointerId) return;
        cancelFrame();
        drag.current=null;
        if (!disabled) adjust(d.x-e.clientX*d.scale,d.y-e.clientY*d.scale,view.zoom,true);
      }}
      onLostPointerCapture={()=>{cancelFrame();drag.current=null;}}
      onPointerMove={e=>{
        const d=drag.current;
        if (!d || disabled || d.id!==e.pointerId) return;
        const x=d.x-e.clientX*d.scale,y=d.y-e.clientY*d.scale;
        if (pending.current) {
          pending.current.x=x;
          pending.current.y=y;
        } else {
          const frame=requestAnimationFrame(()=>{
            const point=pending.current;
            pending.current=undefined;
            if (point) adjust(point.x,point.y);
          });
          pending.current={frame,x,y};
        }
      }}
      onKeyDown={e=>{
        if (disabled || !['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        const step=side/(e.shiftKey?10:64);
        adjust(view.x+(e.key==='ArrowLeft'?step:e.key==='ArrowRight'?-step:0),
          view.y+(e.key==='ArrowUp'?step:e.key==='ArrowDown'?-step:0));
      }}/>
    <div className="settings-stack">
      <div className="section-head">
        <button type="button" className="tool-btn" onClick={pick} disabled={disabled}><Camera size={15}/>{l('重新选择','Choose another')}</button>
        <button type="button" className="icon-btn sm" aria-label={reset} title={reset} disabled={disabled}
          onClick={()=>setView(centre)}><RotateCcw size={15}/></button>
      </div>
      <div className="account-zoom">
        <button type="button" className="icon-btn sm" title={shrink} aria-label={shrink} disabled={disabled || view.zoom<=1}
          onClick={()=>adjust(view.x,view.y,view.zoom-.25)}><Minus size={15}/></button>
        <input type="range" aria-label={l('缩放头像','Zoom photo')} min="1" max={maxZoom} step=".01"
          value={view.zoom} aria-valuetext={Math.round(view.zoom*100)+'%'} disabled={disabled}
          onChange={e=>adjust(view.x,view.y,e.target.valueAsNumber)}/>
        <button type="button" className="icon-btn sm" title={enlarge} aria-label={enlarge} disabled={disabled || view.zoom>=maxZoom}
          onClick={()=>adjust(view.x,view.y,view.zoom+.25)}><Plus size={15}/></button>
        <output>{Math.round(view.zoom*100)}%</output>
      </div>
    </div>
  </div>;
}
