import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { buildTextIndex, findReaderMatches } from '../../../shared/text-anchor.ts';
import { readerScrollBehavior } from '../../../shared/motion.tsx';
import { L, type Locale } from './i18n.ts';

function highlight(key: string, ranges: Range[]) {
  if (!ranges.length || !('highlights' in CSS)) return;
  const set = new Highlight(...ranges);
  CSS.highlights.set(key, set);
  return () => {
    if (CSS.highlights.get(key) === set) CSS.highlights.delete(key);
  };
}

function reveal(range: Range) {
  range.startContainer.parentElement?.scrollIntoView({ behavior: readerScrollBehavior(), block: 'center' });
}

export function ReaderFind({ active, article, input, locale, close }: {
  active: boolean;
  article: RefObject<HTMLElement | null>;
  input: RefObject<HTMLInputElement | null>;
  locale: Locale;
  close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState(0);
  const [index, setIndex] = useState<ReturnType<typeof buildTextIndex>>();
  const revealFirst = useRef(false);
  const enabled = active && !!query.trim();

  // Reuse the index across keystrokes. Lazy math and markdown rendering can replace text nodes.
  useEffect(() => {
    const root = article.current;
    if (!enabled || !root) {
      setIndex(undefined);
      return;
    }
    const rebuild = () => setIndex(buildTextIndex(root));
    rebuild();
    const observer = new MutationObserver(rebuild);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [article, enabled]);

  const matches = useMemo(() => enabled && index ? findReaderMatches(index, query) : [], [enabled, index, query]);
  const current = position < matches.length ? position : 0;
  const selected = matches[current];
  useEffect(() => highlight('pellucid-find', matches), [matches]);
  useEffect(() => selected && highlight('pellucid-find-active', [selected]), [selected]);
  useEffect(() => {
    if (!index || !revealFirst.current) return;
    revealFirst.current = false;
    if (matches[0]) reveal(matches[0]);
  }, [index, matches]);

  function move(step: number) {
    if (!matches.length) return;
    const next = (current + step + matches.length) % matches.length;
    setPosition(next);
    reveal(matches[next]!);
  }

  const previous = L(locale, '上一处匹配', 'Previous match');
  const next = L(locale, '下一处匹配', 'Next match');
  const dismiss = L(locale, '关闭搜索', 'Close find');
  const placeholder = L(locale, '在正文中查找…', 'Find in text…');
  return <div data-liquid-glass="popover" className="find-bar">
    <Search size={14} strokeWidth={1.8} />
    <input ref={input} placeholder={placeholder} aria-label={placeholder} value={query}
      onChange={event => {
        const value = event.target.value;
        revealFirst.current = !!value.trim();
        setQuery(value);
        setPosition(0);
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) move(event.shiftKey ? -1 : 1);
      }} />
    <span className="mono muted tabular" aria-live="polite">
      {enabled && index ? (matches.length ? `${current + 1}/${matches.length}` : L(locale, '无匹配', 'No match')) : ''}
    </span>
    <button type="button" className="icon-btn sm" disabled={!selected} title={previous} aria-label={previous}
      onClick={() => move(-1)}><ChevronUp size={14} /></button>
    <button type="button" className="icon-btn sm" disabled={!selected} title={next} aria-label={next}
      onClick={() => move(1)}><ChevronDown size={14} /></button>
    <button type="button" className="icon-btn sm" title={dismiss} aria-label={dismiss}
      onClick={close}><X size={14} /></button>
  </div>;
}
