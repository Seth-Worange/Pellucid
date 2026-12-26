import { HttpError } from './store.ts';

export function evaluateMathExpression(expr: string): { expression: string; value: number; formatted: string } {
  const clean = expr.trim();
  if (!clean) throw new HttpError(400, '数学表达式不能为空');
  if (clean.length > 200) throw new HttpError(400, '数学表达式过长（上限 200 字符）');

  type Tok =
    | { kind: 'num'; value: number }
    | { kind: 'id'; value: string }
    | { kind: 'op'; value: string };
  const tokens: Tok[] = [];
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(clean.slice(i));
      if (!m) throw new HttpError(400, `无效数字：${clean.slice(i, i + 12)}`);
      const num = Number(m[0]);
      if (!Number.isFinite(num)) throw new HttpError(400, `数字超出范围：${m[0]}`);
      tokens.push({ kind: 'num', value: num });
      i += m[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(clean.slice(i))!;
      tokens.push({ kind: 'id', value: m[0].toLowerCase() });
      i += m[0].length;
      continue;
    }
    if (clean.startsWith('**', i)) {
      tokens.push({ kind: 'op', value: '^' });
      i += 2;
      continue;
    }
    if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    throw new HttpError(400, `不支持的字符：${ch}`);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const constants: Record<string, number> = { pi: Math.PI, e: Math.E };
  const fns: Record<string, (...args: number[]) => number> = {
    sqrt: x => Math.sqrt(x),
    abs: x => Math.abs(x),
    log: x => Math.log10(x),
    ln: x => Math.log(x),
    log2: x => Math.log2(x),
    exp: x => Math.exp(x),
    sin: x => Math.sin(x),
    cos: x => Math.cos(x),
    tan: x => Math.tan(x),
    pow: (x, y) => Math.pow(x, y),
    min: (...xs) => Math.min(...xs),
    max: (...xs) => Math.max(...xs),
    round: x => Math.round(x),
    floor: x => Math.floor(x),
    ceil: x => Math.ceil(x),
  };

  function parseExpr(): number {
    let left = parseTerm();
    while (peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
      const op = consume()!.value;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseUnary();
    while (peek()?.kind === 'op' && (peek()!.value === '*' || peek()!.value === '/' || peek()!.value === '%')) {
      const op = consume()!.value;
      const right = parseUnary();
      if ((op === '/' || op === '%') && right === 0) throw new HttpError(400, '除数不能为零');
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }

  function parseUnary(): number {
    if (peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
      const op = consume()!.value;
      const val = parseUnary();
      return op === '-' ? -val : val;
    }
    return parsePower();
  }

  function parsePower(): number {
    const base = parsePrimary();
    if (peek()?.kind === 'op' && peek()!.value === '^') {
      consume();
      const expVal = parseUnary();
      return Math.pow(base, expVal);
    }
    return base;
  }

  function parsePrimary(): number {
    const tok = peek();
    if (!tok) throw new HttpError(400, '表达式不完整');
    if (tok.kind === 'num') { consume(); return tok.value; }
    if (tok.kind === 'op' && tok.value === '(') {
      consume();
      const v = parseExpr();
      if (peek()?.kind !== 'op' || peek()!.value !== ')') throw new HttpError(400, '缺少右括号 )');
      consume();
      return v;
    }
    if (tok.kind === 'id') {
      consume();
      if (peek()?.kind === 'op' && peek()!.value === '(') {
        const fn = fns[tok.value];
        if (!fn) throw new HttpError(400, `未知数学函数：${tok.value}`);
        consume();
        const args: number[] = [];
        if (!(peek()?.kind === 'op' && peek()!.value === ')')) {
          args.push(parseExpr());
          while (peek()?.kind === 'op' && peek()!.value === ',') {
            consume();
            args.push(parseExpr());
          }
        }
        if (peek()?.kind !== 'op' || peek()!.value !== ')') throw new HttpError(400, `函数 ${tok.value} 缺少右括号 )`);
        consume();
        if (!args.length) throw new HttpError(400, `函数 ${tok.value} 缺少参数`);
        return fn(...args);
      }
      if (tok.value in constants) return constants[tok.value]!;
      throw new HttpError(400, `未知标识符：${tok.value}`);
    }
    throw new HttpError(400, `意外的符号：${String(tok.value)}`);
  }

  const value = parseExpr();
  if (pos < tokens.length) throw new HttpError(400, `多余的表达式内容：${String(tokens[pos]!.value)}`);
  if (!Number.isFinite(value)) throw new HttpError(400, '计算结果无效（NaN 或无穷大）');
  const formatted = Number.isInteger(value) ? String(value) : Number(value.toPrecision(10)).toString();
  return { expression: clean, value, formatted };
}
