import { attachmentKey, attachments } from '../../shared/chat-attachments.ts';
import { MAX_QUOTE_CHARS, RECENT_CHAT_TURNS, type Citation, type Question, type Turn } from '../../shared/protocol.ts';
import { recentHistory } from './context-budget.ts';
import { trimToSentenceEnd } from './evidence-text.ts';
import { HttpError } from './store.ts';

type HistoryTurn = Pick<Turn, 'question' | 'answer' | 'selection'> & { citations?: Citation[]; hasSelection?: boolean };
type Scope = { selectionOnly: boolean; noteFocus: boolean; includeDocument: boolean; includeNotes: boolean };
type AddCitation = (evidence: Citation, limit: number) => string | undefined;

// Plan before allocating evidence space, but assign historical citation IDs
// only after this turn's attachments have received theirs.
export function planChatHistory(input: Question, prior: Turn[], capacity: number, scope: Scope) {
  const distill = input.mode === 'distill';
  const qa = (input.mode ?? 'qa') === 'qa' && !input.noteDraft;
  const fresh = qa && !!input.selection;
  // A new attachment establishes the subject, even for repeated questions.
  // Comparisons can request earlier replies via read_conversation.
  const omit = scope.selectionOnly || input.mode === 'synthesize' || input.includeHistory === false ||
    (fresh && input.includeHistory !== true);
  const turns: HistoryTurn[] = omit ? [] : input.ephemeral && !distill ? input.temporaryHistory ?? [] : prior;
  // Regeneration can supply a whole session. Use the same window as a new question.
  const window = turns.length > RECENT_CHAT_TURNS ? turns.slice(-RECENT_CHAT_TURNS) : turns;
  const start = qa && !fresh ? window.findLastIndex(turn => !!turn.selection || !!turn.hasSelection) : -1;
  const candidates = start > 0 && input.includeHistory !== true ? window.slice(start) : window;
  const limit = distill || (input.noteDraft && !scope.includeDocument) ? capacity : Math.floor(capacity / 2);
  const recent = recentHistory(candidates, limit);
  if (distill && candidates.length && !recent.turns.length)
    throw new HttpError(400, '最近的问答超出当前模型的可用上下文，请缩短问题或切换模型');

  // Drafts cannot call read_conversation. Leave room for the referenced reply.
  const latest = recent.turns.at(-1);
  const extra = input.noteDraft && latest && /上(?:一|面)|刚才|刚刚|此前|之前|前面|上次|\b(?:last|previous|earlier|above)\b/i.test(input.question)
    ? Math.min(limit - recent.used, Math.max(0, latest.answer.length - 1_200)) : 0;

  function render(add: AddCitation) {
    // Selection citations on older replies can belong to a different question.
    // Only restore cited items from the last real attachment list. The list
    // itself is not permission to re-send omitted or excluded material.
    const inherited = new Set(attachments(window[start]?.selection).map(attachmentKey));
    const restored = new Map<string, string>();
    function restore(evidence?: Citation) {
      if (!evidence || scope.noteFocus || fresh) return;
      if (evidence.kind === 'document' && (!scope.includeDocument || (!distill && evidence.anchor?.note))) return;
      if ((evidence.kind === 'annotation' || evidence.kind === 'insight') && !scope.includeNotes) return;
      if (distill || (evidence.kind !== 'selection' && !evidence.anchor?.imageAsset)) return add(evidence, 500);
      if (!evidence.anchor) return;
      const key = attachmentKey(evidence.anchor);
      if (!inherited.has(key)) return;
      const identity = JSON.stringify([evidence.sourceId, evidence.versionId, key]);
      const known = restored.get(identity);
      if (known) return known;
      const id = add(evidence, MAX_QUOTE_CHARS);
      if (id) restored.set(identity, id);
      return id;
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
  return { used: recent.used + extra, count: recent.turns.length, focused: fresh || start >= 0, render };
}
