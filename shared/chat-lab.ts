export interface ChatLab {
  title: string;
  summary: string;
  html: string;
  css?: string;
  script: string;
}

/** Rendering performs the HTML allowlist and runs the calculation in a separate worker. */
export function readChatLab(code: string): { lab: ChatLab } | { error: string } {
  if (code.length > 20_000) return { error: '小实验超过 20000 字符，请聚焦一个现象' };
  let value: unknown;
  try { value = JSON.parse(code); } catch { return { error: 'reading-lab 需要完整 JSON，HTML/CSS/脚本分别放进字符串属性' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: '小实验需要一个 JSON 对象' };
  const { title, summary, html, css, script } = value as Record<string, unknown>;
  const text = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max;
  if (!text(title, 90) || !text(summary, 260) || !text(html, 13_000) || !text(script, 5000)
    || (css !== undefined && (typeof css !== 'string' || css.length > 3000)))
    return { error: '检查 title、summary、html、script 与可选 css 的类型及长度' };
  if (!/<(?:input|select|button)\b[^>]*\bdata-input\s*=/i.test(html) || !/\bdata-output\s*=/i.test(html))
    return { error: 'HTML 至少需要一个带 data-input 的原生控件和一个带 data-output 的输出元素' };
  if (/<(?:script|iframe|object|embed|link|meta|base)\b|\son\w+\s*=/i.test(html))
    return { error: '把计算逻辑写入 script 字段，HTML 使用标记与 SVG 元素，不需要嵌入脚本、事件属性或外部资源' };
  return { lab: { title: title.trim(), summary: summary.trim(), html, css, script } };
}
