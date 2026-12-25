import { useEffect, useRef } from 'react';
import type { ReadingOrganizer } from './protocol.ts';

export const NOTE_IDLE_MS = 45_000;

export function canPrepare(basis?: ReadingOrganizer): basis is ReadingOrganizer & { basisKey: string; autoAfter: number } {
  return !!(basis?.autoPrepare && basis.materials.length && basis.basisKey && basis.autoAfter !== undefined &&
    basis.basisKey !== basis.preparedKey && !basis.proposal);
}

interface Options {
  sourceId: string;
  enabled: boolean;
  basis?: ReadingOrganizer;
  pageIdle?: () => Promise<boolean>;
  refresh: () => Promise<ReadingOrganizer>;
  receive: (basis: ReadingOrganizer) => void;
  prepare: (basis: ReadingOrganizer) => void;
}

// One idle window per visible reader. Scroll and input change a timestamp, never start network requests.
export function watchNoteIdle(notBefore: number, check: () => Promise<boolean>, start: () => void) {
  let timer: number | undefined;
  let last = Date.now();
  let stopped = false;
  let failures = 0;
  let pending = false;
  const activity = () => { last = Date.now(); };
  const events = ['pointerdown', 'keydown', 'input', 'compositionstart', 'wheel', 'scroll', 'focus'];
  function schedule() {
    window.clearTimeout(timer);
    if (stopped || document.hidden) return;
    const wait = Math.max(last + NOTE_IDLE_MS, notBefore) - Date.now();
    timer = window.setTimeout(checkIdle, Math.max(0, wait));
  }
  function visibility() {
    activity();
    schedule();
  }
  async function checkIdle() {
    if (stopped || document.hidden || pending) return;
    if (Date.now() - last < NOTE_IDLE_MS) return schedule();
    const snapshot = last;
    let ready = false;
    try {
      pending = true;
      ready = await check();
    } catch {
      // Retry local preflight only. Never replay an ambiguous model request.
      if (++failures > 1) return stop();
      notBefore = Date.now() + 90_000;
    } finally {
      pending = false;
    }
    if (stopped || document.hidden) return;
    if (!ready || snapshot !== last) return visibility();
    stop();
    start();
  }
  for (const event of events) window.addEventListener(event, activity, { passive: true, capture: true });
  document.addEventListener('visibilitychange', visibility);
  schedule();
  return stop;
  function stop() {
    stopped = true;
    window.clearTimeout(timer);
    for (const event of events) window.removeEventListener(event, activity, true);
    document.removeEventListener('visibilitychange', visibility);
  }
}

export function useAutoNote(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const attempted = useRef('');
  const { sourceId, enabled, basis } = options;
  const key = enabled && canPrepare(basis) ? basis.basisKey : undefined;
  const after = basis?.autoAfter;
  useEffect(() => {
    if (!key || after === undefined || attempted.current === sourceId + key) return;
    let fresh: ReadingOrganizer;
    return watchNoteIdle(after, async () => {
      const { pageIdle, refresh } = latest.current;
      if (pageIdle && !await pageIdle()) return false;
      fresh = await refresh();
      return true;
    }, () => {
      if (!canPrepare(fresh) || fresh.basisKey !== key || fresh.autoAfter > Date.now()) {
        latest.current.receive(fresh);
        return;
      }
      attempted.current = sourceId + key;
      latest.current.prepare(fresh);
    });
  }, [sourceId, key, after]);
}
