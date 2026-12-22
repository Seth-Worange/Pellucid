// One shared budget for recently visible pages, including those in other tabs.
// Active pages and in-progress edits are never candidates for eviction.
export function createPageRetirementQueue(maxBytes = 48 * 1024 * 1024, delay = 1800) {
  const waiting = new Map<() => void, number>();
  let bytes = 0;
  return (size: number, release: () => void) => {
    function remove() {
      clearTimeout(timer);
      if (waiting.delete(evict)) bytes -= size;
    }
    function evict() {
      remove();
      release();
    }
    const timer = setTimeout(evict, delay);
    waiting.set(evict, size);
    bytes += size;
    for (const oldest of waiting.keys()) {
      if (bytes <= maxBytes && waiting.size <= 6) break;
      oldest();
    }
    return remove;
  };
}

// Search and indexing may request the same page concurrently. Never keep the
// full extracted document here or cache a rejected text extraction.
export function sharePageReads(read: (page: number) => Promise<string>) {
  const pending = new Map<number, Promise<string>>();
  return (page: number) => {
    const current = pending.get(page);
    if (current) return current;
    const result = read(page).finally(() => pending.delete(page));
    pending.set(page, result);
    return result;
  };
}
