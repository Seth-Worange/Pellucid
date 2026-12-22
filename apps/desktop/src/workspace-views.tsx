import { useLayoutEffect, useState, type ComponentType } from 'react';
import { L, type Locale } from './i18n.ts';

// These nested views are on the path from New note to the first keystroke.
// Reuse an idle preload synchronously, without two successive fallback renders.
function deferredView<P extends {locale:Locale}>(load:()=>Promise<{default:ComponentType<P>}>) {
  let ready:{default:ComponentType<P>}|undefined;
  let pending:Promise<void>|undefined;
  function warm() {
    return pending ??= load().then(module=>{ ready=module; }).catch(error=>{
      pending=undefined;
      throw error;
    });
  }
  function View(props:P) {
    const [module,setModule]=useState<typeof ready|null>(ready);
    useLayoutEffect(()=>{
      if (module!==undefined) return;
      let active=true;
      void warm().then(()=>{ if (active) setModule(ready); },()=>{ if (active) setModule(null); });
      return ()=>{active=false;};
    },[module]);
    if (module===null) return <button type="button" className="tool-btn" onClick={()=>setModule(undefined)}>
      {L(props.locale,'重新加载','Retry loading')}
    </button>;
    if (!module) return <div aria-busy="true"/>;
    return <module.default {...props}/>;
  }
  return Object.assign(View,{warm});
}

export const DocumentWorkspace=deferredView(async()=>({default:(await import('./DocumentWorkspace.tsx')).DocumentWorkspace}));
export const LiveNoteEditor=deferredView(()=>import('./LiveNoteEditor.tsx'));
export function warmNote() {
  void Promise.all([DocumentWorkspace.warm(),LiveNoteEditor.warm()]).catch(()=>{});
}
