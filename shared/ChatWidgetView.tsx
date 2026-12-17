import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import type { ChatWidget, Scalar, WidgetNode } from './chat-widget.ts';
import { widgetValue } from './chat-widget.ts';
import './chat-widget.css';

type Values = Record<string, Scalar>;
const format = (value: Scalar, digits = 3) => typeof value === 'number'
  ? Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value) : '—'
  : String(value);

function Plot({ node, values, move }: {
  node: Extract<WidgetNode, { type: 'plot' }>; values: Values; move: (values: Record<string, number>) => void;
}) {
  const clip = useId();
  const [x0, x1, y0, y1] = node.bounds;
  const W = 400, H = 208, left = 36, right = 380, top = 14, bottom = 176;
  const px = (x: number) => left + (x - x0) / (x1 - x0) * (right - left);
  const py = (y: number) => bottom - (y - y0) / (y1 - y0) * (bottom - top);
  const n = (expr: Parameters<typeof widgetValue>[0]) => {
    const result = widgetValue(expr, values);
    return typeof result === 'number' ? result : NaN;
  };
  return <figure className="widget-plot">
    <figcaption>{node.label}</figcaption>
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={node.label}>
      <defs><clipPath id={clip}><rect x={left} y={top} width={right - left} height={bottom - top} /></clipPath></defs>
      {node.axes && [0, 1, 2, 3, 4].map(tick => {
        const x = x0 + (x1 - x0) * tick / 4, y = y0 + (y1 - y0) * tick / 4;
        return <g className="widget-axis" key={tick}>
          <path d={`M${left},${py(y)}H${right} M${px(x)},${top}V${bottom}`} />
          <text x={px(x)} y={bottom + 16} textAnchor="middle">{format(x, 2)}</text>
          <text x={left - 6} y={py(y) + 4} textAnchor="end">{format(y, 2)}</text>
        </g>;
      })}
      <g clipPath={`url(#${clip})`}>
        {node.marks.map((mark, i) => {
          if (mark.when !== undefined && !widgetValue(mark.when, values)) return null;
          const tone = mark.tone ?? 'accent';
          if (mark.type === 'curve') {
            let d = '', penDown = false;
            for (let step = 0; step <= 96; step++) {
              const x = x0 + (x1 - x0) * step / 96;
              const y = widgetValue(mark.y, { ...values, x });
              if (typeof y !== 'number' || !Number.isFinite(y) || Math.abs(py(y)) > 25_000) { penDown = false; continue; }
              d += `${penDown ? 'L' : 'M'}${px(x).toFixed(2)},${py(y).toFixed(2)} `;
              penDown = true;
            }
            return <path key={i} data-tone={tone} className="widget-stroke" d={d} />;
          }
          const x = px(n(mark.x)), y = py(n(mark.y));
          if (![x, y].every(value => Number.isFinite(value) && Math.abs(value) < 25_000)) return null;
          if (mark.type === 'label') return <text key={i} data-tone={tone} className="widget-mark-label"
            x={x} y={y}>{format(widgetValue(mark.text, values))}</text>;
          if (mark.type === 'circle') {
            const r = n(mark.r);
            const drag = mark.drag;
            return Number.isFinite(r) && r > 0 && r <= 300 ? <g key={i} data-tone={tone}>
              {drag && <circle className="widget-point-halo" cx={x} cy={y} r={r + 5} aria-hidden="true" />}
              <circle className="widget-point" data-tone={tone}
                cx={x} cy={y} r={r} data-draggable={Boolean(drag)}
                onPointerDown={drag && (e => { if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId); })}
                onPointerMove={drag && (e => {
                  if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                  const svg = e.currentTarget.ownerSVGElement;
                  const matrix = svg?.getScreenCTM();
                  if (!matrix) return;
                  const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
                  move({
                    ...(drag.x ? { [drag.x]: x0 + (point.x - left) / (right - left) * (x1 - x0) } : {}),
                    ...(drag.y ? { [drag.y]: y0 + (bottom - point.y) / (bottom - top) * (y1 - y0) } : {}),
                  });
                })} />
            </g> : null;
          }
          const x2 = px(n(mark.x2)), y2 = py(n(mark.y2));
          if (![x2, y2].every(value => Number.isFinite(value) && Math.abs(value) < 25_000)) return null;
          if (mark.type === 'line') return <line key={i} data-tone={tone} className="widget-stroke" x1={x} x2={x2} y1={y} y2={y2} />;
          return <rect key={i} data-tone={tone} className="widget-shape" x={Math.min(x, x2)} y={Math.min(y, y2)}
            width={Math.abs(x - x2)} height={Math.abs(y - y2)} rx="3" />;
        })}
      </g>
      {node.axes && <text className="widget-axis-title" x={W - 15} y={H - 1} textAnchor="end">{node.axes[0]}</text>}
      {node.axes && <text className="widget-axis-title" x={left + 5} y={top + 13}>{node.axes[1]}</text>}
    </svg>
  </figure>;
}

export function ChatWidgetView({ widget, inline }: { widget: ChatWidget; inline: (text: string) => ReactNode }) {
  const id = useId();
  const [edits, setEdits] = useState<Values>({});
  const values = Object.assign(Object.create(null) as Values, Object.fromEntries(widget.inputs.map(f => [f.id, f.initial])), edits);
  const commit = (field: string, value: Scalar) => setEdits(previous => ({ ...previous, [field]: value }));
  const move = (position: Record<string, number>) => {
    setEdits(previous => {
      const next = { ...previous };
      for (const field of widget.inputs) {
        if (field.type !== 'range' || !Number.isFinite(position[field.id])) continue;
        const snapped = field.min + Math.round((position[field.id]! - field.min) / field.step) * field.step;
        next[field.id] = Number(Math.max(field.min, Math.min(field.max, snapped)).toPrecision(12));
      }
      return next;
    });
  };
  const references = (text: string) => text.split(/(\[[EW]\d+\])/g).map((part, i) =>
    /^\[[EW]\d+\]$/.test(part) ? <span key={i}>{inline(part)}</span> : part);
  function render(node: WidgetNode, i: number): ReactNode {
    if (node.when !== undefined && !widgetValue(node.when, values)) return null;
    switch (node.type) {
      case 'group': return <div key={i} className="widget-group" data-columns={node.columns}>{node.items.map(render)}</div>;
      case 'plot': return <Plot key={i} node={node} values={values} move={move} />;
      case 'text': return <div key={i} className="widget-text">{references(format(widgetValue(node.value, values)))}</div>;
      case 'value': return <div key={i} className="widget-value"><div>{node.label}</div>
        <output>{format(widgetValue(node.value, values), node.digits)}{node.unit && <small>{node.unit}</small>}</output></div>;
      case 'controls': return <div key={i} className="widget-controls">{node.ids.map(field => {
        const f = widget.inputs.find(x => x.id === field)!;
        const value = values[field]!;
        if (f.type === 'select' && f.options.length <= 4 && f.options.every(o => o.label.length <= 18)) {
          return <div key={field} className="widget-field" role="group" aria-label={f.label}>
            <span>{f.label}</span>
            <div className="widget-choices">{f.options.map((o, j) =>
              <button key={j} type="button" aria-pressed={o.value === value} onClick={() => commit(field, o.value)}>
                {o.label}
              </button>)}</div>
          </div>;
        }
        return <label key={field} className="widget-field">
          <span>{f.label}{f.type === 'range' && <span className="widget-control-value">{format(value)}{f.unit && ' ' + f.unit}</span>}</span>
          {f.type === 'range' ? <input type="range" value={Number(value)} min={f.min} max={f.max} step={f.step}
            style={{ '--range-progress': `${Math.max(0, Math.min(100, (Number(value) - f.min) / (f.max - f.min) * 100))}%` } as CSSProperties}
            aria-valuetext={format(value) + (f.unit ? ' ' + f.unit : '')} onChange={e => commit(field, e.currentTarget.valueAsNumber)} />
            : f.type === 'text' ? <input type="text" value={String(value)} maxLength={160}
              onChange={e => commit(field, e.currentTarget.value)} />
              : <select value={f.options.findIndex(o => o.value === value)}
                onChange={e => commit(field, f.options[Number(e.currentTarget.value)]!.value)}>
                {f.options.map((o, j) => <option key={j} value={j}>{o.label}</option>)}
              </select>}
        </label>;
      })}</div>;
    }
  }
  return <figure className="chat-widget" aria-labelledby={id}>
    <figcaption id={id}>{widget.title}</figcaption>
    <div className="widget-body">{widget.body.map(render)}</div>
  </figure>;
}
