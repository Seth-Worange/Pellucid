import { Fragment, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, SlidersHorizontal, Table2 } from 'lucide-react';
import { splitAnswerFigures, type MetricTable, type ReadingStep } from './answer-figures.ts';
import { ChatSceneView } from './ChatSceneView.tsx';
import { ChatComparisonView } from './ChatComparisonView.tsx';
import { ChatWidgetView } from './ChatWidgetView.tsx';
import { ChatLabView } from './ChatLabView.tsx';
import { ChatUiSkeleton, ChatUiView } from './ChatUiView.tsx';
import './answer-figures.css';
import { useStepDisclosure } from './step-disclosure.tsx';

type Inline = (text: string) => ReactNode;

interface Step extends ReadingStep { children?: Step[] }

function Branches({ nodes, inline }: { nodes: Step[]; inline: Inline }) {
  return <ul className="flow-branches">{nodes.map((node, index) => <li key={index}>
    <strong>{inline(node.label)}</strong>
    {node.detail && <div>{inline(node.detail)}</div>}
    {node.children?.length ? <Branches nodes={node.children} inline={inline} /> : null}
  </li>)}</ul>;
}

export function Walkthrough({ steps, inline, en, at = 'flow' }: { steps: Step[]; inline: Inline; en: boolean; at?: number | string }) {
  const disclosure = useStepDisclosure();
  return <ol className="answer-steps" aria-label={en ? 'Walkthrough' : '分步讲解'}>
    {steps.map((step, index) => {
      const heading = <><span className="step-marker" aria-hidden="true" data-step={index + 1} />
        <strong>{inline(step.label)}</strong></>;
      return <li key={index}>{step.detail || step.children?.length ? <details {...disclosure(`${at}:${index}:${step.label}`)}>
        <summary>{heading}<ChevronDown size={15} aria-hidden="true" /></summary>
        <div className="step-detail">{inline(step.detail)}
          {step.children?.length ? <Branches nodes={step.children} inline={inline} /> : null}
        </div>
      </details> : <div className="step-heading">{heading}</div>}</li>;
    })}
  </ol>;
}

function NumericTable({ table, inline, en }: { table: MetricTable; inline: Inline; en: boolean }) {
  const [sort, setSort] = useState<{ column: number; ascending: boolean }>();
  const rows = sort ? [...table.rows].sort((a, b) => (sort.ascending ? 1 : -1)
    * (a.values[sort.column]! - b.values[sort.column]!)) : table.rows;
  const scales = table.headers.slice(1).map((_, i) => {
    const numbers = rows.map(row => row.values[i]!);
    const magnitude = Math.max(...numbers.map(Math.abs)) || 1;
    const low = Math.min(0, ...numbers) / magnitude, high = Math.max(0, ...numbers) / magnitude;
    return { magnitude, low, span: high - low || 1 };
  });
  return <div className="answer-data-scroll"><table className="answer-data-table" aria-label={en ? 'Compare values' : '数值比较'}>
    <thead><tr><th scope="col">{inline(table.headers[0]!)}</th>
      {table.headers.slice(1).map((name, column) => {
        const active = sort?.column === column;
        const Icon = active ? (sort.ascending ? ArrowUp : ArrowDown) : ArrowUpDown;
        const hint = !active ? (en ? 'Sort descending' : '从大到小') : !sort.ascending
          ? (en ? 'Sort ascending' : '从小到大') : (en ? 'Restore source order' : '恢复原顺序');
        return <th key={column} scope="col" aria-sort={active ? (sort.ascending ? 'ascending' : 'descending') : undefined}>
          <button type="button" title={hint} aria-label={name + ' · ' + hint} onClick={() =>
            setSort(!active ? { column, ascending: false } : !sort.ascending ? { column, ascending: true } : undefined)}>
            {name}<Icon size={12} aria-hidden="true" /></button></th>;
      })}</tr></thead>
    <tbody>{rows.map(row => <tr key={table.rows.indexOf(row)}>
      <th scope="row">{inline(row.cells[0]!)}</th>
      {row.values.map((value, column) => {
        const { magnitude, low, span } = scales[column]!;
        const zero = -low / span * 100, point = (value / magnitude - low) / span * 100;
        return <td key={column}>{inline(row.cells[column + 1]!)}
          <span className="metric-track" aria-hidden="true"><i style={{ left: Math.min(zero, point) + '%', width: Math.abs(zero - point) + '%' }} />
            {zero > 0 && zero < 100 && <b style={{ left: zero + '%' }} />}</span>
        </td>;
      })}
    </tr>)}</tbody>
  </table></div>;
}

function SampleTrace({ table, column, selected }: { table: MetricTable; column: number; selected: number }) {
  const series = table.samples!.map(({ row, x }) => ({ x, y: table.rows[row]!.values[column]! }));
  function scale(values: number[]) {
    const magnitude = Math.max(...values.map(Math.abs)) || 1;
    const low = Math.min(...values) / magnitude, span = Math.max(...values) / magnitude - low;
    return (value: number) => span ? (value / magnitude - low) / span : .5;
  }
  const xScale = scale(series.map(p => p.x)), yScale = scale(series.map(p => p.y));
  const points = series.map(p => ({ x: 4 + 112 * xScale(p.x), y: 27 - 23 * yScale(p.y) }));
  return <svg className="sample-trace" viewBox="0 0 120 32" aria-hidden="true">
    <path d="M4 29H116" fill="none" stroke="var(--divider)" />
    <polyline points={points.map(p => p.x + ',' + p.y).join(' ')} fill="none" stroke="currentColor" strokeWidth="1.5" />
    {points.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={i === selected ? 3.5 : 1.8}
      stroke="currentColor" fill={i === selected ? 'currentColor' : 'var(--card-bg)'} />)}
  </svg>;
}

function Samples({ table, inline, en }: { table: MetricTable; inline: Inline; en: boolean }) {
  const [index, setIndex] = useState(0);
  const id = useId();
  const order = table.samples!;
  const position = Math.min(index, order.length - 1);
  const row = table.rows[order[position]!.row]!;
  return <div className="answer-samples">
    <div className="sample-axis"><label htmlFor={id}><SlidersHorizontal size={14} aria-hidden="true" />{table.headers[0]}</label>
      <strong>{inline(row.cells[0]!)}</strong></div>
    <input id={id} type="range" min={0} max={order.length - 1} step={1} value={position}
      style={{ '--sample-position': position / (order.length - 1) * 100 + '%' } as CSSProperties}
      aria-valuetext={row.cells[0]} onChange={e => setIndex(e.currentTarget.valueAsNumber)} />
    <div className="sample-ends" aria-hidden="true"><span>{inline(table.rows[order[0]!.row]!.cells[0]!.replace(/\s*\[[EW]\d+\]/g, ''))}</span>
      <span>{inline(table.rows[order.at(-1)!.row]!.cells[0]!.replace(/\s*\[[EW]\d+\]/g, ''))}</span></div>
    <dl className="sample-results" aria-live="polite">{table.headers.slice(1).map((name, i) => <div key={i}>
      <dt>{name}</dt><dd>{inline(row.cells[i + 1]!)}<SampleTrace table={table} column={i} selected={position} /></dd>
    </div>)}</dl>
    <details className="sample-source"><summary><Table2 size={13} aria-hidden="true" />{en ? 'Data table' : '查看数据表'}<ChevronDown size={13} /></summary>
      <NumericTable table={table} inline={inline} en={en} /></details>
  </div>;
}

export function renderAnswerFigures(text: string, renderProse: (markdown: string) => ReactNode,
  inline: Inline, en: boolean, streaming: boolean) {
  return splitAnswerFigures(text, streaming).map(block => {
    if (block.kind === 'prose') return <Fragment key={'text-' + block.at}>{renderProse(block.text)}</Fragment>;
    if (block.kind === 'steps') return <Walkthrough key={'steps-' + block.at} at={block.at} steps={block.steps} inline={inline} en={en} />;
    if (block.kind === 'scene') return <ChatSceneView key={'scene-' + block.at} scene={block.scene} inline={inline} en={en} />;
    if (block.kind === 'widget') return <ChatWidgetView key={'widget-' + block.at} widget={block.widget} inline={inline} />;
    if (block.kind === 'lab') return <ChatLabView key={'lab-' + block.at} lab={block.lab} inline={inline} en={en} />;
    if (block.kind === 'ui') return <ChatUiView key={'ui-' + block.at} ui={block.ui} en={en} />;
    if (block.kind === 'ui-loading') return <ChatUiSkeleton key={'ui-load-' + block.at} en={en} />;
    if (block.kind === 'comparison') return <ChatComparisonView key={'compare-' + block.at} comparison={block.comparison} inline={inline} />;
    return <div key={'data-' + block.at} className="answer-data">{block.table.samples
      ? <Samples table={block.table} inline={inline} en={en} />
      : <NumericTable table={block.table} inline={inline} en={en} />}</div>;
  });
}
