import { memo, useId, useRef, useState } from 'react';
import { Maximize2, RotateCcw, X } from 'lucide-react';
import type { ChatUi } from './chat-ui.ts';
import { useVisualFrame } from './use-visual-frame.tsx';
import './chat-lab.css';

export function ChatUiSkeleton({ en }: { en: boolean }) {
  return (
    <figure className="chat-lab chat-ui is-streaming" data-status="loading" aria-busy="true" aria-label={en ? 'Building interactive visual' : '正在生成交互图解'}>
      <figcaption>
        <span className="chat-ui-streaming-title">
          <span className="chat-ui-dot" aria-hidden="true" />
          {en ? 'Crafting interactive diagram…' : '正在绘制交互图解…'}
        </span>
      </figcaption>
      <div className="chat-ui-skeleton-body" aria-hidden="true" />
    </figure>
  );
}

export const ChatUiView = memo(function ChatUiView({ ui, en }: { ui: ChatUi; en: boolean }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [reset, setReset] = useState(0);
  const { preview, status } = useVisualFrame(ui, en, reset);
  const [expanded, setExpanded] = useState(false);
  const expandLabel = expanded ? (en ? 'Close' : '收起') : (en ? 'Expand' : '放大查看');
  const resetLabel = en ? 'Reset' : '重置';

  // Promote the same browsing context to the top layer. No second script run or lost slider state.
  function toggle() {
    const el = dialog.current!;
    if (el.matches(':modal')) {
      el.close();
      el.show();
      el.parentElement!.style.removeProperty('height');
      el.querySelector('.chat-ui-content')!.scrollTop = 0;
      setExpanded(false);
    } else {
      el.parentElement!.style.height = el.offsetHeight + 'px';
      el.close();
      el.showModal();
      setExpanded(true);
    }
  }

  return (
    <figure className="chat-lab chat-ui" data-status={status} aria-labelledby={id}>
      <dialog open ref={dialog} role={expanded ? 'dialog' : 'group'} aria-labelledby={id}
        onCancel={e => { e.preventDefault(); toggle(); }}
        onClick={e => {
          if (!expanded || e.target !== e.currentTarget) return;
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) toggle();
        }}>
        {/* Keep SVG backdrop displacement off the ancestor of the live iframe. */}
        <div className="chat-ui-material" aria-hidden="true" data-liquid-glass={expanded ? 'modal' : undefined} />
        <div className="chat-ui-content">
          <header className="chat-ui-head">
            <span id={id}>{ui.title}</span>
            <span className="chat-lab-actions">
              {status !== 'loading' && <button type="button" aria-label={resetLabel} title={resetLabel}
                onClick={() => setReset(n => n + 1)}><RotateCcw size={14} aria-hidden="true" /></button>}
              {(status === 'ready' || expanded) && <button type="button" aria-label={expandLabel} title={expandLabel}
                aria-expanded={expanded} onClick={toggle}>
                {expanded ? <X size={16} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
              </button>}
            </span>
          </header>
          {preview}
          {status === 'error' && <div className="chat-lab-fallback" role="status">
            <span>{en ? 'Interactive preview unavailable' : '交互图解暂不可用'}</span>
          </div>}
        </div>
      </dialog>
    </figure>
  );
}, (a, b) => a.ui.html === b.ui.html && a.ui.title === b.ui.title && a.en === b.en);
