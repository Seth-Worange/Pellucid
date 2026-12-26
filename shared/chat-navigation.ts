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

export type NavTurn = {id?: string; question: string; answer: string; createdAt?: string};

export function questionIndex(turns: readonly NavTurn[], pending?: string, replacing?: string) {
  const items = turns.map((turn, i) => {
    const live = !!replacing && turn.id === replacing;
    return {
      key: turn.id ?? i, live, question: live && pending ? pending : turn.question,
      answer: live ? '' : turn.answer, createdAt: turn.createdAt,
    };
  });
  if (!replacing && pending !== undefined) {
    items.push({key: 'pending', live: true, question: pending, answer: '', createdAt: undefined});
  }
  return items;
}
