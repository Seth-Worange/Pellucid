import type { Citation } from './protocol.ts';
import { noteSourceLink } from './note-links.ts';
import { hasTablePipe, mapOutsideFences } from './markdown-utils.ts';

export const researchModes = ['ask', 'compare', 'review'] as const;
export type ResearchMode = typeof researchModes[number];
export const researchLimit = 32;
export type ResearchEvidence = { citations: Citation[]; skipped: string[] };

// Preserve the displayed evidence numbers. Never manufacture a link for an ID
// that the model invented, and don't rewrite examples inside fenced code.
export function researchMarkdown(answer: string, citations: Citation[], english: boolean) {
  const byId = new Map(citations.map(item => [item.id, item]));
  const numbers = new Set<string>();
  const body = mapOutsideFences(answer, prose => prose.split('\n').map(line => {
    // Table cells are edited as plain text. Keep their short numbers, with
    // destinations available in the source list below the table.
    const table = hasTablePipe(line);
    return line.replace(/(\x60+)[^\x60]*?\1|(?<![!\\\[])\[(E\d+)\](?![\](]|\[(?!E\d+\]))/g,
      (match: string, _ticks?: string, id?: string) => {
        const source = id && byId.get(id)?.sourceId;
        if (!id || !source) return match;
        numbers.add(id);
        return table ? match : noteSourceLink(source, id);
      });
  }).join('\n'));
  const seen = new Set<string>();
  const refs = citations.filter(c => {
    if (!c.sourceId) return false;
    if (numbers.size) return numbers.has(c.id);
    if (seen.has(c.sourceId)) return false;
    seen.add(c.sourceId);
    return true;
  });
  if (!refs.length) return body.trim();
  const heading = english ? 'Sources' : '参考资料';
  const lines = refs.map(c =>{
    const page = c.anchor?.page;
    return '- '+c.id+' · '+noteSourceLink(c.sourceId!,c.title || c.id)+(page?' · p. '+page:'');
  });
  return body.trim()+'\n\n## '+heading+'\n\n'+lines.join('\n');
}
