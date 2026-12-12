import { useId, useState, type ReactNode } from 'react';
import { Columns2 } from 'lucide-react';
import type { ChatComparison } from './chat-comparison.ts';
import './chat-flow.css';

export function ChatComparisonView({ comparison, inline }: {
  comparison: ChatComparison;
  inline: (text: string) => ReactNode;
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
        <dt>{option}</dt><dd>{inline(row.values[index]!)}</dd>
      </div>)}
    </dl>
  </figure>;
}
