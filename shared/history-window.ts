// These are UTF-16 planning units, not provider token counts. Charge a
// per-exchange allowance so thousands of tiny messages cannot fill a prompt.
export const EXCHANGE_OVERHEAD = 64;
export const HISTORY_WIRE_BUDGET = 24_000;
export const MAX_WIRE_EXCHANGES = Math.floor(HISTORY_WIRE_BUDGET / EXCHANGE_OVERHEAD);
export const CHAT_EXCERPT = { question: 500, answer: 1_200 };
export const COLLECTION_EXCERPT = { question: 4_000, answer: 2_400 };

export type Exchange = { question: string; answer: string };

export function fitsHistoryRequest(turns: Exchange[]) {
  return turns.reduce((sum, t) => sum + EXCHANGE_OVERHEAD + t.question.length + t.answer.length, 0) <= HISTORY_WIRE_BUDGET;
}

export function clipHistoryText(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

// Send a bounded, text-only tail. The Hub decides how much the model needs.
export function historyRequest(turns: readonly (Exchange & { selection?: unknown })[], end = turns.length, limits = CHAT_EXCERPT) {
  const result: (Exchange & { hasSelection?: boolean })[] = [];
  let left = HISTORY_WIRE_BUDGET;
  for (let i = end - 1; i >= 0; i--) {
    const turn = turns[i]!;
    const question = clipHistoryText(turn.question, limits.question);
    const answer = clipHistoryText(turn.answer, limits.answer);
    left -= EXCHANGE_OVERHEAD + question.length + answer.length;
    if (left < 0) break;
    result.push({ question, answer, ...(turn.selection ? { hasSelection: true } : {}) });
  }
  return result.reverse();
}
