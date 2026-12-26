import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { MAX_ATTACHMENTS, addAttachment, attachmentLimit, attachments, packAttachments } from './chat-attachments.ts';
import type { Anchor, ChatSelection } from './protocol.ts';

type Batch = { tail: Promise<void>; pending: number };

// Resolve files one at a time to preserve drop order and bound decoder memory.
// Loading a different draft detaches its predecessor, including late completions.
export function useChatAttachments(report: (error: string) => void, english = false) {
  const [selection, display] = useState<ChatSelection>();
  const current = useRef<ChatSelection>(undefined);
  const batch = useRef<Batch>(undefined);
  const [attaching, setAttaching] = useState(false);
  useLayoutEffect(() => () => { batch.current = undefined; }, []);

  const update = useCallback((next?: ChatSelection) => {
    current.current = next;
    display(next);
  }, []);
  const setSelection = useCallback((next?: ChatSelection) => {
    batch.current = undefined;
    setAttaching(false);
    update(next);
  }, [update]);
  const removeAttachment = useCallback((index: number) => {
    update(packAttachments(attachments(current.current).filter((_, i) => i !== index)));
  }, [update]);
  const attach = useCallback((item: Anchor | (() => Promise<Anchor>)) => {
    const group = batch.current ??= { tail: Promise.resolve(), pending: 0 };
    if (group.pending >= MAX_ATTACHMENTS) {
      report(english ? 'Too many pending attachments.' : '待添加的附件过多');
      return;
    }
    group.pending++;
    setAttaching(true);
    group.tail = group.tail.then(async () => {
      if (batch.current !== group) return;
      try {
        if (typeof item === 'function') {
          const issue = attachmentLimit(attachments(current.current), true, english);
          if (issue) throw Error(issue);
        }
        const anchor = typeof item === 'function' ? await item() : item;
        if (batch.current === group) update(addAttachment(current.current, anchor, english));
      } catch (error) {
        if (batch.current === group) report(error instanceof Error ? error.message : String(error));
      } finally {
        if (--group.pending === 0 && batch.current === group) {
          batch.current = undefined;
          setAttaching(false);
        }
      }
    });
  }, [english, report, update]);
  // An interrupted reply can finish while the next image is still decoding.
  const hasAttachments = useCallback(() => !!(current.current || batch.current), []);
  return { selection, setSelection, attach, attaching, removeAttachment, current, hasAttachments };
}
