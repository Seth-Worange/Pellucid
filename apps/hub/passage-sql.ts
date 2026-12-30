import { isShortWord } from './passage-ranking.ts';

// Only fixed column expressions belong in SQL. Bind every query term, and
// use a word boundary before LIMIT so "training" cannot crowd out "AI".
export function passageMatch(column: string, term: string) {
  if (isShortWord(term)) {
    return { sql: "((' ' || lower(" + column + ") || ' ') GLOB ?)", value: '*[^a-z0-9]' + term + '[^a-z0-9]*' };
  }
  const text = /[a-z]/i.test(term) ? 'lower(' + column + ')' : column;
  return { sql: '(instr(' + text + ', ?) > 0)', value: term };
}
