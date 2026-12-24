import { useEffect, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUpRight, Check, Copy, Settings2 } from 'lucide-react';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import type { useChatScroll } from '../../../shared/use-chat-scroll.ts';
import { L, type Locale } from './i18n.ts';

export function ChatStage({ locale, scroll, children }: {
  locale: Locale; scroll: ReturnType<typeof useChatScroll>; children: ReactNode;
}) {
  const { bodyRef, jumpRef, showJump, jump } = scroll;
  return (
    <div className="chat-stage">
      <div className="chat-stream"><div ref={bodyRef} className="chat-stream-content">{children}</div></div>
      <button
        ref={jumpRef}
        type="button"
        data-liquid-glass="chip" className="chat-scroll-bottom-btn" data-visible={showJump} disabled={!showJump}
        onClick={jump}
        aria-label={L(locale, '回到底部', 'Jump to bottom')}
        title={L(locale, '回到底部继续跟随', 'Jump to bottom')}
      >
        <ArrowDown size={15.5} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ChatWelcome({ locale, aiEnabled, onOpenModelSettings, prompts, busy, triggerSend }: {
  locale: Locale; aiEnabled: boolean; onOpenModelSettings: () => void; prompts: string[];
  busy: boolean; triggerSend: (question: string) => void;
}) {
  return (
    <div className="chat-empty-state">
      {!aiEnabled ? <>
        <h3>{L(locale, '配置问答模型', 'Configure an AI Model')}</h3>
        <button type="button" className="primary" onClick={onOpenModelSettings}>
          <Settings2 size={14} /> {L(locale, '打开模型设置', 'Open Model Settings')}
        </button>
      </> : (
        <div className="chat-starters" role="group" aria-label={L(locale, '推荐问题', 'Suggested questions')}>
          {prompts.map(p => (
            <button
              key={p}
              type="button"
              className="chat-starter-chip"
              disabled={busy}
              onClick={() => triggerSend(p)}
            >
              <span>{p}</span>
              <ArrowUpRight size={14} className="starter-arrow" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ChatCopyButton({ text, locale }: { text: string | (() => string); locale: Locale }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button type="button" className="chat-action-btn" onClick={() => {
    void writeClipboardText(typeof text === 'string' ? text : text()).then(() => setCopied(true)).catch(() => {});
  }}>
    {copied ? <><Check size={12}/> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12}/> {L(locale, '复制', 'Copy')}</>}
  </button>;
}
