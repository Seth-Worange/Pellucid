import katex from 'katex';
import 'katex/dist/katex.min.css';

const katexHtmlCache = new Map<string, string>();
const KATEX_CACHE_MAX = 500;

function renderKatexCached(expr: string, display: boolean): string {
  const clean = expr.trim();
  const key = `${display ? 'D' : 'I'}:${clean}`;
  const hit = katexHtmlCache.get(key);
  if (hit !== undefined) {
    katexHtmlCache.delete(key);
    katexHtmlCache.set(key, hit);
    return hit;
  }
  const html = katex.renderToString(clean, {
    displayMode: display,
    throwOnError: false,
    strict: false,
    trust: false,
  });
  katexHtmlCache.set(key, html);
  if (katexHtmlCache.size > KATEX_CACHE_MAX) {
    const oldest = katexHtmlCache.keys().next().value;
    if (oldest !== undefined) katexHtmlCache.delete(oldest);
  }
  return html;
}

export default function MathContent({ expr, display }: { expr: string; display: boolean }) {
  const html = renderKatexCached(expr, display);
  return display
    ? <div className="math-block" dangerouslySetInnerHTML={{ __html: html }} />
    : <span className="math-inline" dangerouslySetInnerHTML={{ __html: html }} />;
}
