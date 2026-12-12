export interface ChatScene {
  title: string;
  columns?: 2 | 3 | 4;
  nodes: string[];
  states: Array<{ label: string; active: number[]; detail: string }>;
}

export function parseChatScene(language: string, code: string): ChatScene | undefined {
  if (language.trim().toLowerCase() !== 'reading-scene' || code.length > 10_000) return;
  let data: unknown;
  try { data = JSON.parse(code); } catch { return; }
  if (!data || typeof data !== 'object') return;
  const { title, columns, nodes, states } = data as Record<string, unknown>;
  const text = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value.length <= max && !!value.trim();
  if (columns !== undefined && columns !== 2 && columns !== 3 && columns !== 4) return;
  if (!text(title, 96) || !Array.isArray(nodes) || nodes.length < 2 || nodes.length > (columns ? 24 : 6)
    || !nodes.every(node => text(node, 64)) || !Array.isArray(states) || states.length < 2 || states.length > 8) return;
  const names = nodes.map(node => node.trim());
  if (new Set(names).size !== names.length) return;
  const parsed: ChatScene['states'] = [];
  for (const state of states) {
    if (!state || !text(state.label, 64) || !text(state.detail, 800) || !Array.isArray(state.active)
      || !state.active.length || state.active.length > names.length
      || !state.active.every((i: unknown) => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < names.length)
      || new Set(state.active).size !== state.active.length) return;
    const label = state.label.trim();
    if (parsed.some(item => item.label === label)) return;
    parsed.push({ label, active: state.active, detail: state.detail.trim() });
  }
  return { title: title.trim(), ...(columns && { columns }), nodes: names, states: parsed };
}
