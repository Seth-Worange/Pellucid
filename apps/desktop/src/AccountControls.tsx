import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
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
