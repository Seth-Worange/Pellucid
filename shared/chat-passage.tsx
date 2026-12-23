import { confirmPanel } from './confirm-panel.ts';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnnotationToolbar, type ToolbarBounds } from './annotation-toolbar.tsx';
import { chatVersion, type Anchor, type Annotation, type ChatLocation, type HighlightColor, type Turn } from './protocol.ts';
import { createReaderLocator, locateInReader, makeAnchor } from './text-anchor.ts';
import './chat-passage.css';

type ChatAnnotationChange =
  | { action: 'create'; id: string; anchor: Anchor; color: HighlightColor; openComment?: boolean }
  | { action: 'recolor'; id: string; color: HighlightColor }
  | { action: 'delete'; id: string };

export function saveChatAnnotation(api: <T>(path: string, token: string, body?: unknown, method?: string) => Promise<T>,
  path: string, token: string, change: ChatAnnotationChange) {
  const endpoint = path + '/annotations';
  if (change.action === 'create') {
    return api<{ annotations: Annotation[] }>(endpoint, token, { id: change.id, anchor: change.anchor, color: change.color });
  }
  const deleting = change.action === 'delete';
  return api<{ annotations: Annotation[] }>(endpoint + '/' + change.id, token, deleting ? undefined : { color: change.color }, deleting ? 'DELETE' : 'PUT');
}

export function confirmChatAnnotationRemoval(annotation: Annotation, en = false) {
  const message = annotation.comment.trim()
    ? (en ? 'Delete this chat highlight and its written comment?' : '删除这段聊天高亮和写下的批注？')
    : (en ? 'Delete this chat highlight?' : '删除这段聊天高亮？');
  return window.top === window && !location.protocol.startsWith('chrome-extension')
    ? Promise.resolve(window.confirm(message)) : confirmPanel(message,en ? 'Delete' : '删除',true,en);
}

export const ChatPassages = createContext<{
  annotations: Annotation[];
  target?: Anchor;
  locale?: string;
  change?: (change: ChatAnnotationChange) => void;
  ask?: (anchor: Anchor) => void;
  refine?: boolean;
  insert?: (text: string, part: ChatLocation['part']) => void;
  open: (id: string) => void;
} | null>(null);

export function ChatPassage({ turn, part, children, className }: {
  turn: Turn; part: ChatLocation['part']; children: ReactNode; className?: string;
}) {
  const context = useContext(ChatPassages);
  const root = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ anchor: Anchor; text: string; rect: ToolbarBounds; annotationId?: string }>();
  const gesture = useRef<AbortController | null>(null);
  useEffect(() => () => gesture.current?.abort(), []);
  const marks = useRef<{ annotation: Annotation; range: Range }[]>([]);
  const content = turn[part];
  const version = useMemo(() => chatVersion(content), [content]);
  const annotations = context?.annotations;
  const target = context?.target;
  useEffect(() => { setMenu(undefined); }, [turn.id, part, version]);
  useEffect(() => {
    const el = root.current;
    marks.current = [];
    const current = annotations?.filter(({ anchor: { chat } }) => chat?.turnId === turn.id && chat.part === part && chat.version === version);
    if (!current?.length || !el) return;
    const painted: (() => void)[] = [];
    function paint() {
      for (const clear of painted.splice(0)) clear();
      marks.current = [];
      const locate = createReaderLocator(el!);
      for (const annotation of current!) {
        const range = locate(annotation.anchor);
        if (!range) continue;
        marks.current.push({ annotation, range });
        if (!('highlights' in CSS)) continue;
        const name = 'chat-mark-' + annotation.color;
        const group = CSS.highlights.get(name) ?? new Highlight();
        CSS.highlights.set(name, group);
        group.add(range);
        painted.push(() => { group.delete(range); });
      }
    }
    paint();
    const observer = new MutationObserver(paint);
    for (const figure of el.querySelectorAll('.answer-data,.chat-flow,.chat-widget'))
      observer.observe(figure, { subtree: true, characterData: true, childList: true });
    return () => { observer.disconnect(); for (const clear of painted) clear(); };
  }, [annotations, turn.id, part, version]);
  useEffect(() => {
    const chat = target?.chat;
    if (!target || !root.current || chat?.turnId !== turn.id || chat.part !== part || chat.version !== version) return;
    const range = locateInReader(target, root.current);
    const el = range?.startContainer.parentElement ?? root.current;
    const panel = el.closest('[data-scene-panel][hidden]');
    if (panel) document.getElementById(panel.getAttribute('aria-labelledby') ?? '')?.click();
    for (let details = el.closest('details'); details; details = details.parentElement?.closest('details') ?? null) {
      details.open = true;
    }
    const frame = requestAnimationFrame(() => el.scrollIntoView({ block: 'center' }));
    if (!range || !('highlights' in CSS)) return () => cancelAnimationFrame(frame);
    const flash = new Highlight(range);
    CSS.highlights.set('chat-locate', flash);
    const clear = () => { if (CSS.highlights.get('chat-locate') === flash) CSS.highlights.delete('chat-locate'); };
    const timer = setTimeout(clear, 2000);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); clear(); };
  }, [target, turn.id, part, version]);
  function pick(event?: MouseEvent) {
    const el = root.current, sel = window.getSelection();
    if (!context || !el || (!context.change && !context.insert && !context.ask)) return;
    const selected = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : undefined;
    let range: Range, anchor: Anchor;
    let existing: Annotation | undefined;
    if (selected && selected.intersectsNode(el)) {
      // A drag ending in the gutter may put one endpoint outside the bubble.
      const otherPassage = [selected.startContainer, selected.endContainer].some(node => {
        const other = (node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement)?.closest('[data-chat-passage]');
        return other && other !== el;
      });
      if (otherPassage) return;
      range = selected.cloneRange();
      const bounds = document.createRange();
      bounds.selectNodeContents(el);
      if (!el.contains(range.startContainer)) range.setStart(bounds.startContainer, bounds.startOffset);
      if (!el.contains(range.endContainer)) range.setEnd(bounds.endContainer, bounds.endOffset);
      const located = makeAnchor(range, el);
      if (!located) return;
      anchor = { ...located, chat: { turnId: turn.id, part, version } };
      existing = marks.current.find(({ annotation }) =>
        annotation.anchor.start === anchor.start && annotation.anchor.exact === anchor.exact)?.annotation;
    } else {
      if (!event) return;
      const hit = hitAt(event.clientX, event.clientY);
      if (!hit) return;
      ({ range, annotation: existing } = hit);
      anchor = existing.anchor;
    }
    const excerpt = range.cloneContents();
    const citations = excerpt.querySelectorAll('button.reference');
    for (const ref of citations) ref.remove();
    const wholeSelection = selected && el.contains(selected.commonAncestorContainer);
    const text = !citations.length && wholeSelection ? sel!.toString().trim() : (excerpt.textContent ?? '').trim();
    setMenu({ anchor, text, rect: range.getBoundingClientRect(), annotationId: existing?.id });
  }

  function hitAt(x: number, y: number) {
    return [...marks.current].reverse().find(({ range }) => Array.from(range.getClientRects()).some(r =>
      x >= r.left && x <= r.right && y >= r.top && y <= r.bottom));
  }
  function close() { setMenu(undefined); }
  function finish(action: () => void) {
    close();
    window.getSelection()?.removeAllRanges();
    action();
  }
  const marked = menu?.annotationId ? annotations?.find(a => a.id === menu.annotationId) : undefined;
  const en = context?.locale === 'en';
  return <div className={className} ref={root} data-chat-passage={part} onMouseDown={e => {
    if (e.button !== 0 || (e.target as Element).closest('a,button,input,textarea,select,[data-draggable=true]')) return;
    gesture.current?.abort();
    const controller = new AbortController();
    gesture.current = controller;
    window.addEventListener('mouseup', event => { if (event.button === 0) pick(event); }, { once: true, signal: controller.signal });
  }} onKeyUp={e => { if (e.key === 'Shift') pick(); }} onDoubleClick={e => {
    if ((e.target as Element).closest('a,button') || !context) return;
    const hit = hitAt(e.clientX, e.clientY);
    if (hit) finish(() => context.open(hit.annotation.id));
  }}>
    {children}
    {context && (context.change || context.ask || context.insert) && menu && menu.anchor.chat?.version === version && (!menu.annotationId || marked) && <AnnotationToolbar
      rect={menu.rect} en={en} dismissOnScroll onClose={close} activeColor={marked?.color}
      onHighlight={context.change && (color => finish(() => {
        if (marked) {
          if (color !== marked.color) context.change?.({ action: 'recolor', id: marked.id, color });
        } else context.change?.({ action: 'create', id: crypto.randomUUID(), anchor: menu.anchor, color });
      }))}
      onComment={context.change && (() => finish(() => {
        if (marked) context.open(marked.id);
        else context.change?.({ action: 'create', id: crypto.randomUUID(), anchor: menu.anchor, color: 'amber', openComment: true });
      }))}
      onDelete={context.change && marked && (async () => {
        if (await confirmChatAnnotationRemoval(marked, en)) finish(() => context.change?.({ action: 'delete', id: marked.id }));
      })}
      onAsk={context.ask && (() => finish(() => context.ask?.(menu.anchor)))}
      onInsert={context.insert && menu.text ? () => finish(() => context.insert?.(menu.text, part)) : undefined}
      insertLabel={part === 'answer' && context.refine ? (en ? 'Refine into note' : '整理进笔记') : undefined} />}
  </div>;
}
