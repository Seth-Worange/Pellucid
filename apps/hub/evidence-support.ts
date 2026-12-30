import { isModifier, isShortWord } from './passage-ranking.ts';

// A single, local hop. Only the strongest direct hits may propose a link.
// Nothing here opens a URL, expands permissions, or recursively follows links.
type Passage = { text: string; page?: number };
type Support = { index: number; reason: 'reference' | 'continuation' | 'coverage' };
const MAX_SEEDS = 2;
const MAX_LINKS = 8;
export const MAX_CANDIDATES = 512;
export const SUPPORT_LIMIT = 2;

const normalize = (s: string) => s.toLowerCase().replace(/\s+/g,' ').trim();
const word = (s: string | undefined) => !!s && /[a-z0-9]/.test(s);
function contains(text: string, key: string) {
  for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key,i+1)) {
    if ((!word(key[0]) || !word(text[i-1])) && (!word(key.at(-1)) || !word(text[i+key.length]))) return true;
  }
  return false;
}

function heading(text: string) {
  const first = text.slice(0,110).split('\n',1)[0]!.replace(/^#{1,6}\s+/, '').trim();
  if (first.length < 3 || first.length > 90 || /[。！？.!?,，;；:]$/.test(first)) return '';
  return normalize(first);
}

// A quoted name or identifier can bridge two passages even if the second
// shares no words with the question. Keep long ordinary phrases out of FTS.
export function referenceKeys(text: string, query: string) {
  const keys = new Set<string>();
  const pattern = /[「《“"\x60]([^」》”"\x60\n]{3,50})[」》”"\x60]|(?<![a-zA-Z0-9])[A-Za-z]{1,12}[-_]?[\d]{1,8}(?:[-_.][A-Za-z0-9]+)*(?![a-zA-Z0-9])/gu;
  const original = normalize(query);
  for (const m of text.slice(0,1100).matchAll(pattern)) {
    const key = normalize(m[1] ?? m[0]);
    if (key.length > 50 || [...key].length < 3 || !/\p{L}/u.test(key) || /\p{Cc}/u.test(key) || contains(original,key)) continue;
    keys.add(key);
    if (keys.size === MAX_LINKS) break;
  }
  return [...keys];
}

export function supportingPassages(
  chunks: readonly Passage[], direct: readonly number[], scores: Float64Array,
  terms: readonly string[], query: string, ordered: boolean,
): Support[] {
  if (!direct.length || chunks.length > MAX_CANDIDATES || direct.length >= chunks.length) return [];
  const keywords = terms.filter(t => !isShortWord(t) && !isModifier(t) && t.length >= 2);
  if (!keywords.length) return [];
  const selected = new Set(direct);
  const known = new Set(direct.map(i => normalize(chunks[i]!.text)));
  const original = normalize(query);
  const seeds = direct.slice(0,MAX_SEEDS).filter(i => {
    const text = normalize(chunks[i]!.text);
    const matches = keywords.filter(t => text.includes(t));
    return matches.length >= 2 || matches.some(t => t.length >= 4 || /\p{Script=Han}/u.test(t));
  });
  if (!seeds.length) return [];

  const delivered = [...known];
  const missing = keywords.filter(t => !delivered.some(text => text.includes(t)));
  const proposals: Array<Support & {priority:number}> = [];
  const labels = chunks.map(c => heading(c.text));
  const candidates = chunks.map(c => normalize(c.text));
  for (const seed of seeds) {
    const text = candidates[seed]!;
    const keys = referenceKeys(chunks[seed]!.text,query);
    const linked = new Set<number>();
    for (const key of keys) {
      // A common label does not tell us which passage to read.
      const targets: number[] = [];
      for (let i=0; i<candidates.length && targets.length <= 2; i++) {
        if (i !== seed && contains(candidates[i]!,key)) targets.push(i);
      }
      if (targets.length <= 2) for (const i of targets) linked.add(i);
    }
    for (let i=0; i<chunks.length; i++) {
      if (selected.has(i) || known.has(candidates[i]!)) continue;
      const title = labels[i]!;
      const target = candidates[i]!;
      const novel = missing.some(t => target.includes(t));
      const titleLink = title.length >= 4 && !contains(original,title) && contains(text,title)
        && (title.includes(' ') || /\p{Script=Han}|\d/u.test(title) || title.length >= 6)
        && !text.startsWith(title) && target.length > title.length;
      const next = ordered && i === seed+1 && (chunks[seed]!.page === undefined
        ? chunks[i]!.page === undefined : Math.abs((chunks[i]!.page ?? -2)-chunks[seed]!.page!) <= 1);
      const boost = (scores[i] ?? 0) / (scores[direct[0]!] || 1);
      if (linked.has(i) || titleLink) {
        proposals.push({index:i, reason:'reference', priority:3 + Number(novel) + boost});
      } else if (next && labels[seed] && text.replace(/^#{1,6}\s+/,'') === labels[seed]
        && target.length > text.length && !/^#{1,6}\s/.test(target)) {
        proposals.push({index:i, reason:'continuation', priority:2 + boost});
      } else if (novel && boost > 0) {
        const shared = keywords.filter(t => contains(text,t) && contains(target,t));
        if (shared.length >= 2 || shared.some(t => /\d/.test(t) || (t.length >= 3 && /\p{Script=Han}/u.test(t)))) {
          proposals.push({index:i, reason:'coverage', priority:1 + boost});
        }
      }
    }
  }
  const result: Support[] = [];
  for (const {index,reason} of proposals.sort((a,b)=>b.priority-a.priority || a.index-b.index)) {
    const candidate = candidates[index]!;
    if (known.has(candidate)) continue;
    if (reason === 'coverage' && !missing.some(t => contains(candidate,t) && !result.some(r=>contains(candidates[r.index]!,t)))) continue;
    known.add(candidates[index]!);
    result.push({index,reason});
    if (result.length === SUPPORT_LIMIT) break;
  }
  return result;
}
