import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUpdateGuard } from './Updates.tsx';
import type { Annotation, PageDrawing, PdfDrawingEdit } from '../../../shared/protocol.ts';

function storedList<T extends { id: string }>(key: string): T[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value.filter(item => item && typeof item.id === 'string') : [];
  } catch { return []; }
}

function project(base: PageDrawing[], pending: PdfDrawingEdit[]) {
  const drawings = new Map(base.map(item => [item.id, item]));
  for (const edit of pending) {
    for (const id of edit.remove) drawings.delete(id);
    for (const item of edit.upsert) drawings.set(item.id, item);
  }
  return [...drawings.values()];
}

export function usePdfDrawings(sourceId: string, token: string, onError: (message: string) => void, onSaved: (items: Annotation[]) => void) {
  const session = useMemo(() => {
    const legacyKey = `pellucid-pdf-drawings:${sourceId}`;
    const pendingKey = `${legacyKey}:pending`;
    const legacy = storedList<PageDrawing>(legacyKey);
    return {
      legacyKey, pendingKey, legacy, base: legacy,
      pending: storedList<PdfDrawingEdit>(pendingKey), loaded: false, needsReload:false, saving: false, active: false,
    };
  }, [sourceId, token]);
  const [drawings, setDrawings] = useState(() => project(session.base, session.pending));
  useUpdateGuard(() => session.pending.length > 0);
  const current = useRef(drawings);
  const errorHandler = useRef(onError);
  errorHandler.current = onError;
  const savedHandler = useRef(onSaved);
  savedHandler.current = onSaved;

  const publish = useCallback(() => {
    if (!session.active) return;
    current.current = project(session.base, session.pending);
    setDrawings(current.current);
  }, [session]);

  const persistPending = useCallback((change: { add?: PdfDrawingEdit; acknowledged?: string }) => {
    try {
      const pending = storedList<PdfDrawingEdit>(session.pendingKey).filter(item => item.id !== change.acknowledged);
      if (change.add) pending.push(change.add);
      if (pending.length) localStorage.setItem(session.pendingKey, JSON.stringify(pending));
      else localStorage.removeItem(session.pendingKey);
      if (!session.legacy.length) localStorage.removeItem(session.legacyKey);
    } catch {
      if (session.active) errorHandler.current('无法保存 PDF 绘图的本地恢复副本');
    }
  }, [session]);

  const sync = useCallback(async () => {
    if (session.saving) return;
    session.saving = true;
    const path = `/v1/sources/${sourceId}/pdf-drawings`;
    async function request(edit?: PdfDrawingEdit) {
      const response = await fetch(path, {
        method: edit ? 'PUT' : 'GET',
        headers: { Authorization: `Bearer ${token}`, ...(edit ? { 'Content-Type': 'application/json' } : {}) },
        body: edit ? JSON.stringify(edit) : undefined,
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.message || `HTTP ${response.status}`);
      }
      const data = await response.json() as { drawings: PageDrawing[]; annotations?: Annotation[] };
      if (session.active && data.annotations) savedHandler.current(data.annotations);
      return data.drawings;
    }
    try {
      if (!session.loaded) {
        session.base = await request();
        session.loaded = true;
        if (!session.legacy.length) publish();
      }
      while (session.pending.length || session.legacy.length) {
        const next = session.pending[0];
        const edit = next ?? { id: crypto.randomUUID(), upsert: [], remove: [] };
        session.base = await request({ ...edit, ...(session.legacy.length ? { legacy: session.legacy } : {}) });
        if (next) session.pending.shift();
        session.legacy = [];
        persistPending({ acknowledged: next?.id });
        publish();
      }
    } catch (error) {
      if (session.needsReload) {
        session.needsReload=false;
        session.loaded=false;
      }
      if (session.active) errorHandler.current(`PDF 绘图未同步，重新打开资料或继续编辑时会重试${error instanceof Error ? `（${error.message}）` : ''}`);
    } finally {
      session.saving = false;
      if (session.active && session.needsReload) {
        session.needsReload=false;
        session.loaded=false;
        void sync();
      }
    }
  }, [persistPending, publish, session, sourceId, token]);

  useEffect(() => {
    session.active = true;
    publish();
    void sync();
    const reconnect = () => { void sync(); };
    const reload = () => {
      if (session.saving) { session.needsReload=true; return; }
      session.loaded = false;
      void sync();
    };
    window.addEventListener('online', reconnect);
    window.addEventListener('pellucid-cloud-received', reload);
    return () => {
      session.active = false;
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pellucid-cloud-received', reload);
    };
  }, [publish, session, sync]);

  const replace = useCallback((next: PageDrawing[]) => {
    const previous = new Map(current.current.map(item => [item.id, item]));
    const upsert = next.filter(item => previous.get(item.id) !== item);
    const retained = new Set(next.map(item => item.id));
    const remove = [...previous.keys()].filter(id => !retained.has(id));
    if (!upsert.length && !remove.length) return;
    const edit = { id: crypto.randomUUID(), upsert, remove };
    session.pending.push(edit);
    current.current = next;
    setDrawings(next);
    persistPending({ add: edit });
    void sync();
  }, [persistPending, session, sync]);

  return { drawings, current, replace };
}
