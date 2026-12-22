import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { CatalogResult, SearchHit } from '../../../shared/protocol.ts';

type Snapshot = NonNullable<CatalogResult['snapshot']>;
type Read = (path:string,token:string,signal:AbortSignal)=>Promise<CatalogResult>;
const empty:Snapshot = {sources:[],collections:[],trash:[],trashSummary:{count:0,stamp:''}};
const noHits:SearchHit[] = [];

// Keep refresh callbacks stable while typing. A mutation during the debounce
// window must fetch the newest query, even if it started several renders ago.
export function useCatalog(read:Read, token:string, query:string, onError:(error:string)=>void) {
  const [data,setData] = useState<{token:string; snapshot:Snapshot; term:string; hits:SearchHit[]}>();
  const cached = useRef<{token:string; revision:string; snapshot:Snapshot}>(undefined);
  const request = useRef<AbortController>(undefined);
  const timer = useRef<number>(undefined);
  const term = query.trim();
  const current = useRef({term,token});
  const refresh = useCallback(async () => {
    if (!token || current.current.token!==token) return;
    window.clearTimeout(timer.current);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const known = cached.current?.token===token ? cached.current : undefined;
    const q = current.current.term;
    const params = new URLSearchParams();
    if (q) params.set('q',q);
    if (known) params.set('revision',known.revision);
    try {
      const result = await read('/v1/catalog?'+params,token,controller.signal);
      if (controller.signal.aborted) return;
      const snapshot = result.snapshot ?? (known?.revision===result.revision ? known.snapshot : undefined);
      if (!snapshot) throw Error('Missing library snapshot');
      cached.current = {token,revision:result.revision,snapshot};
      setData({token,snapshot,term:q,hits:result.hits});
    } catch (error) {
      if (!controller.signal.aborted) onError(error instanceof Error ? error.message : String(error));
    }
  }, [read,token,onError]);

  useLayoutEffect(()=>{
    current.current={term,token};
    if (!token) {
      cached.current=undefined;
      setData(undefined);
    } else if (term && cached.current?.token===token) {
      timer.current=window.setTimeout(()=>void refresh(),100);
    } else void refresh();
    return ()=>{
      current.current={term:'',token:''};
      window.clearTimeout(timer.current);
      request.current?.abort();
    };
  }, [term,token,refresh]);

  const ready = !!data && data.token===token;
  return {refresh, ready, snapshot:ready ? data.snapshot : empty, hits:ready && data.term===term ? data.hits : noHits};
}
