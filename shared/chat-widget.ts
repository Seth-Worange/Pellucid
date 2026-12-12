export type Scalar = number | string | boolean;
type Expression = Scalar | [string, ...Expression[]];
type Variables = Record<string, Scalar>;
type Field = { id: string; label: string } & (
  { type: 'range'; min: number; max: number; step: number; initial: number; unit?: string }
  | { type: 'text'; initial: string }
  | { type: 'select'; initial: Scalar; options: Array<{ label: string; value: Scalar }> }
);
type Mark = { tone?: 'accent' | 'muted' | 'contrast'; when?: Expression } & (
  { type: 'circle'; x: Expression; y: Expression; r: Expression; drag?: { x?: string; y?: string } }
  | { type: 'line' | 'rect'; x: Expression; y: Expression; x2: Expression; y2: Expression }
  | { type: 'label'; x: Expression; y: Expression; text: Expression }
  | { type: 'curve'; y: Expression }
);
export type WidgetNode = (
  { type: 'controls'; ids: string[] }
  | { type: 'group'; columns: 1 | 2 | 3; items: WidgetNode[] }
  | { type: 'text'; value: Expression }
  | { type: 'value'; label: string; value: Expression; unit?: string; digits?: number }
  | { type: 'plot'; label: string; bounds: [number, number, number, number]; axes?: [string, string]; marks: Mark[] }
) & { when?: Expression };
export interface ChatWidget { title: string; inputs: Field[]; body: WidgetNode[] }

const scalar = (v: unknown): v is Scalar => typeof v === 'boolean'
  || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e12)
  || (typeof v === 'string' && v.length <= 800);
const number = (v: unknown): v is number => typeof v === 'number' && scalar(v);
const text = (v: unknown, max = 90): v is string => typeof v === 'string' && !!v.trim() && v.length <= max;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const array = (v: unknown, min: number, max: number): v is unknown[] => Array.isArray(v) && v.length >= min && v.length <= max;

const operations: Record<string, [number, (...a: Scalar[]) => Scalar]> = {
  '+': [2, (a, b) => Number(a) + Number(b)], '-': [2, (a, b) => Number(a) - Number(b)],
  '*': [2, (a, b) => Number(a) * Number(b)], '/': [2, (a, b) => Number(a) / Number(b)],
  '^': [2, (a, b) => Number(a) ** Number(b)], '%': [2, (a, b) => Number(a) % Number(b)],
  min: [2, (a, b) => Math.min(Number(a), Number(b))], max: [2, (a, b) => Math.max(Number(a), Number(b))],
  sqrt: [1, a => Math.sqrt(Number(a))], abs: [1, a => Math.abs(Number(a))],
  sin: [1, a => Math.sin(Number(a))], cos: [1, a => Math.cos(Number(a))], exp: [1, a => Math.exp(Number(a))],
  round: [1, a => Math.round(Number(a))], floor: [1, a => Math.floor(Number(a))], ceil: [1, a => Math.ceil(Number(a))],
  '=': [2, (a, b) => a === b], '<': [2, (a, b) => Number(a) < Number(b)], '>': [2, (a, b) => Number(a) > Number(b)],
  and: [2, (a, b) => Boolean(a && b)], or: [2, (a, b) => Boolean(a || b)], not: [1, a => !a],
  contains: [2, (a, b) => String(a).toLowerCase().includes(String(b).toLowerCase())],
  concat: [2, (a, b) => (String(a) + String(b)).slice(0, 800)],
};
const operation = (name: string) => Object.hasOwn(operations, name) ? operations[name] : undefined;

export function widgetValue(expr: Expression, values: Variables): Scalar {
  if (!Array.isArray(expr)) return expr;
  const [op, ...args] = expr;
  if (op === 'var') return values[String(args[0])] ?? '';
  if (op === 'if') return widgetValue(widgetValue(args[0]!, values) ? args[1]! : args[2]!, values);
  return operation(op)![1](...args.map(arg => widgetValue(arg, values)));
}

export function readChatWidget(code: string): { widget: ChatWidget } | { error: string } {
  if (code.length > 24_000) return { error: '图解数据超过 24000 字符' };
  let data: unknown;
  try { data = JSON.parse(code); } catch { return { error: '图解需要一个完整的 JSON 对象，属性和文本使用双引号' }; }
  if (!record(data) || !text(data.title) || !array(data.inputs, 1, 8) || !array(data.body, 1, 16))
    return { error: '检查 title、inputs 和 body，至少需要一个控件与一个结果' };
  const ids = new Set<string>(), sliderIds = new Set<string>();
  for (const f of data.inputs) {
    if (!record(f) || !text(f.id, 24) || !/^[a-z][a-z0-9_]*$/.test(f.id) || f.id === 'x'
      || ids.has(f.id) || !text(f.label)) return { error: '控件 ID 必须唯一，使用小写英文字母起头；x 留给曲线' };
    const range = f.type === 'range' && number(f.min) && number(f.max) && number(f.step) && number(f.initial)
      && f.min < f.max && f.step > 0 && f.step <= f.max - f.min && f.initial >= f.min && f.initial <= f.max
      && (f.unit === undefined || text(f.unit, 24));
    const input = f.type === 'text' && typeof f.initial === 'string' && f.initial.length <= 160;
    const select = f.type === 'select' && array(f.options, 2, 8)
      && f.options.every(o => record(o) && text(o.label) && scalar(o.value))
      && f.options.some(o => (o as { value: unknown }).value === f.initial)
      && new Set(f.options.map(o => (o as { value: Scalar }).value)).size === f.options.length;
    if (!range && !input && !select) return { error: `检查 controls 中的 ${f.id} 对应的 inputs 定义、初值与取值范围` };
    ids.add(f.id);
    if (range) sliderIds.add(f.id);
  }
  let count = 0;
  const visibleInputs = new Set<string>();
  const boundInputs = new Set<string>();
  function expression(v: unknown, curve = false, depth = 0): boolean {
    if (++count > 1800 || depth > 12) return false;
    if (scalar(v)) return true;
    if (!Array.isArray(v) || typeof v[0] !== 'string') return false;
    const [op, ...args] = v;
    if (op === 'var') {
      if (args.length !== 1 || typeof args[0] !== 'string' || (!ids.has(args[0]) && !(curve && args[0] === 'x'))) return false;
      if (ids.has(args[0])) boundInputs.add(args[0]);
      return true;
    }
    const arity = op === 'if' ? 3 : operation(op)?.[0];
    return args.length === arity && args.every(item => expression(item, curve, depth + 1));
  }
  function mark(v: unknown): boolean {
    if (!record(v) || (v.tone !== undefined && !['accent', 'muted', 'contrast'].some(t => t === v.tone))
      || (v.when !== undefined && !expression(v.when))) return false;
    if (v.type === 'curve') return expression(v.y, true);
    if (!expression(v.x) || !expression(v.y)) return false;
    if (v.type === 'circle') {
      if (!expression(v.r)) return false;
      if (v.drag === undefined) return true;
      if (!record(v.drag)) return false;
      const bindings = Object.entries(v.drag);
      return bindings.length > 0 && bindings.every(([axis, id]) => {
        const position = v[axis];
        return (axis === 'x' || axis === 'y') && typeof id === 'string' && sliderIds.has(id)
          && Array.isArray(position) && position[0] === 'var' && position[1] === id;
      });
    }
    if (v.type === 'label') return expression(v.text);
    return (v.type === 'rect' || v.type === 'line') && expression(v.x2) && expression(v.y2);
  }
  function node(v: unknown, depth = 0): boolean {
    if (++count > 1800 || depth > 4 || !record(v) || (v.when !== undefined && !expression(v.when))) return false;
    if (v.type === 'controls') {
      if (!array(v.ids, 1, 8) || !v.ids.every(id => typeof id === 'string' && ids.has(id))) return false;
      if (new Set(v.ids).size !== v.ids.length || v.ids.some(id => visibleInputs.has(String(id)))) return false;
      v.ids.forEach(id => visibleInputs.add(String(id)));
      return true;
    }
    if (v.type === 'group') return (v.columns === 1 || v.columns === 2 || v.columns === 3)
      && array(v.items, 1, 10) && v.items.every(item => node(item, depth + 1));
    if (v.type === 'text') return expression(v.value);
    if (v.type === 'value') return text(v.label) && expression(v.value) && (v.unit === undefined || text(v.unit, 24))
      && (v.digits === undefined || (number(v.digits) && Number.isInteger(v.digits) && v.digits >= 0 && v.digits <= 6));
    if (v.type !== 'plot' || !text(v.label) || !array(v.bounds, 4, 4) || !v.bounds.every(number)
      || !(v.bounds[0]! < v.bounds[1]! && v.bounds[2]! < v.bounds[3]!)) return false;
    return (v.axes === undefined || (array(v.axes, 2, 2) && v.axes.every(a => text(a, 32))))
      && array(v.marks, 1, 56) && v.marks.filter(item => record(item) && item.type === 'curve').length <= 6 && v.marks.every(mark);
  }
  if (!data.body.every(item => node(item))) return { error: '检查 body 中组件的字段、公式操作符、变量名和坐标范围' };
  if (visibleInputs.size !== ids.size || ![...boundInputs].some(id => visibleInputs.has(id)))
    return { error: '用 controls 显示所有 inputs，并用 ["var","控件ID"] 把至少一个输入绑定到图形、文字或计算结果' };
  return { widget: data as unknown as ChatWidget };
}
