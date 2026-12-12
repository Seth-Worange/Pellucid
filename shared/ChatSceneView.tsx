import { useId, useState, type ReactNode } from 'react';
import type { ChatScene } from './chat-scene.ts';
import './chat-scene.css';

export function ChatSceneView({ scene, inline, en = false }: {
  scene: ChatScene; inline: (text: string) => ReactNode; en?: boolean;
}) {
  const id = useId();
  const [selection, select] = useState(0);
  const index = Math.min(selection, scene.states.length - 1);
  const state = scene.states[index]!;
  const origin = (index + .5) * 100 / scene.states.length;
  return <figure className="chat-flow chat-scene" data-layout={scene.columns ? 'grid' : 'links'} aria-labelledby={id + '-title'}>
    <figcaption id={id + '-title'}>{scene.title}</figcaption>
    <div className="scene-map">
      <div className="scene-states" role="radiogroup" aria-label={en ? 'Diagram state' : '选择图解状态'}>
        {scene.states.map((item, i) => <label key={item.label} className="scene-state" data-selected={index === i}>
          <input type="radio" name={id} id={id + '-state-' + i} checked={i === index}
            aria-controls={id + '-nodes ' + id + '-panel-' + i}
            onChange={() => select(i)} /><span>{item.label}</span>
        </label>)}
      </div>
      {!scene.columns && <svg className="scene-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {state.active.map(node => {
          const target = (node + .5) * 100 / scene.nodes.length;
          return <path key={node} d={`M 0 ${origin} C 48 ${origin}, 52 ${target}, 100 ${target}`}
            vectorEffect="non-scaling-stroke" />;
        })}
      </svg>}
      <ul id={id + '-nodes'} className="scene-nodes" aria-label={en ? 'Diagram nodes' : '图解节点'}
        style={scene.columns ? { gridTemplateColumns: `repeat(${scene.columns}, minmax(0, 1fr))` } : undefined}>
        {scene.nodes.map((label, i) => <li key={label} className="scene-node" data-active={state.active.includes(i)}
          aria-label={state.active.includes(i) ? label + (en ? ' (active)' : '（已激活）') : label}>
          <span>{label}</span>
        </li>)}
      </ul>
    </div>
    <div className="scene-detail" aria-live="polite" aria-atomic="true">
      {scene.states.map((item, i) => <div key={item.label} role="region" id={id + '-panel-' + i}
        data-scene-panel={i} aria-labelledby={id + '-state-' + i} hidden={index !== i}>{inline(item.detail)}</div>)}
    </div>
  </figure>;
}
