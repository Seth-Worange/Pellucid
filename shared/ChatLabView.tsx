import { useId, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ChatLab } from './chat-lab.ts';
import { useVisualFrame } from './use-visual-frame.tsx';
import './chat-lab.css';

export function ChatLabView({ lab, inline, en }: { lab: ChatLab; inline: (text: string) => ReactNode; en: boolean }) {
  const id = useId();
  const { frame, preview, status } = useVisualFrame(lab, en);
  const reset = () => {
    frame.current?.contentWindow?.postMessage({ type: 'pellucid-lab-reset' }, '*');
  };
  return <figure className="chat-lab" data-status={status} aria-labelledby={id}>
    <figcaption id={id}>
      <span>{lab.title}</span>
      {status === 'ready' && <button type="button" aria-label={en ? 'Reset inputs' : '重置参数'}
        title={en ? 'Reset inputs' : '重置参数'} onClick={reset}><RotateCcw size={14} aria-hidden="true" /></button>}
    </figcaption>
    {preview}
    {status === 'error' && <div className="chat-lab-fallback" role="status">
      <span>{en ? 'Preview unavailable' : '交互预览暂不可用'}</span>
      <div>{lab.summary.split(/(\[[EW]\d+\])/g).map((part, i) =>
        /^\[[EW]\d+\]$/.test(part) ? <span key={i}>{inline(part)}</span> : part)}</div>
    </div>}
  </figure>;
}
