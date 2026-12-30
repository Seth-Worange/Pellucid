import { attachmentKey, attachments } from '../../shared/chat-attachments.ts';
import { CHAT_EXCERPT, clipHistoryText, EXCHANGE_OVERHEAD, type Exchange } from '../../shared/history-window.ts';
import { MAX_QUOTE_CHARS, MAX_CARD_TURNS, type Citation, type Question, type Turn } from '../../shared/protocol.ts';
import { historyBudget, MAX_RECENT_CHARS, recentHistory } from './conversation-window.ts';
import { recallHistory } from './chat-recall.ts';
import { trimToSentenceEnd } from './evidence-text.ts';
import { HttpError } from './store.ts';

type HistoryTurn = Pick<Turn, 'question' | 'answer' | 'selection'> & { citations?: Citation[]; hasSelection?: boolean };
type SelectionOrigin = Pick<HistoryTurn, 'selection' | 'citations'>;
type Scope = {
  selectionOnly: boolean; noteFocus: boolean; includeDocument: boolean; includeNotes: boolean;
  selectionBefore?: (beforeId: string) => SelectionOrigin | undefined;
  historyBefore?: (beforeId: string) => Iterable<Exchange>;
};
type AddCitation = (evidence: Citation, limit: number) => string | undefined;

function selectionKey(c: Citation) {
  if (c.kind === 'selection' && c.anchor) return JSON.stringify([c.sourceId, c.versionId, attachmentKey(c.anchor)]);
}

// A request to compare with previous material permits a deliberate tool
// lookup, never automatic replay of old images or historical evidence IDs.
const pastReference = /上(?:一|次|文)|刚才|刚刚|此前|之前|前面|前文|前一|先前|第[一二三四五六七八九十\d]+轮|\b(?:previous|earlier|prior|last (?:turn|reply|answer|question|image))\b/i;
export function conversationAccess(input: Question) {
  if (input.noteDraft || input.includeHistory === false || input.excludeCitationIds?.length) return;
  if (input.includeHistory === true || pastReference.test(input.question)) return 'session';
  if (!input.selection) return 'subject';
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
  const start = qa && !fresh ? turns.findLastIndex(turn => !!turn.selection || !!turn.hasSelection) : -1;
  const candidates = infer
    ? turns.filter(t => t.question.trim()).slice(-2).map(t => ({question: t.question, answer: ''}))
    : distill ? turns.slice(-MAX_CARD_TURNS)
    : start > 0 && input.includeHistory !== true ? turns.slice(start) : turns;
  const limit = qa ? historyBudget(capacity) : distill || !scope.includeDocument ? capacity : Math.floor(capacity / 2);
  const recent = recentHistory<HistoryTurn>(candidates, distill ? limit : Math.min(limit, MAX_RECENT_CHARS), !distill);
  if (distill && candidates.length && !recent.turns.length)
    throw new HttpError(400, '最近的问答超出当前模型的可用上下文，请缩短问题或切换模型');

  // Drafts cannot call read_conversation. Leave room for the referenced reply.
  const latest = recent.turns.at(-1);
  const extra = input.noteDraft && latest && (pastReference.test(input.question) || /上面|\b(?:last|above)\b/i.test(input.question))
    ? Math.min(limit - recent.used, Math.max(0, latest.answer.length - CHAT_EXCERPT.answer)) : 0;

  // Iterate backwards from the first omitted message. The text-only store
  // cursor ends at the next attachment boundary even for explicit history.
  function *earlier() {
    for (let i = turns.length - recent.turns.length - 1; i >= 0; i--) {
      const turn = turns[i]!;
      if (turn.selection || turn.hasSelection) return;
      yield turn;
    }
    if (!input.ephemeral && prior.length && scope.historyBefore) yield* scope.historyBefore(prior[0]!.id);
  }
  const omitted = turns.length - recent.turns.length;
  // If even a maximal exchange would have fitted, the store already
  // returned the whole conversation. Avoid tokenizing and querying it again.
  const mayHaveEarlier = omitted > 0 || (!input.ephemeral &&
    recent.used + CHAT_EXCERPT.question + CHAT_EXCERPT.answer + EXCHANGE_OVERHEAD > MAX_RECENT_CHARS);
  const recall = mayHaveEarlier && qa && !fresh && !omit && !scope.noteFocus && !input.sceneSource &&
    !input.excludeCitationIds?.length && latest && start < omitted
    ? recallHistory(input.question, earlier(), recent.turns, Math.min(1_024, Math.floor(capacity / 12)))
    : undefined;

  // A long answer may first cite an attachment beyond the visible excerpt.
  // Only the most recent answer can carry its subject forward.
  const inherited = new Map<string, Citation>();
  if (qa && !fresh && !input.ephemeral && !scope.noteFocus && latest) {
    const cited = new Set<string>();
    for (const c of latest.citations ?? []) {
      const key = selectionKey(c);
      if (key && latest.answer.includes('[' + c.id + ']')) cited.add(key);
    }
    const origin = turns[start] ?? (cited.size && prior.length ? scope.selectionBefore?.(prior[0]!.id) : undefined);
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
    // A long run of tiny replies can reference much more material than the
    // replies themselves. Reserve the newest references first, then allocate
    // E/W numbers in chronological order. Keep room for current retrieval.
    const permitted = new Set<Citation>();
    let allowance = Math.min(2_000, Math.floor(capacity / 8));
    if (qa && !fresh && !scope.noteFocus) {
      for (let i = recent.turns.length - 1; i >= 0 && allowance > 0; i--) {
        const t = recent.turns[i]!;
        const excerpt = t.answer.slice(0, recent.limits[i]);
        for (const c of t.citations ?? []) {
          if (c.kind === 'selection' || c.anchor?.imageAsset || !excerpt.includes('[' + c.id + ']')) continue;
          const cost = Math.min(500,c.text.length) + (c.title?.length ?? 0) + (c.url?.length ?? 0);
          if (cost > allowance) continue;
          permitted.add(c);
          allowance -= cost;
        }
      }
    }
    function restore(evidence?: Citation) {
      if (!evidence || scope.noteFocus || fresh) return;
      if (qa && evidence.kind !== 'selection' && !permitted.has(evidence)) return;
      if (evidence.kind === 'document' && (!scope.includeDocument || (!distill && evidence.anchor?.note))) return;
      if ((evidence.kind === 'annotation' || evidence.kind === 'insight') && !scope.includeNotes) return;
      if (distill || (evidence.kind !== 'selection' && !evidence.anchor?.imageAsset)) return add(evidence, 500);
      const key = selectionKey(evidence);
      return key && restored.get(key);
    }

    return recent.turns.map((turn, index) => {
      const question = clipHistoryText(turn.question, CHAT_EXCERPT.question);
      const answerLimit = recent.limits[index]! + (index === recent.turns.length - 1 ? extra : 0);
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
  return { used: recent.used + extra + (recall?.used ?? 0), count: recent.turns.length,
    earlierExcerpts: recall?.excerpts.length ? recall.excerpts : undefined,
    focused: fresh || start >= turns.length - recent.turns.length || inherited.size > 0, render };
}
