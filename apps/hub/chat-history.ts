import { attachmentKey, attachments } from '../../shared/chat-attachments.ts';
import { MAX_QUOTE_CHARS, RECENT_CHAT_TURNS, type Citation, type Question, type Turn } from '../../shared/protocol.ts';
import { recentHistory } from './context-budget.ts';
import { trimToSentenceEnd } from './evidence-text.ts';
import { HttpError } from './store.ts';

type HistoryTurn = Pick<Turn, 'question' | 'answer' | 'selection'> & { citations?: Citation[]; hasSelection?: boolean };
type SelectionOrigin = Pick<HistoryTurn, 'selection' | 'citations'>;
type Scope = {
  selectionOnly: boolean; noteFocus: boolean; includeDocument: boolean; includeNotes: boolean;
  selectionBefore?: (beforeId: string) => SelectionOrigin | undefined;
};
type AddCitation = (evidence: Citation, limit: number) => string | undefined;

function selectionKey(c: Citation) {
  if (c.kind === 'selection' && c.anchor) return JSON.stringify([c.sourceId, c.versionId, attachmentKey(c.anchor)]);
}

// Plan before allocating evidence space, but assign historical citation IDs
// only after this turn's attachments have received theirs.
export function planChatHistory(input: Question, prior: Turn[], capacity: number, scope: Scope) {
  const distill = input.mode === 'distill';
  const qa = (input.mode ?? 'qa') === 'qa' && !input.noteDraft;
  const fresh = qa && !!input.selection;
  // When the message has no caption, carry only recent user requests (e.g.
  // “translate the next passages”). Never bring the previous figure or its
  // answer back into the prompt just because the caption is missing.
  const infer = fresh && !input.question && input.includeHistory !== true;
  const omit = scope.selectionOnly || input.mode === 'synthesize' || input.includeHistory === false ||
    (fresh && !infer && input.includeHistory !== true);
  const turns: HistoryTurn[] = omit ? [] : input.ephemeral && !distill ? input.temporaryHistory ?? [] : prior;
  // Regeneration can supply a whole session. Use the same window as a new question.
  const window = turns.length > RECENT_CHAT_TURNS ? turns.slice(-RECENT_CHAT_TURNS) : turns;
  const start = qa && !fresh ? window.findLastIndex(turn => !!turn.selection || !!turn.hasSelection) : -1;
  const candidates = infer
    ? window.filter(t => t.question.trim()).slice(-2).map(t => ({question: t.question, answer: ''}))
    : start > 0 && input.includeHistory !== true ? window.slice(start) : window;
  const limit = distill || (input.noteDraft && !scope.includeDocument) ? capacity : Math.floor(capacity / 2);
  const recent = recentHistory<HistoryTurn>(candidates, limit);
  if (distill && candidates.length && !recent.turns.length)
    throw new HttpError(400, '最近的问答超出当前模型的可用上下文，请缩短问题或切换模型');

  // Drafts cannot call read_conversation. Leave room for the referenced reply.
  const latest = recent.turns.at(-1);
  const extra = input.noteDraft && latest && /上(?:一|面)|刚才|刚刚|此前|之前|前面|上次|\b(?:last|previous|earlier|above)\b/i.test(input.question)
    ? Math.min(limit - recent.used, Math.max(0, latest.answer.length - 1_200)) : 0;

  // A long answer may first cite an attachment beyond the visible excerpt.
  // Once the original question leaves the window, only the most recent answer
  // can carry its subject forward. An older incidental reference is insufficient.
  const inherited = new Map<string, Citation>();
  if (qa && !fresh && !input.ephemeral && !scope.noteFocus && latest) {
    const cited = new Set<string>();
    for (const turn of start < 0 ? [latest] : recent.turns) {
      for (const c of turn.citations ?? []) {
        const key = selectionKey(c);
        if (key && turn.answer.includes('[' + c.id + ']')) cited.add(key);
      }
    }
    let origin: SelectionOrigin | undefined = window[start];
    if (!origin && cited.size && prior.length >= RECENT_CHAT_TURNS) {
      origin = prior.length > RECENT_CHAT_TURNS ? prior.findLast(t => !!t.selection)
        : scope.selectionBefore?.(prior[0]!.id);
    }
    // Old replies can cite another question's selection. Require a match
    // against both the actual attachments and the origin's saved citations.
    const allowed = new Set(attachments(origin?.selection).map(attachmentKey));
    for (const c of origin?.citations ?? []) {
      const key = selectionKey(c);
      if (key && cited.has(key) && c.anchor && allowed.has(attachmentKey(c.anchor))) inherited.set(key, c);
    }
  }

  function render(add: AddCitation) {
    const restored = new Map<string, string>();
    for (const [key, c] of inherited) {
      const id = add(c, MAX_QUOTE_CHARS);
      if (id) restored.set(key, id);
    }
    function restore(evidence?: Citation) {
      if (!evidence || scope.noteFocus || fresh) return;
      if (evidence.kind === 'document' && (!scope.includeDocument || (!distill && evidence.anchor?.note))) return;
      if ((evidence.kind === 'annotation' || evidence.kind === 'insight') && !scope.includeNotes) return;
      if (distill || (evidence.kind !== 'selection' && !evidence.anchor?.imageAsset)) return add(evidence, 500);
      const key = selectionKey(evidence);
      return key && restored.get(key);
    }

    return recent.turns.map((turn, index) => {
      const question = turn.question.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
      const answerLimit = 1_200 + (index === recent.turns.length - 1 ? extra : 0);
      const excerpt = input.noteDraft && turn.answer.length <= answerLimit
        ? turn.answer : trimToSentenceEnd(turn.answer, answerLimit);
      if (input.noteDraft) return { question, answer: excerpt };
      const original = new Map(turn.citations?.map(c => [c.id, c]));
      const references = new Map<string, string | undefined>();
      const answer = excerpt.replace(/\[([EW]\d+)\]/g, (_match, id: string) => {
        if (!references.has(id)) references.set(id, restore(original.get(id)));
        const reference = references.get(id);
        return reference ? '[' + reference + ']' : '';
      });
      return { question, answer };
    });
  }
  return { used: recent.used + extra, count: recent.turns.length, focused: fresh || start >= 0 || inherited.size > 0, render };
}
