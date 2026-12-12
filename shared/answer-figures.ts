import { parseChatScene, type ChatScene } from './chat-scene.ts';
import { parseChatComparison, type ChatComparison } from './chat-comparison.ts';
import { readChatWidget, type ChatWidget } from './chat-widget.ts';
import { readChatLab, type ChatLab } from './chat-lab.ts';
import { readChatUi, type ChatUi } from './chat-ui.ts';

export interface ReadingStep { label: string; detail: string }
interface Quantity { value: number; unit: string }
export interface MetricRow { cells: string[]; values: number[] }
export interface MetricTable { headers: string[]; rows: MetricRow[]; samples?: Array<{ row: number; x: number }> }

type AnswerBlock =
  | { at: number; kind: 'prose'; text: string }
  | { at: number; kind: 'steps'; steps: ReadingStep[] }
  | { at: number; kind: 'scene'; scene: ChatScene }
  | { at: number; kind: 'widget'; widget: ChatWidget }
  | { at: number; kind: 'lab'; lab: ChatLab }
  | { at: number; kind: 'ui'; ui: ChatUi }
  | { at: number; kind: 'ui-loading' }
  | { at: number; kind: 'comparison'; comparison: ChatComparison }
  | { at: number; kind: 'metrics'; table: MetricTable };

function quantity(cell: string): Quantity | undefined {
  const text = cell.replace(/(?:\s*\[[EW]\d+\])+\s*$/, '').replace(/^\*\*(.+)\*\*$/, '$1').trim();
  const match = /^([+−-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(%|‰|[a-zA-Zµμ°]+(?:\/[a-zA-Z]+)?|次|个|人|倍|元|万元|亿元|毫秒|秒|分钟|小时|天|米|厘米|毫米)?$/i.exec(text);
  if (!match) return;
  const value = Number(match[1]!.replace('−', '-'));
  if (Number.isFinite(value)) return { value, unit: match[2] ?? '' };
}

const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(value => value.trim());

function metrics(headers: string[], body: string[][]): MetricTable | undefined {
  if (headers.length < 2 || headers.length > 4 || headers.some(h => !h || h.length > 64)
    || body.length < 2 || body.length > 12) return;
  const rows: MetricRow[] = [];
  const units: string[] = [];
  for (const row of body) {
    if (row.length !== headers.length || !row[0] || row[0].length > 100) return;
    const values: number[] = [];
    for (let i = 1; i < row.length; i++) {
      const entry = quantity(row[i]!);
      if (!entry || (units[i] !== undefined && units[i] !== entry.unit)) return;
      units[i] = entry.unit;
      values.push(entry.value);
    }
    rows.push({ cells: row, values });
  }
  const axis = rows.map(row => quantity(row.cells[0]!));
  if (axis.every(x => x !== undefined && x.unit === axis[0]?.unit)) {
    const samples = axis.map((point, row) => ({ row, x: point!.value })).sort((a, b) => a.x - b.x);
    if (new Set(samples.map(point => point.x)).size === rows.length) return { headers, rows, samples };
  }
  return { headers, rows };
}

/** Recognise ordinary Markdown only when every row or step can be represented intact. */
export function splitAnswerFigures(markdown: string, streaming = false): AnswerBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: AnswerBlock[] = [];
  let start = 0;
  const prose = (end: number) => {
    if (end > start) blocks.push({ kind: 'prose', at: start, text: lines.slice(start, end).join('\n') });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const delimiter = fence[1]!;
      const close = new RegExp('^ {0,3}' + delimiter[0] + '{' + delimiter.length + ',}\\s*$');
      const opening = i;
      while (++i < lines.length && !close.test(lines[i]!)) { /* keep fenced examples verbatim */ }
      const language = fence[2]!.trim().toLowerCase();
      if (streaming && i === lines.length && /^reading-(?:compare|flow|scene|widget|lab|ui)$/.test(language)) {
        prose(opening);
        if (language === 'reading-ui') blocks.push({ kind: 'ui-loading', at: opening });
        return blocks;
      }
      if (language === 'reading-ui' && i < lines.length) {
        const result = readChatUi(lines.slice(opening + 1, i).join('\n'));
        prose(opening);
        if ('ui' in result) blocks.push({ kind: 'ui', at: opening, ui: result.ui });
        start = i + 1;
      }
      if (language === 'reading-lab' && i < lines.length) {
        const result = readChatLab(lines.slice(opening + 1, i).join('\n'));
        prose(opening);
        if ('lab' in result) blocks.push({ kind: 'lab', at: opening, lab: result.lab });
        start = i + 1;
      }
      if (language === 'reading-widget' && i < lines.length) {
        const result = readChatWidget(lines.slice(opening + 1, i).join('\n'));
        prose(opening);
        if ('widget' in result) blocks.push({ kind: 'widget', at: opening, widget: result.widget });
        start = i + 1;
      }
      if ((language === 'reading-scene' || language === 'reading-compare') && i < lines.length) {
        const code = lines.slice(opening + 1, i).join('\n');
        const scene = parseChatScene(language, code);
        const comparison = parseChatComparison(language, code);
        if (scene || comparison) {
          prose(opening);
          blocks.push(scene ? { kind: 'scene', at: opening, scene }
            : { kind: 'comparison', at: opening, comparison: comparison! });
          start = i + 1;
        }
      }
      continue;
    }
    if (line.trimStart().startsWith('$$')) {
      if (!line.trim().slice(2).endsWith('$$')) {
        while (++i < lines.length && !lines[i]!.trimEnd().endsWith('$$')) { /* skip display math */ }
      }
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) continue;
    let end = i;
    let block: AnswerBlock | undefined;
    if (/^ {0,3}1[.)]\s+\*\*/.test(line)) {
      const steps: ReadingStep[] = [];
      while (end < lines.length) {
        const item = /^ {0,3}(\d+)[.)]\s+\*\*([^*\n]{1,64})\*\*(.*)$/.exec(lines[end]!);
        if (!item || (Number(item[1]) !== steps.length + 1 && Number(item[1]) !== 1)) break;
        const label = item[2]!.replace(/[：:]$/, '').trim(), detail = item[3]!.trim().replace(/^(?:[：:]\s*|[—–-]\s+)/, '');
        if (!label || !detail || detail.length > 600 || steps.length === 8) break;
        steps.push({ label, detail });
        end++;
        if (!lines[end]?.trim() && /^ {0,3}\d+[.)]\s/.test(lines[end + 1] ?? '')) end++;
      }
      const next = lines[end] ?? '';
      if (steps.length >= 2 && !/^\s*(?:\d+[.)]|[-*])\s/.test(next) && !/^\s+\S/.test(next))
        block = { kind: 'steps', at: i, steps };
    } else if (line.includes('|') && lines[i + 1]?.includes('|')) {
      const separator = cells(lines[i + 1]!);
      const headers = cells(line);
      if (separator.length !== headers.length || !separator.every(s => /^:?-{3,}:?$/.test(s))) continue;
      end = i + 2;
      while (end < lines.length && end - i <= 14 && lines[end]!.includes('|')) end++;
      if (end - i > 14 || lines.slice(i, end).some(s => /\\\||`[^\n]*\|[^`]*`/.test(s))) continue;
      const table = metrics(headers, lines.slice(i + 2, end).map(cells));
      if (table) block = { kind: 'metrics', at: i, table };
    }
    if (!block || (streaming && (end >= lines.length || (end === lines.length - 1 && !lines[end])))) continue;
    prose(i);
    blocks.push(block);
    start = end;
    i = end - 1;
  }
  prose(lines.length);
  return blocks;
}
