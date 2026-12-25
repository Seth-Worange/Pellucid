import { useEffect, useState } from 'react';
import { ArrowUpRight, Check, Copy, Settings2 } from 'lucide-react';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import { L, type Locale } from './i18n.ts';

export { ChatStage } from '../../../shared/ChatStage.tsx';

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
