import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CircleHelp, X } from 'lucide-react';
import './account-auth.css';
import { L, type Locale } from './i18n.ts';

export function AccountDialog({title,description,icon,action,cancel,locale,danger,disabled,alternative,children,pending}:{
  title:string; description:string; icon:ReactNode; locale:Locale; danger?:boolean; disabled?:boolean;
  children?:ReactNode; pending?:boolean;
  action:{label:string;run:()=>void}; cancel:()=>void; alternative?:{label:string;run:()=>void};
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const id=useId();
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  const dismiss=L(locale,'取消','Cancel');
  return <dialog ref={ref} className="account-dialog" data-danger={!!danger}
    role={danger?'alertdialog':'dialog'} aria-labelledby={id} aria-describedby={id+'-detail'}
    onKeyDown={e=>e.stopPropagation()} onCancel={e=>{e.preventDefault();if(!pending)cancel();}}>
    <div className="account-dialog-body">
      <div className="account-dialog-icon">{icon}</div>
      {alternative && <button type="button" className="icon-btn sm" aria-label={dismiss} onClick={cancel}><X size={16}/></button>}
      <h3 id={id}>{title}</h3>
      <p id={id+'-detail'}>{description}</p>
      {children}
      <div className="actions">
        <button type="button" disabled={pending || (!!alternative && disabled)} onClick={alternative?.run ?? cancel}>{alternative?.label ?? dismiss}</button>
        <button type="button" disabled={pending || disabled} className="primary" onClick={action.run}>{action.label}</button>
      </div>
    </div>
  </dialog>;
}

export function AccountInfo({label,text}:{label:string;text:string}) {
  const id=useId();
  const [open,setOpen]=useState(false);
  const ref=useRef<HTMLSpanElement>(null);
  useLayoutEffect(()=>{
    const tip=ref.current;
    if (!open || !tip) return;
    const reposition=()=>{
      const pos=tip.previousElementSibling!.getBoundingClientRect();
      const x=Math.min(window.innerWidth-tip.offsetWidth-12,Math.max(12,pos.left-16));
      const y=pos.bottom+tip.offsetHeight+12<window.innerHeight ? pos.bottom+6 : pos.top-tip.offsetHeight-6;
      tip.style.left=x+'px';
      tip.style.top=Math.max(6,y)+'px';
    };
    tip.showPopover();
    reposition();
    window.addEventListener('resize',reposition);
    window.addEventListener('scroll',reposition,true);
    return ()=>{
      tip.hidePopover();
      window.removeEventListener('resize',reposition);
      window.removeEventListener('scroll',reposition,true);
    };
  },[open]);
  return <span className="account-info" onMouseEnter={()=>setOpen(true)} onMouseLeave={()=>setOpen(false)}>
    <button type="button" className="icon-btn sm" aria-label={label} aria-describedby={id} onClick={()=>setOpen(true)}
      onFocus={()=>setOpen(true)} onBlur={()=>setOpen(false)}
      onKeyDown={e=>{if(open && e.key==='Escape'){e.stopPropagation();setOpen(false);}}}><CircleHelp size={15}/></button>
    <span ref={ref} role="tooltip" id={id} popover="manual">{text}</span>
  </span>;
}
