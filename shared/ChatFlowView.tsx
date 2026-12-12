import { useState, type ReactNode } from 'react';
import { Check, Code2, Copy, Route } from 'lucide-react';
import { Walkthrough } from './AnswerFigures.tsx';
import type { FlowNode } from './chat-flow.ts';
import { writeClipboardText } from './clipboard.ts';
import './chat-flow.css';

export function ChatFlowView({ stages, code, inline, en = false }: {
  stages: FlowNode[]; code: string; inline: (text: string) => ReactNode; en?: boolean;
}) {
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const sourceLabel = en ? 'Show original text' : '查看原文';
  const copyLabel = en ? 'Copy original text' : '复制原文';
  return <figure className="chat-flow chat-walkthrough">
    <figcaption><Route size={14} aria-hidden="true" /><span>{en ? 'Walkthrough' : '分步讲解'}</span>
      <button type="button" aria-label={sourceLabel} title={sourceLabel} aria-pressed={source} onClick={() => setSource(!source)}><Code2 size={14} /></button>
      <button type="button" aria-label={copyLabel} title={copyLabel} onBlur={() => setCopied(false)}
        onClick={() => writeClipboardText(code).then(() => setCopied(true)).catch(() => setSource(true))}>
        {copied ? <Check size={14} /> : <Copy size={14} />}</button>
    </figcaption>
    {source ? <pre>{code}</pre> : <Walkthrough steps={stages} inline={inline} en={en} />}
  </figure>;
}
