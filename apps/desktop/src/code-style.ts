// The language tag is authoritative. Only inspect a bounded prefix of untagged
// blocks, and leave prose or ambiguous fragments unlabelled.
type Family = 'c' | 'hash' | 'sql' | 'html' | 'css' | 'matlab';
type Language = { name: string; hue: number; family: Family };
const languages = new Map<string, Language>();
function language(name: string, hue: number, aliases = '', family: Family = 'c') {
  const lang = { name, hue, family };
  for (const key of [name.toLowerCase(), ...aliases.split(' ')]) if (key) languages.set(key,lang);
}
language('Python', 250, 'py py3 python3 ipython', 'hash');
language('TypeScript', 224, 'ts tsx typescriptreact');
language('JavaScript', 75, 'js jsx mjs cjs javascriptreact');
language('Rust', 35, 'rs');
language('C++', 295, 'cpp cxx cc');
language('C', 266, 'h');
language('C#', 318, 'cs csharp');
language('Java', 23);
language('Go', 200, 'golang');
language('Kotlin', 282, 'kt');
language('Swift', 45);
language('PHP', 288);
language('Ruby', 12, 'rb', 'hash');
language('SQL', 178, 'mysql pgsql postgresql sqlite', 'sql');
language('Shell', 145, 'sh bash zsh shellscript', 'hash');
language('PowerShell', 230, 'ps1 pwsh', 'hash');
language('HTML', 38, 'html5 xml svg', 'html');
language('CSS', 277, 'scss less', 'css');
language('JSON', 83, 'jsonc json5');
language('YAML', 339, 'yml', 'hash');
language('R', 237, 'rscript', 'hash');
language('MATLAB', 26, 'octave', 'matlab');

const preferredTags: Record<string,string> = { 'C++':'cpp', 'C#':'csharp', Shell:'sh' };
const tagFor = (lang: Language) => preferredTags[lang.name] ?? lang.name.toLowerCase();
export const codeLanguages = Array.from(new Set(languages.values()), lang => ({
  value: tagFor(lang), label: lang.name,
})).sort((a,b) => a.label.localeCompare(b.label, 'en'));

export function languageChoice(tag: string) {
  const key = tag.trim().split(/\s+/,1)[0].replace(/^language-/i,'').toLowerCase();
  if (!key || key === 'auto') return '';
  if (key === 'plain' || key === 'plaintext' || key === 'txt') return 'text';
  const lang = languages.get(key);
  return lang ? tagFor(lang) : key;
}

// Edit only the info string's first word. Preserve fence length, attributes and body.
export function codeTagEdit(block: string, value: string) {
  const opening = /^(\x60{3,}|~{3,})([ \t]*)(\S*)[ \t]*([^\n]*)/.exec(block);
  if (!opening || languageChoice(opening[3]) === value) return;
  const from = opening[1].length + opening[2].length;
  return {from, to:from + opening[3].length, insert:value || (opening[4] ? 'auto' : '')};
}

const patterns: [string, RegExp][] = [
  ['php', /<\?php\b/],
  ['json', /^\s*(?:\[\s*)?\{\s*"[^"\n]+"\s*:/],
  ['matlab', /^\s*(?:function\s+[\w\[\], ]+=|(?:clc|clear all)\s*;)|\bdisp\s*\(/m],
  ['html', /^\s*<(?:!doctype html\b|[a-z][\w:-]*(?:\s[\w:-]+=|[\s/>]))/im],
  ['sql', /^\s*(?:select\s+(?:distinct\s+)?(?:\*|\d+|(?:count|sum|avg|min|max)\s*\(|[^\n;]{1,350}\bfrom\b)|(?:insert\s+into|create\s+(?:table|view)|delete\s+from|alter\s+table|with\s+\w+\s+as|update\s+\w+\s+set)\b)/im],
  ['rust', /\b(?:fn\s+\w+\s*[(<]|let\s+mut\b|impl\s+\w+|use\s+\w+::|println!)/],
  ['swift', /\b(?:import\s+(?:SwiftUI|Foundation)|func\s+\w+\s*\([^)]*\)\s*->)/],
  ['go', /^(?:\s*package\s+main\b|\s*func\s+(?:\([^)\n]*\)\s*)?\w+\s*\()|\bfmt\.Print/m],
  ['cpp', /#\s*include\s*[<"](?:iostream|vector|bits\/|string[>"]|algorithm|memory)|\b(?:std::|using\s+namespace\s+std|template\s*<|cout\s*<<)/],
  ['c', /^\s*#\s*include\s*[<"]|\b(?:int\s+main\s*\(|printf\s*\()/m],
  ['cs', /\b(?:using\s+System\b|Console\.Write|namespace\s+[\w.]+\s*[;{])/],
  ['kotlin', /\bfun\s+\w+\s*\(/],
  ['java', /\b(?:public\s+(?:static\s+)?(?:class|void)|System\.out\.|import\s+java\.)/],
  ['ts', /\b(?:interface\s+\w+|type\s+\w+\s*=|(?:const|let|var)\s+\w+\s*:|\w+\??\s*:\s*(?:string|number|boolean|unknown|any|never)\b)/],
  ['js', /\b(?:const|let|var|function)\s+[\w$]+|\b(?:console\.log|document\.querySelector|require)\s*\(|=>|^\s*(?:export\s+default|import\s+.+\s+from\s+['"])/m],
  ['rb', /^\s*(?:require(?:_relative)?\s+['"]|puts\s+|def\s+[\w!?]+[^\n:]*$)/m],
  ['py', /^(?:#!.*python|\s*(?:async\s+)?(?:def|class)\s+\w+.*:\s*(?:#.*)?$|\s*(?:from\s+[\w.]+\s+)?import\s+\w+|\s*(?:for|if|while|elif)\s+.*:\s*$)|\b(?:print|range|len)\s*\(|\b(?:True|False|None)\b/m],
  ['ps1', /(?:^|\s)(?:Get|Set|Write|Invoke|New|Remove)-(?:[A-Z]\w+)\b|\$env:/m],
  ['sh', /^#!.*\b(?:ba|z)?sh\b|^\s*(?:echo|cd|export|sudo|npm|pnpm|pip|curl|git|docker|chmod|mkdir)\s+\S/m],
  ['r', /^\s*[\w.]+\s*<-|\b(?:library|ggplot|data\.frame)\s*\(/m],
  ['css', /[.#\w-]+\s*\{[\s\w-]+:\s*[^{};]+[;}]/],
  ['yaml', /^[\w.-]+:[ \t]*.*\n[ \t]*(?:[- ]+|[\w.-]+:)/m],
];
export function detectLanguage(code: string, tag = ''): Language | undefined {
  const explicit = tag.trim().split(/\s+/,1)[0].replace(/^language-/i,'');
  if (explicit && explicit.toLowerCase() !== 'auto') return languages.get(explicit.toLowerCase()) ?? {name:explicit, hue:0, family:'c'};
  const sample = code.slice(0, 2400);
  const match = patterns.find(([,pattern]) => pattern.test(sample));
  return match ? languages.get(match[0]) : undefined;
}

const words = new Set(('as async await break case catch class const continue def do else elif enum except export extends false finally fn for from func function fun if impl import in interface lambda let match mod mut new none null of pass private protected public raise return self static struct switch this throw trait true try type typeof use val var void while with yield int bool float double char string number boolean print').split(' '));
const sql = new Set('select distinct from as where count and or not join on inner left right outer group by order asc desc limit having union into values update create table insert delete alter with is null set'.split(' '));
const comments: Record<Family,string> = {
  c: '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/', hash: '#[^\\n]*', sql: '--[^\\n]*',
  html: '<!--[\\s\\S]*?-->', css: '\\/\\*[\\s\\S]*?\\*\\/', matlab: '%[^\\n]*',
};
const lexemes = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60[^\x60\n]*\x60)|(\b\d+(?:\.\d+)?)|[A-Za-z_$][\w$]*/;
const tokens = new Map<Family,RegExp>();
export type CodeToken = { from: number; to: number; kind: 'comment'|'string'|'number'|'keyword'|'call' };
export function codeTokens(code: string, lang?: Language) {
  const spans: CodeToken[] = [];
  if (!lang?.hue || code.length > 16000) return spans;
  const {family} = lang;
  let scanner = tokens.get(family);
  if (!scanner) {
    scanner = new RegExp('(' + comments[family] + ')|' + lexemes.source, 'g');
    tokens.set(family,scanner);
  }
  const keywords = family === 'sql' ? sql : words;
  for (const m of code.matchAll(scanner)) {
    const from = m.index, to = from+m[0].length;
    const kind = m[1] ? 'comment' : m[2] ? 'string' : m[3] ? 'number'
      : keywords.has(m[0].toLowerCase()) || (family === 'html' && code[from-1] === '<')
        || (family === 'css' && code[to] === ':') ? 'keyword' : code[to] === '(' ? 'call' : null;
    if (kind) spans.push({from,to,kind});
  }
  return spans;
}

export function styleCode(code: string, tag: string) {
  const lang = detectLanguage(code, tag);
  return {lang, spans: codeTokens(code, lang)};
}
