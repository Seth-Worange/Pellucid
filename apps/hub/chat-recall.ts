import { CHAT_EXCERPT, clipHistoryText, EXCHANGE_OVERHEAD, type Exchange } from '../../shared/history-window.ts';
import type { ContextPreview } from '../../shared/protocol.ts';
import { queryTerms, stopWords } from './evidence-text.ts';
import { createPassageIndex, isModifier, isShortWord, topIndices } from './passage-ranking.ts';
import { mapReferences } from './answer-references.ts';

// Bounded local search, independent of the provider's context window. Never
// rank image data, revisions, citations or the contents of another session.
const SCAN_CHARS = 96_000;
const generic = new Set(['解释','讲解','一下','部分','之前','刚才','上面','前面','继续','回答','问题','内容','总结','我们','那个',
  'explain','please','again','earlier','previous','continue','answer','question','more','tell','remember','about','said']);
type Memory = NonNullable<ContextPreview['earlierExcerpts']>;

function around(text: string, terms: string[], width: number) {
  if (text.length <= width) return text;
  const lower = text.toLowerCase();
  const hit = terms.map(t => lower.indexOf(t)).find(i => i >= 0) ?? 0;
  const start = Math.min(text.length - width + 2, Math.max(0, hit - Math.floor(width / 3)));
  return (start ? '…' : '') + clipHistoryText(text.slice(start), width - 2).replace(/^[\uDC00-\uDFFF]/, '') + '…';
}

// Keep hits distinct from chat messages. An old assistant reply can help
// disambiguate a question, but cannot authorize an action or rebind an E/W ID.
export function recallHistory(question: string, earlier: Iterable<Exchange>, recent: Exchange[], budget: number) {
  const excerpts: Memory = [];
  let used = 0;
  const terms = queryTerms(question, false).filter(t =>
    !isModifier(t) && !stopWords.has(t) && !generic.has(t) && !isShortWord(t) && !/^\d+$/.test(t));
  if (!terms.length || budget < 192) return { excerpts, used };
  // A two-character Chinese word can be a whole topic. Only recall it as
  // the sole query key when it is distinctive and the user used it before.
  const compact = terms.length === 1 && /^\p{Script=Han}{2}$/u.test(terms[0]!) ? terms[0] : undefined;
  if (compact && recent.some(t => t.question.includes(compact))) return { excerpts, used };
  const pool: Memory = [];
  let left = SCAN_CHARS;
  for (const turn of earlier) {
    const question = clipHistoryText(turn.question, CHAT_EXCERPT.question);
    const answer = clipHistoryText(turn.answer, CHAT_EXCERPT.answer);
    left -= question.length + answer.length + EXCHANGE_OVERHEAD;
    if (left < 0) break;
    const q = mapReferences(question, () => undefined).trim();
    const a = mapReferences(answer, () => undefined).trim();
    pool.push({ question: q, answer: a, turnsBack: recent.length + pool.length + 1 });
  }
  if (!pool.length) return { excerpts, used };
  const docs = pool.map(t => (t.question + '\n' + t.answer).toLowerCase());
  if (compact && docs.filter(text => text.includes(compact)).length > Math.max(1, pool.length / 8))
    return { excerpts, used };
  const scores = createPassageIndex(docs, 'corpus')(terms, question);
  const userKey = (q: string) => {
    const lower = q.slice(0,CHAT_EXCERPT.question).toLowerCase();
    return terms.filter(t => lower.includes(t)).join('\n');
  };
  const covered = new Set(recent.map(t => userKey(t.question)));
  for (const [i, text] of docs.entries()) {
    if (!scores[i]) continue;
    const hits = terms.filter(t => text.includes(t));
    // Reduce weak overlaps. Prefer the newest user statement about the
    // same keys, including corrections already present in the recent tail.
    const key = userKey(pool[i]!.question);
    const weak = compact ? !key || !queryTerms(pool[i]!.question, false).includes(compact)
      : hits.length === 1 && (hits[0]!.length < 3 || (terms.length > 2 && !key));
    if (!hits.length || weak) {
      scores[i] = 0;
      continue;
    }
    if (key && covered.has(key)) scores[i] = 0;
    else scores[i] = scores[i]! * (key ? 1.5 : 1) / (1 + Math.log1p(i) * 0.12);
    if (key) covered.add(key);
  }
  for (const i of topIndices(scores, 2)) {
    const turn = pool[i]!;
    const room = budget - used - EXCHANGE_OVERHEAD;
    if (room < 128) break;
    const q = around(turn.question, terms, Math.min(200, Math.floor(room / 2)));
    const a = around(turn.answer, terms, Math.min(300, room - q.length));
    excerpts.push({ turnsBack: turn.turnsBack, question: q, answer: a });
    used += q.length + a.length + EXCHANGE_OVERHEAD;
  }
  return { excerpts: excerpts.sort((a,b) => b.turnsBack - a.turnsBack), used };
}
