/** Only the live reply subscribes. The final turn always comes from the Hub. */
export function createChatPreview() {
  const empty = { text: '', thinking: '', seconds: 0 };
  let current = empty, published = empty;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastPaint = -Infinity;
  let thinkingSince: number | undefined;
  const listeners = new Set<() => void>();
  function publish() {
    clearTimeout(timer);
    timer = undefined;
    if (published === current) return;
    published = current;
    lastPaint = performance.now();
    listeners.forEach(listener => listener());
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => published,
    append(kind: 'thinking' | 'delta', token: string) {
      if (!token) return;
      const now = performance.now();
      if (kind === 'thinking') thinkingSince ??= now;
      const seconds = thinkingSince === undefined ? current.seconds : Math.max(1, Math.round((now - thinkingSince) / 1000));
      if (kind === 'delta') thinkingSince = undefined;
      const first = kind === 'delta' ? !current.text : !current.thinking;
      current = kind === 'delta' ? { ...current, seconds, text: current.text + token }
        : { ...current, seconds, thinking: current.thinking + token };
      const delay = 60 - (now - lastPaint);
      if (first || delay <= 0) publish();
      else timer ??= setTimeout(publish, delay);
    },
    finish(keepText = false) {
      current = keepText && current.text ? { ...empty, text: current.text } : empty;
      thinkingSince = undefined;
      publish();
    },
  };
}

export type ChatPreview = ReturnType<typeof createChatPreview>;
