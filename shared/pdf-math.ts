// PDF.js can expose TeX mathabx glyph codes as ordinary letters. Map only
// verified font families. Never apply these substitutions to prose or OCR.
export type PdfRun = { str: string; fontName: string; transform: number[]; width: number; height: number };
const matha: Record<string, string> = {
  '“': '=', 'p': '(', 'q': ')', 'r': '[', 's': ']', '´': '−', '`': '+', 'Ñ': '→', '8': '∞', '˚': '∗',
};
const mathx: Record<string, string> = {
  'ÿ': '∑', 'ş': '∫', 'a': '√', 'b': '√', 'c': '√', '“': '[', '‰': ']',
};
const families = /^(?:[A-Z]{6}\+)?(?:TeX-math[ax]|CM(?:R|MI|MIB|BX|SY)|MSBM)\d+$/i;

type Glyph = { value: string; x: number; y: number; size: number; width: number; extended: boolean };

function script(value: string, up: boolean) {
  if (/^\d+$/.test(value)) return value.replace(/\d/g, n => (up ? '⁰¹²³⁴⁵⁶⁷⁸⁹' : '₀₁₂₃₄₅₆₇₈₉')[Number(n)]!);
  return (up ? '^' : '_') + (value.length === 1 ? value : '{' + value + '}');
}

// Keep the PDF's stream order. TeX often paints an accent, then the variable
// below it. Sorting all glyphs by y would also move every power to a new line.
function formula(glyphs: Glyph[], depth = 0): string {
  if (!glyphs.length) return '';
  const main = glyphs.reduce((a,b) => (a.extended || !b.extended && b.size > a.size) ? b : a);
  const { y, size } = main;
  let result = '';
  for (let i = 0; i < glyphs.length;) {
    const g = glyphs[i]!;
    const dy = (g.y - y) / size;
    if (depth < 4 && g.value === '√' && glyphs[i + 2]?.value === '(' &&
        Math.abs(glyphs[i + 1]!.y - y) < size * .2) {
      // Group the adjacent function and parenthesized factors, stopping
      // before a separate differential or the next baseline operator.
      let balance = 0, end = i + 2;
      for (; end < glyphs.length && end - i < 120; end++) {
        for (const c of glyphs[end]!.value) balance += c === '(' ? 1 : c === ')' ? -1 : 0;
        if (balance <= 0) break;
      }
      if (balance === 0 && end < glyphs.length && glyphs[end]!.value.endsWith(')')) {
        result += '√(' + formula(glyphs.slice(i + 1, end + 1), depth + 1) + ')';
        i = end + 1;
        continue;
      }
    }
    if (depth < 4 && !g.extended && dy > .45 && g.size >= size * .85) {
      // A stacked numerator and denominator share a horizontal interval.
      let mid = i + 1;
      while (mid < glyphs.length && mid - i < 80 && glyphs[mid]!.y > y + size * .3) mid++;
      const lower = glyphs[mid];
      const right = glyphs[mid - 1]!.x + glyphs[mid - 1]!.width;
      if (lower && lower.y < y - size * .38 && lower.x <= right && lower.x + lower.width >= g.x - size) {
        let end = mid + 1;
        while (end < glyphs.length && end - mid < 80 && glyphs[end]!.y < y - size * .3 && glyphs[end]!.x <= right + size * .3) end++;
        const a = formula(glyphs.slice(i, mid), depth + 1), b = formula(glyphs.slice(mid, end), depth + 1);
        const fraction = (a.length > 1 ? '(' + a + ')' : a) + '/' + (b.length > 1 ? '(' + b + ')' : b);
        result += result.endsWith('√') ? '(' + fraction + ')' : fraction;
        i = end;
        continue;
      }
    }
    if (depth < 4 && g.size < size * .87 && Math.abs(dy) > .1 &&
        (Math.abs(dy) < .9 || glyphs[i + 1]?.value === '∑' || result.endsWith('∑'))) {
      let end = i + 1;
      while (end < glyphs.length && glyphs[end]!.size < size * .87 &&
        (glyphs[end]!.y - y) * Math.sign(dy) > size * .07) end++;
      const sub = script(formula(glyphs.slice(i, end), depth + 1), dy > 0);
      if (dy > 0 && glyphs[end]?.value === '∑') {
        result += '∑';
        end++;
        let j = end;
        while (j < glyphs.length && glyphs[j]!.size < size * .87 && glyphs[j]!.y < y) j++;
        if (j > end) result += script(formula(glyphs.slice(end, j), depth + 1), false);
        end = j;
      }
      result += sub;
      i = end;
      continue;
    }
    result += g.value;
    i++;
  }
  return result.replace(/([¯˜])\s*([\p{L}])/gu, (_, accent, letter) => letter + (accent === '¯' ? '\u0305' : '\u0303'))
    .replace(/\s+([)\],.])/g, '$1').replace(/([\[(])\s+/g, '$1').replace(/\s*([=+−→])\s*/g, ' $1 ')
    .replace(/log(?=[a-z])/g, 'log ').replace(/(_[a-z]|\})log /g, '$1 log ')
    .replace(/\s+/g, ' ').replace(/\{ − /g, '{−').replace(/= − /g, '= −').trim();
}

// A null result deliberately leaves ordinary text on the browser's own copy path.
export function recoverPdfMath(runs: PdfRun[], font: (id: string) => string): string | null {
  const names = new Map<string, string>();
  for (const run of runs) if (!names.has(run.fontName)) names.set(run.fontName, font(run.fontName));
  if (![...names.values()].some(s => /^([A-Z]{6}\+)?TeX-math[ax]\d+$/i.test(s))) return null;
  const output: string[] = [];
  let group: Glyph[] = [], spaces = '';
  const flush = () => {
    if (group.length) output.push(formula(group));
    group = [];
  };
  for (const run of runs) {
    const name = names.get(run.fontName)!;
    if (!run.str.trim()) { spaces += run.str; continue; }
    if (!families.test(name) || run.transform[1] || run.transform[2] || !run.height) {
      flush();
      output.push(spaces, run.str);
      spaces = '';
      continue;
    }
    const x = run.transform[4]!, y = run.transform[5]!;
    const prev = group.at(-1);
    if (prev && x < prev.x - run.height * 2 && Math.abs(y - prev.y) > run.height) { flush(); spaces = ' '; }
    if (!group.length && spaces) output.push(spaces);
    spaces = '';
    const extended = /TeX-mathx/i.test(name);
    const dict = extended ? mathx : /TeX-matha/i.test(name) ? matha : undefined;
    const value = dict ? Array.from(run.str, c => dict[c] ?? c).join('') : run.str;
    group.push({ x, y, size: run.height, width: run.width, extended, value });
  }
  flush();
  return output.join('').replace(/\s+/g, ' ').trim() || null;
}
