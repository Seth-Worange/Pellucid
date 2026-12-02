import { useState } from 'react';
import { ArrowDown, Check, Code2, Copy, GitBranch } from 'lucide-react';
import type { FlowNode } from './chat-flow.ts';
import './chat-flow.css';

function Step({ node }: { node: FlowNode }) {
  return <div className="flow-step"><strong>{node.label}</strong>
    {node.detail && <span className="flow-detail">{node.detail}</span>}
    {node.children.length > 0 && <ul className="flow-branches">{node.children.map((child, i) =>
      <li key={i}><Step node={child} /></li>)}</ul>}
  </div>;
}

export function ChatFlowView({ stages, code, en }: { stages: FlowNode[]; code: string; en?: boolean }) {
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const sourceLabel = en ? 'Show original text' : '查看原文';
  const copyLabel = en ? 'Copy original text' : '复制原文';
  return <figure className="chat-flow">
    <figcaption><GitBranch size={14} aria-hidden="true" /><span>{en ? 'Process' : '流程图'}</span>
      <button type="button" aria-label={sourceLabel} title={sourceLabel} aria-pressed={source} onClick={() => setSource(!source)}><Code2 size={14} /></button>
      <button type="button" aria-label={copyLabel} title={copyLabel} onBlur={() => setCopied(false)}
        onClick={() => navigator.clipboard.writeText(code).then(() => setCopied(true)).catch(() => setSource(true))}>
        {copied ? <Check size={14} /> : <Copy size={14} />}</button>
    </figcaption>
    {source ? <pre>{code}</pre> : <ol className="flow-stages">{stages.map((stage, i) => <li key={i}>
      {i > 0 && <ArrowDown className="flow-connector" size={15} aria-hidden="true" />}<Step node={stage} />
    </li>)}</ol>}
  </figure>;
}
