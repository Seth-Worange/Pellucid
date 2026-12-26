import { useEffectEvent, useLayoutEffect, useState } from 'react';

type Refresh = (signal: AbortSignal) => Promise<void | false>;

// Only visible, idle readers subscribe. A suspended reader retains just its
// last completed revision, so any number of missed changes costs one read.
export function createWorkspaceUpdates() {
  let revision = 0;
  const listeners = new Set<() => void>();
  function invalidate() {
    revision++;
    for (const listener of listeners) listener();
  }
  function track() {
    let seen = revision;
    return (run: Refresh) => {
      let current: AbortController | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let retried = -1;
      function flush() {
        if (current || seen === revision) return;
        clearTimeout(retry);
        const requested = revision;
        const controller = new AbortController();
        current = controller;
        function complete(result: void | false) {
          if (controller.signal.aborted) return;
          current = undefined;
          if (result !== false) seen = requested;
          if (requested !== revision) flush();
          // A transient Hub error must not acknowledge new messages. Retry
          // once while visible, then wait for a new revision or activation.
          else if (result === false && retried !== requested) {
            retried = requested;
            retry = setTimeout(flush, 1500);
          }
        }
        void run(controller.signal).then(complete, () => complete(false));
      }
      listeners.add(flush);
      flush();
      return () => {
        listeners.delete(flush);
        clearTimeout(retry);
        current?.abort();
      };
    };
  }
  return { invalidate, track };
}

const updates = createWorkspaceUpdates();
export const invalidateWorkspaces = updates.invalidate;

export function useWorkspaceRefresh(ready: boolean, refresh: Refresh) {
  const [subscribe] = useState(updates.track);
  const run = useEffectEvent(refresh);
  useLayoutEffect(() => {
    if (ready) return subscribe(run);
  }, [ready, subscribe]);
}
