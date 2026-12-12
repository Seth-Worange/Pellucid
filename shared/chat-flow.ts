export interface FlowNode { label: string; detail: string; children: FlowNode[] }

export function parseChatFlow(language: string, code: string): FlowNode[] | undefined {
  if (!['reading-flow', 'text', 'plaintext', ''].includes(language.toLowerCase()) || code.length > 4000) return;
  const lines = code.trim().split(/\r?\n/);
  const node = (text: string): FlowNode => {
    const parts = /^(.{1,80}?)(?:：\s*|:\s+)(\S.*)$/u.exec(text);
    return { label: parts?.[1] ?? text, detail: parts?.[2] ?? '', children: [] };
  };
  if (language.toLowerCase() === 'reading-flow') {
    const labels = lines.map(line => line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim());
    if (labels.length >= 2 && labels.length <= 8 && labels.every(label => label && label.length <= 180)) return labels.map(node);
    return;
  }
  if (lines.length > 48 || !lines.some(line => /^[\s│]*(?:▼|↓)\s*$/.test(line))) return;
  const first = lines.shift()?.trim();
  if (!first || first.length > 120 || /^[├└│]/.test(first)) return;
  const stages = [node(first)];
  let branch: { indent: number; item: FlowNode }[] = [];
  let last = stages[0]!;
  let advance = false;
  for (const raw of lines) {
    const text = raw.replace(/^[\s│]+/, '').trim();
    if (!text) continue;
    if (text === '▼' || text === '↓') { if (advance) return; advance = true; continue; }
    if (text.length > 180) return;
    const fork = /^([\s│]*)[├└]─+\s*(.+)$/.exec(raw);
    if (fork && !advance) {
      const indent = fork[1]!.length;
      while (branch.length && branch[branch.length - 1]!.indent >= indent) branch.pop();
      if (branch.length > 3) return;
      const parent = branch.at(-1)?.item ?? stages[stages.length - 1]!;
      last = node(fork[2]!.trim());
      parent.children.push(last);
      branch.push({ indent, item: last });
    } else if (advance && !fork) {
      last = node(text);
      stages.push(last);
      branch = [];
      advance = false;
    } else if (!advance && !/^[├└▼↓]/.test(text)) {
      last.detail += (last.detail ? '\n' : '') + text;
    } else return;
  }
  return !advance && stages.length >= 2 ? stages : undefined;
}
