import { chatSubject } from './chat-attachments.ts';
import type { ChatSelection } from './protocol.ts';

// Row shells remain in the DOM even when their expensive answers are unmounted.
// Read only the logarithmic subset needed to locate the viewport anchor.
export function firstVisibleTurn(rows: ArrayLike<Pick<Element, 'getBoundingClientRect'>>, top: number) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Keep the roving tab stop in sync without reconciling the entire rail on scroll.
export function activateTurnTick(previous: HTMLButtonElement | null, next: HTMLButtonElement) {
  if (previous === next) return;
  if (previous) {
    previous.tabIndex = -1;
    previous.removeAttribute('aria-current');
  }
  next.tabIndex = 0;
  next.setAttribute('aria-current', 'location');
}

// A tick is drawn at the center of its button. Only fade a side once the
// corresponding end mark is out of view, even when a button is partly clipped.
export function syncTurnRail(list: HTMLElement, reveal?: HTMLElement) {
  const { clientHeight, scrollHeight, childElementCount } = list;
  const limit = scrollHeight - clientHeight;
  if (reveal && clientHeight && limit > 0) {
    const { offsetTop, offsetHeight } = reveal;
    // Move only far enough to keep the requested tick clear of the faded ends.
    const margin = Math.min(3 * offsetHeight, clientHeight / 5, (clientHeight - offsetHeight) / 2);
    const start = offsetTop - margin;
    const end = offsetTop + offsetHeight + margin;
    if (start < list.scrollTop) list.scrollTop = Math.max(0, start);
    else if (end > list.scrollTop + clientHeight) list.scrollTop = Math.min(limit, end - clientHeight);
  }
  const halfStep = scrollHeight / (2 * childElementCount);
  list.toggleAttribute('data-above', limit > 0 && list.scrollTop >= halfStep);
  list.toggleAttribute('data-below', limit > 0 && limit - list.scrollTop >= halfStep);
}

export type NavTurn = {id?: string; question: string; answer: string; createdAt?: string; selection?: ChatSelection | null};

export function questionIndex(turns: readonly NavTurn[], pending?: string, replacing?: string) {
  const items = turns.map((turn, i) => {
    const live = !!replacing && turn.id === replacing;
    return {
      key: turn.id ?? i, live, question: live && pending ? pending : chatSubject(turn),
      answer: live ? '' : turn.answer, createdAt: turn.createdAt,
    };
  });
  if (!replacing && pending !== undefined) {
    items.push({key: 'pending', live: true, question: pending, answer: '', createdAt: undefined});
  }
  return items;
}
