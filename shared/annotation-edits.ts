import type { HighlightColor } from './protocol.ts';

export type AnnotationPatch = { comment?: string; color?: HighlightColor };

// Owned by the document so closing the annotations pane doesn't discard queued edits.
export function createAnnotationEdits() {
  const drafts = new Map<string, string>();
  const pending = new Map<string, Promise<void>>();
  const submitted = new Map<string, AnnotationPatch>();
  const listeners = new Map<string, Set<() => void>>();
  const pendingListeners = new Set<() => void>();
  const hasPending = () => drafts.size > 0 || pending.size > 0;
  let wasPending = false;
  function notifyPending() {
    if (wasPending === hasPending()) return;
    wasPending = !wasPending;
    pendingListeners.forEach(fn => fn());
  }
  const notify = (id: string) => listeners.get(id)?.forEach(fn => fn());
  function edit(id: string, text: string) {
    drafts.set(id, text);
    notifyPending();
    notify(id);
  }
  async function save(id: string, patch: AnnotationPatch, write: (patch: AnnotationPatch) => Promise<void>) {
    const text = patch.comment;
    if (text !== undefined) {
      if (submitted.get(id)?.comment === text) return;
      submitted.set(id, patch);
    }
    const previous = pending.get(id);
    const operation = (previous ?? Promise.resolve()).then(() => write(patch));
    // A failed request must not block the next save.
    const tail = operation.catch(() => {});
    pending.set(id, tail);
    notifyPending();
    try {
      await operation;
      if (text !== undefined && drafts.get(id) === text && submitted.get(id) === patch) {
        drafts.delete(id);
        notify(id);
      }
    } finally {
      if (pending.get(id) === tail) pending.delete(id);
      if (submitted.get(id) === patch) submitted.delete(id);
      notifyPending();
    }
  }
  return {
    edit, save, hasPending,
    discard(id: string) {
      if (!drafts.delete(id)) return;
      notify(id);
      notifyPending();
    },
    subscribePending(fn: () => void) {
      pendingListeners.add(fn);
      return () => { pendingListeners.delete(fn); };
    },
    draft: (id: string) => drafts.get(id),
    subscribe(id: string, fn: () => void) {
      const group = listeners.get(id) ?? new Set<() => void>();
      listeners.set(id, group);
      group.add(fn);
      return () => {
        group.delete(fn);
        if (!group.size) listeners.delete(id);
      };
    },
  };
}

export type AnnotationEdits = ReturnType<typeof createAnnotationEdits>;
