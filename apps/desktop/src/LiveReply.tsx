import { WaitTime } from '../../../shared/TurnContext.tsx';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import type { ChatPreview } from '../../../shared/chat-preview.ts';
import type { DocumentPreview } from './chat-stream.ts';
import type { Citation } from '../../../shared/protocol.ts';
import { RichText } from './MarkdownView.tsx';
import { L, type Locale } from './i18n.ts';

export function ThinkingBlock({ locale, text, live, seconds }: { locale: Locale; text: string; live?: boolean; seconds?: number }) {
  const [open, setOpen] = useState(Boolean(live));
  const userToggledRef = useRef(false);

  useEffect(() => {
    if (!userToggledRef.current) setOpen(Boolean(live));
  }, [live]);

  return (
    <div className={`thinking-card${live ? ' is-live' : ''}`}>
      <button
        type="button"
        className="thinking-toggle"
        aria-expanded={open}
        onClick={() => { userToggledRef.current = true; setOpen(v => !v); }}
      >
        {live && <span className="ai-live-dot" aria-hidden="true" />}
        <span className={live ? 'ai-shimmer-text' : undefined}>
          {live
            ? <>{L(locale, '正在处理', 'Thinking')}<WaitTime locale={locale} /></>
            : L(locale, `处理过程${seconds ? ` · ${seconds} 秒` : ''}`, `Progress${seconds ? ` · ${seconds}s` : ''}`)}
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      <div className="collapse" data-open={open}>
        <div className="collapse-inner">
          <div className="thinking-body">{text}</div>
        </div>
      </div>
    </div>
  );
}

const liveCitations: Citation[] = [];
const ignoreCitation = () => {};

export function InterruptedReply({ preview, locale }: { preview: ChatPreview; locale: Locale }) {
  const { text } = useSyncExternalStore(preview.subscribe, preview.getSnapshot);
  return text && <details className="chat-interrupted-answer" open>
    <summary>{L(locale, '已收到的回复', 'Partial reply')}</summary>
    <RichText locale={locale} text={text} citations={liveCitations} onCite={ignoreCitation} streaming />
  </details>;
}

const pausedSubscription = () => () => {};

export function StreamingCard({ preview, locale }: { preview: ChatPreview; locale: Locale }) {
  const { text } = useSyncExternalStore(preview.subscribe, preview.getSnapshot);
  return <RichText locale={locale} text={text} citations={liveCitations} onCite={ignoreCitation} streaming />;
}

export function DocumentReply({ active, locale, preview }: { active: boolean; locale: Locale; preview: DocumentPreview }) {
  const { status, steps } = useSyncExternalStore(active ? preview.subscribeProgress : pausedSubscription, preview.getProgress);
  return <StreamingReplyBody active={active} locale={locale} preview={preview} streamStatus={status} streamSteps={steps} />;
}

export function StreamingReplyBody({
  active, locale, streamStatus, streamSteps, preview,
}: {
  active: boolean;
  locale: Locale;
  streamStatus?: string;
  streamSteps?: string[];
  preview: ChatPreview;
}) {
  const { text: partial, thinking: partialThinking, seconds: thinkingSeconds } = useSyncExternalStore(active ? preview.subscribe : pausedSubscription, preview.getSnapshot);
  const [started] = useState(() => performance.now());
  if (!active) return null;
  const waiting = (!partialThinking || !!partial) && <WaitTime locale={locale} since={started} />;
  return (
    <div className="chat-ai-body">
      {(streamSteps?.length || streamStatus) ? (
        (streamSteps && streamSteps.length > 1) || (streamSteps && streamSteps.length > 0 && !streamStatus) ? (
          <div className="stream-steps-card" aria-label={L(locale, 'Agent 执行步骤', 'Agent execution steps')}>
            {streamSteps.map((step, i) => {
              const isActive = Boolean(streamStatus) && i === streamSteps.length - 1 && step === streamStatus;
              return (
                <div key={`${i}-${step}`} className={`stream-step-item${isActive ? ' active' : ''}`}>
                  {isActive ? <span className="ai-live-dot" aria-hidden="true" /> : <Check size={12} />}
                  <span className={isActive ? 'ai-shimmer-text' : undefined}>{step}{isActive && waiting}</span>
                </div>
              );
            })}
            {streamStatus && !streamSteps.includes(streamStatus) && (
              <div className="stream-step-item active">
                <span className="ai-live-dot" aria-hidden="true" />
                <span className="ai-shimmer-text">{streamStatus}{waiting}</span>
              </div>
            )}
          </div>
        ) : streamStatus ? (
          <div className="stream-status-pill">
            <span className="ai-live-dot" aria-hidden="true" />
            <span className="ai-shimmer-text">{streamStatus}{waiting}</span>
          </div>
        ) : null
      ) : null}
      {partialThinking && (
        <ThinkingBlock
          locale={locale}
          text={partialThinking}
          live={!partial}
          seconds={thinkingSeconds}
        />
      )}
      {partial ? (
        <>
          <RichText locale={locale} text={partial} citations={liveCitations} onCite={ignoreCitation} streaming />
          <span className="stream-cursor" aria-hidden="true" />
        </>
      ) : !partialThinking && !streamStatus ? (
        <span className="thinking-live-row" role="status">
          <span className="ai-pulse-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="ai-shimmer-text">{L(locale, '正在准备回答…', 'Preparing response…')}{waiting}</span>
        </span>
      ) : null}
    </div>
  );
}
