import { useEffectEvent, useLayoutEffect, useRef } from 'react';

// Keep one invalidation per tab without rendering a hidden tab for every cloud event.
// An edit or a tab switch interrupts the read, but leaves the invalidation queued.
export function useWorkspaceRefresh(ready: boolean, refresh: (signal: AbortSignal) => Promise<void>) {
  const pending = useRef(false);
  const run = useEffectEvent(refresh);
  useLayoutEffect(() => {
    let current: AbortController | undefined;
    function flush() {
      if (!ready || !pending.current || current) return;
      pending.current = false;
      const controller = new AbortController();
      current = controller;
      void run(controller.signal).finally(() => {
        if (controller.signal.aborted) return;
        current = undefined;
        flush();
      });
    }
    const invalidate = () => {
      pending.current = true;
      flush();
    };
    window.addEventListener('pellucid-cloud-received', invalidate);
    flush();
    return () => {
      window.removeEventListener('pellucid-cloud-received', invalidate);
      if (current) {
        pending.current = true;
        current.abort();
      }
    };
  }, [ready]);
}
