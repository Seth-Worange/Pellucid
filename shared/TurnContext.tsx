import { useEffect, useState, type ReactNode } from 'react';
import { attachments, attachmentKey } from './chat-attachments.ts';
import type { Anchor, ChatSelection } from './protocol.ts';
import './turn-context.css';

// Keep ticking even when a local CLI buffers its next message. Only this span repaints.
export function WaitTime({ locale, since }: { locale: 'zh' | 'en'; since?: number }) {
  const [start] = useState(() => since ?? performance.now());
  const [seconds, setSeconds] = useState(() => Math.floor((performance.now() - start) / 1000));
  useEffect(() => {
    const tick = () => setSeconds(Math.floor((performance.now() - start) / 1000));
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [start]);
  return seconds > 0 ? <span className="tabular" aria-hidden="true"> · {seconds}{locale === 'en' ? 's' : ' 秒'}</span> : null;
}

export function ReplyDuration({ms, english}: {ms?: number; english?: boolean}) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  const value = ms < 100 ? (english ? '<0.1s' : '不到 0.1 秒')
    : ms < 10000 ? (ms / 1000).toFixed(1) + (english ? 's' : ' 秒')
    : seconds < 60 ? seconds + (english ? 's' : ' 秒')
    : Math.floor(seconds / 60) + (english ? 'm ' : ' 分 ') + (seconds % 60) + (english ? 's' : ' 秒');
  return <div className="reply-duration">{english ? 'Took ' : '用时 '}{value}</div>;
}

export function QuestionSelection({selection, renderImage, english}: {
  selection?: ChatSelection | null;
  renderImage: (asset: string) => ReactNode;
  english?: boolean;
}) {
  if (!selection) return null;
  return <div className="question-selection">
    {attachments(selection).map(item => <QuestionExcerpt key={attachmentKey(item)} selection={item}
      english={english} renderImage={renderImage} />)}
  </div>;
}

function QuestionExcerpt({ selection, renderImage, english }: {
  selection: Anchor; renderImage: (asset: string) => ReactNode; english?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const text = selection.exact.trim();
  const long = text.length > 100 || /\n.*\n/.test(text);
  const excerpt = long && !expanded ? Array.from(text.slice(0, 202).replace(/\s+/g, ' ')).slice(0, 100).join('') : text;
  const page = selection.page ? 'p. ' + selection.page + ' · ' : '';
  return <div className="question-part">
    {selection.imageAsset && renderImage(selection.imageAsset)}
    {text && !(selection.imageAsset && /^(图片|image(?:\d*\.png)?)$/i.test(text)) && <div className="question-excerpt" data-expanded={expanded || !long}>
      {page}{excerpt}{excerpt !== text && '…'}
    </div>}
    {long && <button type="button" className="chat-action-btn" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
      {expanded ? (english ? 'Collapse' : '收起') : (english ? 'Show full selection' : '展开选文')}
    </button>}
  </div>;
}
