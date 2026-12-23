// Native JS prompts can be suppressed in a cross-origin extension iframe.
export function confirmPanel(message:string, action:string, destructive=false, en=false): Promise<boolean> {
  if (document.querySelector('dialog.panel-confirm[open]')) return Promise.resolve(false);
  const dialog=document.createElement('dialog');
  dialog.className='panel-confirm';
  dialog.setAttribute('aria-label',message);
  const text=document.createElement('p');
  text.textContent=message;
  const buttons=document.createElement('div');
  buttons.className='actions';
  const cancel=document.createElement('button');
  cancel.textContent=en ? 'Cancel' : '取消';
  cancel.autofocus=true;
  const accept=document.createElement('button');
  accept.textContent=action;
  accept.className=destructive ? 'danger' : 'primary';
  buttons.append(cancel,accept);
  dialog.append(text,buttons);
  document.body.append(dialog);
  return new Promise(resolve=>{
    cancel.onclick=()=>dialog.close();
    accept.onclick=()=>dialog.close('accept');
    const dismiss=()=>dialog.close();
    window.addEventListener('pagehide',dismiss);
    dialog.onclose=()=>{
      window.removeEventListener('pagehide',dismiss);
      dialog.remove();
      resolve(dialog.returnValue==='accept');
    };
    dialog.showModal();
  });
}
