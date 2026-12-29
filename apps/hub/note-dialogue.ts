import type { Reading, ReadingMaterial, Turn } from '../../shared/protocol.ts';
import { attachments, chatSubject } from '../../shared/chat-attachments.ts';
import { cleanNoteReferences } from '../../shared/note-sections.ts';
import { requestsNoteAddition } from '../../shared/note-assist.ts';
import { hash } from './store.ts';

// Retrieval only. The model reviews these windows against the source in the same
// pass as the note. No local classification of questions or inferred follow-ups.
const MAX_TURNS = 5;
const HISTORY_LIMIT = 80;
const omit = /(?:不要|别|禁止|不用)(?:把.{0,20})?(?:记录|收录|整理|保存|写入|记入)|不留痕|(?:do not|don['’]t) (?:save|record|include)/i;
const acknowledgement = /^(?:好[的吧]?|收到|明白了?|知道了|谢谢你?|感谢|ok(?:ay)?|thanks?|thank you)[\s\p{P}]*$/iu;

function terms(text: string) {
  const tokens = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9-]{2,}|(?=(\p{Script=Han}{2}))/gu)) {
    tokens.add(match[1] ?? match[0]);
  }
  return tokens;
}

function references(turn: Turn, source: Reading['source']) {
  // Only cited attachments carry a verified source version. The original selection
  // alone cannot tell us whether a screenshot still belongs to this document.
  const refs = turn.citations.filter(c => c.versionId === source.versionId && (!c.sourceId || c.sourceId === source.id)
    && !c.anchor?.note && !c.anchor?.chat && (c.kind === 'selection' || c.kind === 'document' || c.kind === 'annotation')
    && c.text.trim());
  const image = refs.find(c => c.anchor?.imageAsset);
  const companion = image && (refs.find(c => !c.anchor?.imageAsset) ?? refs.find(c => c !== image));
  const selected = image ? (companion ? [image, companion] : [image]) : refs.slice(0, 2);
  return selected.map(c => ({ ...c, id: '', text: c.text.slice(0, 320) }));
}

export function noteDialogue(reading: Reading, purpose: string, explicit: ReadingMaterial[]): ReadingMaterial[] {
  if (!reading.turns.length) return [];
  const saved = new Set([
    ...reading.insights.flatMap(item => item.provenance?.turnIds ?? (item.turnId ? [item.turnId] : [])),
    ...explicit.map(item => item.answerVersion?.turnId ?? item.citation?.anchor?.chat?.turnId),
  ]);
  const subject = terms([reading.source.title, purpose, ...explicit.slice(-6).map(item => item.text.slice(0, 120))].join(' '));
  type Candidate = { index: number; previous?: number; score: number; words: Set<string>; image?: string; material: ReadingMaterial };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const threads = new Map<string, number>();
  for (const [index, turn] of reading.turns.slice(-HISTORY_LIMIT).entries()) {
    const session = turn.sessionId ?? '';
    const question = chatSubject(turn).trim().slice(0, 360);
    const answer = cleanNoteReferences(turn.answer.trim().slice(0, 1200)).trim();
    const refs = references(turn, reading.source);
    // Never bridge over private, saved or out-of-scope material, even as adjacent context.
    if (saved.has(turn.id) || attachments(turn.selection).some(a => a.note || a.chat) || omit.test(turn.question)
      || requestsNoteAddition(turn.question) || !question || !answer || (turn.citations.length && !refs.length)) {
      threads.delete(session);
      continue;
    }
    if (acknowledgement.test(question) || /^(?:我无法访问|请求失败|连接失败|模型未返回|I can[’']t access)/i.test(answer)) continue;
    const id = hash(JSON.stringify([question, answer, refs]));
    if (seen.has(id)) continue;
    seen.add(id);
    const previous = threads.get(session);
    threads.set(session, candidates.length);
    const words = terms(question);
    const overlap = [...words].filter(word => subject.has(word)).length;
    const relatedAnswer = !overlap && !refs.length && [...terms(answer.slice(0, 320))].filter(word => subject.has(word)).length >= 2;
    const score = Math.min(2, overlap) + Number(relatedAnswer) + (refs.length ? 2 : 0) + (refs.length && turn.selection ? 1 : 0);
    candidates.push({ index, previous, score, words, image: refs[0]?.anchor?.imageAsset,
      material: { id, automatic: true, kind: 'answer', comment: question, text: answer, references: refs } });
  }

  // Start from the newest grounded exchange. MMR with lexical overlap trades
  // relevance against redundancy without embedding requests or an all-pairs matrix.
  const ranked = candidates.map((c, i) => ({ i, rank: c.score + c.index / HISTORY_LIMIT, similarity: 0 }))
    .filter(item => candidates[item.i]!.score > 0);
  const selected = new Set<number>();
  let next = ranked.at(-1);
  while (next && selected.size < MAX_TURNS) {
    const { i } = next;
    const current = candidates[i]!;
    selected.add(i);
    const neighbor = candidates.findIndex(c => c.previous === i);
    if (neighbor >= 0 && !candidates[neighbor]!.score && selected.size < MAX_TURNS) selected.add(neighbor);
    let best = 0;
    next = undefined;
    for (const candidate of ranked) {
      if (selected.has(candidate.i)) continue;
      const { words, image } = candidates[candidate.i]!;
      let common = 0;
      // Repeated prompts such as "explain this figure" can refer to different figures.
      if (image === current.image) for (const word of words) if (current.words.has(word)) common++;
      const similarity = common / Math.max(1, words.size + current.words.size - common);
      candidate.similarity = Math.max(candidate.similarity, similarity);
      const score = candidate.rank * (1 - candidate.similarity) - candidate.similarity;
      if (score > best) { best = score; next = candidate; }
    }
  }
  let group = 0;
  const groups = new Map<number, number>();
  return [...selected].sort((a, b) => a - b).map(i => {
    const { previous, material, score } = candidates[i]!;
    const number = groups.get(previous ?? -1) ?? ++group;
    groups.set(i, number);
    return { ...material, dialogue: { group: number, adjacent: !score } };
  });
}
