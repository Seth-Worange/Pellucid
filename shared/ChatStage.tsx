import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown } from 'lucide-react';
import { activateTurnTick, firstVisibleTurn, questionIndex, syncTurnRail, type NavTurn } from './chat-navigation.ts';
import type { useChatScroll } from './use-chat-scroll.ts';
import { StepHistory } from './step-disclosure.tsx';
import { chatSubject } from './chat-attachments.ts';
import type { Question } from './protocol.ts';

type Scroll = ReturnType<typeof useChatScroll>;
type Questions = {
  turns: readonly NavTurn[];
  pending?: Pick<Question, 'id' | 'question' | 'selection' | 'replaceTurnId'>;
  locale?: 'zh' | 'en';
};

export function ChatStage({ scroll, children, turns, pending, locale }: Questions & {
  scroll: Scroll; children: ReactNode;
}) {
  const { bodyRef, body, jumpRef, showJump, jump, jumpToTurn } = scroll;
  const items = useMemo(() => questionIndex(turns, pending && chatSubject(pending), pending?.replaceTurnId), [turns, pending]);
  const indexed = items.length >= 2;
  return <div className="chat-stage" data-indexed={indexed || undefined}>
    <div className="chat-stream"><div ref={bodyRef} className="chat-stream-content">
      <StepHistory turns={turns} pendingId={pending?.replaceTurnId ?? pending?.id}>{children}</StepHistory>
    </div></div>
    {indexed && body && <TurnRail items={items} en={locale === 'en'} body={body} jumpToTurn={jumpToTurn}/>}
    <button ref={jumpRef} type="button" data-liquid-glass="chip" className="chat-scroll-bottom-btn"
      data-visible={showJump} disabled={!showJump} onClick={jump}
      aria-label={locale === 'en' ? 'Jump to bottom' : '回到底部'}
      title={locale === 'en' ? 'Jump to bottom' : '回到底部继续跟随'}>
      <ArrowDown size={15.5} strokeWidth={2} aria-hidden="true"/>
    </button>
  </div>;
}

const TurnRail = memo(function TurnRail({ body, jumpToTurn, items, en }: {
  items: ReturnType<typeof questionIndex>; en: boolean;
  body: HTMLDivElement; jumpToTurn: Scroll['jumpToTurn'];
}) {
  const ticks = useRef<HTMLDivElement>(null);
  const rows = useRef<NodeListOf<HTMLElement> | null>(null);
  const pinned = useRef<{index: number; row: HTMLElement; scrollTop: number} | null>(null);
  const current = useRef<HTMLButtonElement | null>(null);
  const [tip, setTip] = useState<{index: number; y: number}>();

  function setCurrent(index: number) {
    const next = ticks.current!.children[index] as HTMLButtonElement | undefined;
    if (!next || current.current === next) return;
    activateTurnTick(current.current, next);
    current.current = next;
    revealCurrent();
  }

  useLayoutEffect(() => {
    const view = body.parentElement!;
    const turns = body.querySelectorAll<HTMLElement>(':scope > .chat-turn-slot, :scope > .chat-turn');
    rows.current = turns;
    setTip(undefined);
    let frame = 0;
    function update() {
      frame = 0;
      if (!view.clientHeight || !turns.length) return;
      // Several short questions can share the same clamped scroll position.
      const pin = pinned.current;
      if (pin && turns[pin.index] === pin.row && Math.abs(view.scrollTop - pin.scrollTop) < 1) return;
      pinned.current = null;
      const bottom = view.scrollHeight - view.scrollTop - view.clientHeight <= 2;
      const index = bottom ? turns.length - 1
        : firstVisibleTurn(turns, view.getBoundingClientRect().top + Math.min(56, view.clientHeight * 0.2));
      setCurrent(Math.min(items.length - 1, index));
    }
    function schedule() { frame ||= requestAnimationFrame(update); }
    const resize = new ResizeObserver(schedule);
    resize.observe(view);
    resize.observe(body);
    view.addEventListener('scroll', schedule, {passive: true});
    update();
    return () => {
      resize.disconnect();
      view.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
    };
  }, [body, items]);

  function revealCurrent() {
    const list = ticks.current!;
    const focus = list.ownerDocument.activeElement;
    const focused = focus instanceof HTMLElement && list.contains(focus) && focus.matches(':focus-visible');
    syncTurnRail(list, focused ? focus : list.matches(':hover') ? undefined : current.current ?? undefined);
  }
  useLayoutEffect(() => {
    const resize = new ResizeObserver(revealCurrent);
    resize.observe(ticks.current!);
    revealCurrent();
    return () => resize.disconnect();
  }, [items.length]);

  function show(index: number, button: HTMLButtonElement) {
    const rect = button.getBoundingClientRect();
    setTip({index, y: rect.top + rect.height / 2 - ticks.current!.parentElement!.getBoundingClientRect().top});
  }
  function select(index: number) {
    const row = rows.current?.[index];
    if (!row) return;
    jumpToTurn(row);
    pinned.current = {index, row, scrollTop: body.parentElement!.scrollTop};
    setCurrent(index);
    setTip(undefined);
  }
  const question = (text: string) => text.slice(0, 180).trim() || (en ? 'Image question' : '图片提问');
  const markers = useMemo(() => (
    <div className="chat-turn-ticks" ref={ticks} onMouseLeave={() => { setTip(undefined); revealCurrent(); }}
      onScroll={e => syncTurnRail(e.currentTarget)} onWheel={() => setTip(undefined)} onBlur={() => setTip(undefined)}>
      {items.map((turn, i) => <button type="button" className="chat-turn-tick" key={turn.key}
        aria-label={en ? `Question ${i+1} of ${items.length}, ${question(turn.question)}`
          : `第 ${i+1} 个问题，共 ${items.length} 个，${question(turn.question)}`}
        tabIndex={-1}
        data-live={turn.live || undefined}
        onMouseEnter={e => show(i, e.currentTarget)}
        onFocus={e => {
          if (e.currentTarget.matches(':focus-visible')) syncTurnRail(ticks.current!, e.currentTarget);
          show(i, e.currentTarget);
        }}
        onClick={() => select(i)}
        onKeyDown={e => {
          const next = e.key === 'ArrowUp' ? i-1 : e.key === 'ArrowDown' ? i+1
            : e.key === 'Home' ? 0 : e.key === 'End' ? items.length-1 : undefined;
          if (next === undefined) return;
          e.preventDefault();
          const button = ticks.current!.children[next] as HTMLButtonElement | undefined;
          if (button) {
            syncTurnRail(ticks.current!, button);
            button.focus({ preventScroll: true });
            show(next, button);
          }
        }}/>)}
    </div>
  ), [items, en, body, jumpToTurn]);
  const item = tip && items[tip.index];
  const date = item?.createdAt ? new Date(item.createdAt) : null;
  return <nav className="chat-turn-rail" aria-label={en ? 'Conversation turn index' : '对话节点索引'}
    onKeyDown={e => {
      if (e.key === 'Escape' && tip) { e.stopPropagation(); setTip(undefined); }
    }}>
    {markers}
    {tip && item && <div className="chat-turn-tooltip" role="tooltip" style={{top: `clamp(min(58px, 50%), ${tip.y}px, max(50%, 100% - 58px))`}}>
      <strong>{question(item.question)}</strong>
      {item.answer && <span>{item.answer.slice(0, 220).replace(/[#*_\x60>]+/g, ' ').trim()}</span>}
      <div className="tabular">{tip.index + 1} / {items.length}
        {item.live ? (en ? ' · Generating…' : ' · 生成中') : date && Number.isFinite(date.getTime())
          ? ' · ' + date.toLocaleTimeString(en ? 'en-US' : 'zh-CN', {hour:'2-digit', minute:'2-digit'}) : ''}
      </div>
    </div>}
  </nav>;
});
