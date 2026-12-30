import { CHAT_EXCERPT, EXCHANGE_OVERHEAD, type Exchange } from '../../shared/history-window.ts';

// Bound replay cost even with a very large provider window. Short exchanges
// get a longer horizon. Detailed follow-ups need the nearest answer most.
export const MAX_RECENT_CHARS = 6_400;
export const historyBudget = (capacity: number) => Math.min(MAX_RECENT_CHARS, Math.floor(capacity / 4));

export function exchangeCost(turn: Exchange, spent: number, compact = true) {
  const limit = !compact || spent < 1_800 ? CHAT_EXCERPT.answer : spent < 3_600 ? 600 : 300;
  const size = Math.min(CHAT_EXCERPT.question, turn.question.length) + Math.min(limit, turn.answer.length);
  return { limit, cost: size + (compact ? EXCHANGE_OVERHEAD : 0) };
}

export function recentHistory<T extends Exchange>(turns: T[], capacity: number, compact = true) {
  const limits: number[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const { cost, limit } = exchangeCost(turns[i]!, used, compact);
    if (used + cost > capacity) {
      // Preserve the latest question and a useful excerpt on small models.
      // Never keep an answer without its question or skip through a gap.
      const room = capacity - EXCHANGE_OVERHEAD - Math.min(CHAT_EXCERPT.question, turns[i]!.question.length);
      if (compact && !limits.length && room >= 64) {
        limits.push(room);
        used = capacity;
      }
      break;
    }
    used += cost;
    limits.push(limit);
  }
  return { turns: turns.slice(turns.length - limits.length), limits: limits.reverse(), used };
}
