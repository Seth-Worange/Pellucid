import { useId, useState } from 'react';
import { Columns2 } from 'lucide-react';
import type { ChatComparison } from './chat-comparison.ts';
import type { Citation } from './protocol.ts';
import './chat-flow.css';

export function ChatComparisonView({ comparison, citations, onCite, en }: {
  comparison: ChatComparison;
  citations?: Citation[];
  onCite?: (citation: Citation) => void;
  en?: boolean;
}) {
  const titleId = useId();
  const resultId = useId();
  const [criterion, setCriterion] = useState(comparison.criteria[0]!.label);
  const row = comparison.criteria.find(item => item.label === criterion) ?? comparison.criteria[0]!;
  return <figure className="chat-flow chat-comparison" aria-labelledby={titleId}>
    <figcaption id={titleId}><Columns2 size={14} aria-hidden="true" /><strong>{comparison.title}</strong></figcaption>
    {comparison.criteria.length > 1 && <div className="compare-criteria">
      {comparison.criteria.map(item => <button key={item.label} type="button" aria-pressed={item.label === row.label}
        aria-controls={resultId} onClick={() => setCriterion(item.label)}>{item.label}</button>)}
    </div>}
    <dl className="compare-values" id={resultId} aria-label={row.label} aria-live="polite">
      {comparison.options.map((option, index) => <div key={option}>
        <dt>{option}</dt><dd>{row.values[index]!.split(/(\[[EW]\d+\])/).map((part, offset) => {
          const citation = part.startsWith('[') && citations?.find(item => item.id === part.slice(1, -1));
          return citation && onCite ? <button type="button" key={offset} className="reference" onClick={() => onCite(citation)}
            aria-label={en ? `View citation ${citation.id}` : `查看引用 ${citation.id}`}>{citation.id}</button> : part;
        })}</dd>
      </div>)}
    </dl>
  </figure>;
}
