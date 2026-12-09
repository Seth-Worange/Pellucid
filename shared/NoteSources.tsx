import type { Citation } from './protocol.ts';
import './note-diff.css';

export function NoteSources({ citations, onCite, en }: { citations?: Citation[]; onCite: (citation: Citation) => void; en?: boolean }) {
  if (!citations?.length) return null;
  return <details className="note-sources">
    <summary>{en ? `Reading evidence (${citations.length})` : `阅读证据（${citations.length}）`}</summary>
    <ul>{citations.map(citation => <li key={citation.id}>
      <details>
        <summary>{citation.anchor?.page && <span>{en ? `p. ${citation.anchor.page}` : `第 ${citation.anchor.page} 页`}</span>}
          {citation.text.replace(/\s+/g, ' ').slice(0, 110)}</summary>
        <blockquote>{citation.text}</blockquote>
        <button type="button" className="chat-action-btn" onClick={() => onCite(citation)}>{en ? 'Open source' : '查看原文'}</button>
      </details>
    </li>)}</ul>
  </details>;
}
