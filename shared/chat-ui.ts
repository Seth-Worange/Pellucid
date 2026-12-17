export interface ChatUi {
  title: string;
  html: string;
}

const DISALLOWED_EXTERNAL = /<(?:iframe|object|embed|base|meta)\b|<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/)/i;

/**
 * Validate a self-contained HTML/CSS/SVG/Canvas/JS interactive visual block (`reading-ui`).
 * Execution runs strictly inside an isolated `sandbox="allow-scripts"` opaque-origin iframe
 * with `connect-src 'none'; default-src 'none'`.
 */
export function readChatUi(raw: string): { ui: ChatUi } | { error: string } {
  const code = raw.trim();
  if (!code) return { error: 'reading-ui 内容为空' };
  if (code.length > 42_000) return { error: '交互图解超过 42000 字符，请聚焦核心机制与关键交互' };
  if (DISALLOWED_EXTERNAL.test(code)) {
    return { error: 'reading-ui 必须完全自包含，不要引用外部脚本、样式、网络图片或嵌套 iframe' };
  }

  let html = code;
  let title = '';

  const commentTitle = /^<!--\s*title\s*:\s*([^\r\n]{1,96}?)\s*-->\s*/i.exec(html);
  if (commentTitle) {
    title = commentTitle[1]!.trim();
    html = html.slice(commentTitle[0].length).trim();
  }

  // Strip full document wrapper if model emitted <!doctype html><html><body>...
  if (/^<!doctype\s+html\b|^<html\b/i.test(html)) {
    const fullDoc = html;
    const styles = Array.from(fullDoc.matchAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi), m => m[0]);
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(fullDoc);
    if (bodyMatch) {
      const bodyInner = bodyMatch[1]!.trim();
      const headStyles = styles.filter(s => !bodyInner.includes(s));
      const extraScripts = Array.from(fullDoc.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi), m => m[0])
        .filter(s => !bodyInner.includes(s));
      html = [...headStyles, bodyInner, ...extraScripts].join('\n');
    }
  }

  const titleTag = /<title\b[^>]*>([\s\S]{1,120}?)<\/title>/i.exec(html);
  if (titleTag) {
    if (!title) title = titleTag[1]!.replace(/<[^>]+>/g, '').trim();
    html = html.replace(titleTag[0], '').trim();
  }

  if (!title) {
    const attrTitle = /\bdata-title\s*=\s*["']([^"'\r\n]{1,96})["']/i.exec(html);
    if (attrTitle) title = attrTitle[1]!.trim();
  }

  const hasVisualOrControl = /<(?:svg|canvas|button|input|select|details|table|div|section)\b/i.test(html);
  const hasInteractiveCapability = /<(?:button|input|select|canvas|details)\b|<script\b|role\s*=\s*["'](?:tab|button|slider|radio)["']|data-step|onclick/i.test(html);
  if (!hasVisualOrControl || !hasInteractiveCapability) {
    return { error: 'reading-ui 至少需要包含可视化图形或结构卡片，以及可点击/可调节的交互逻辑' };
  }

  return {
    ui: {
      title: (title || '交互图解').slice(0, 96),
      html,
    },
  };
}

/**
 * Quality guardrail for newly generated `reading-ui` blocks (used in Hub validation/retry).
 * Keeps `readChatUi` backward-compatible for historical chats while steering new generations
 * away from text-box slideshows toward kinetic SVG/Canvas visual explanations.
 */
export function auditChatUiQuality(ui: ChatUi): string | null {
  const html = ui.html;
  const hasGraphicStage = /<(?:svg|canvas)\b/i.test(html)
    || /<script\b[^>]*>\s*P\.route\(\s*\{/i.test(html);
  if (!hasGraphicStage) {
    return 'reading-ui 缺少 <svg> 或 <canvas> 动画舞台，请不要只用文字卡片堆砌，改用 SVG/Canvas 画出移动、缩放或形变的动态视觉机制';
  }

  // Measure visible non-graphic prose outside <style>, <script>, <svg>, <canvas>, and $...$ math
  const nonGraphic = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<canvas\b[^>]*>[\s\S]*?<\/canvas>/gi, ' ')
    .replace(/\$\$[\s\S]+?\$\$|\$[^\n$]+?\$/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (nonGraphic.length > 240) {
    return '图解内部文字说明过多（请保留极短标签、KaTeX 公式与实时计量条，把完整文字解释移到围栏外的 1–3 句 Markdown 正文，让动画本身解释原理）';
  }

  const scripts = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi), m => m[1] ?? '').join('\n');

  // Flag legacy `.ui-detail` prose box when paired with multi-sentence prose arrays in script
  const hasDetailBox = /\bclass\s*=\s*["'][^"']*\bui-detail\b/i.test(html);
  if (hasDetailBox) {
    const longProseStrings = Array.from(scripts.matchAll(/(['"`])([^'"`\\]{34,})\1/g))
      .map(m => m[2]!.replace(/<[^>]+>/g, '').replace(/\$[^$]+\$/g, '').trim())
      .filter(s => s.length >= 30 && /[。！？；]|(?:\.\s+[A-Z])/.test(s));
    if (longProseStrings.length >= 2) {
      return '检测到图内包含多段切换解说文字（.ui-detail），请移除底部文字解说框，改用可操作图形、响应式动效与实时 KaTeX 公式直接演示过程';
    }
  }

  // Reject passive-only autoplay animations that expose no real user manipulation
  // (e.g. only a play/pause button and/or timeline scrubber with zero clickable canvas nodes,
  // drag handles, hover inspectors, parameter sliders, or mode switches).
  const markupNoScript = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');

  const hasSelectControl = /<select\b/i.test(markupNoScript);
  const hasParamInput = Array.from(markupNoScript.matchAll(/<input\b([^>]*)>/gi)).some(m => {
    const attrs = m[1] ?? '';
    return !/\b(?:ui-scrub|data-scrub)\b/i.test(attrs) && !/\bid\s*=\s*["']?scrub/i.test(attrs);
  });
  const hasInteractiveButton = Array.from(markupNoScript.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)).some(m => {
    const attrs = m[1] ?? '';
    const label = (m[2] ?? '').replace(/<[^>]+>/g, '').trim();
    const isPlayOnly = /\b(?:ui-play|data-play)\b/i.test(attrs)
      || /\bid\s*=\s*["']?(?:play|toggle-?play|play-?btn)\b/i.test(attrs)
      || /^(?:▶|⏸|⏯|↻|播放|暂停|重播|播放\/暂停|play|pause|replay)$/i.test(label);
    return !isPlayOnly;
  });
  const hasDirectCanvasManipulation = /\bP\s*\.\s*(?:drag|tip|route)\s*\(/.test(scripts)
    || /\b(?:ui-hit|ui-handle)\b/.test(markupNoScript)
    || /\b(?:pointerdown|pointermove|mousedown|touchstart)\b/.test(scripts)
    || /\brole\s*=\s*["'](?:slider|tab|switch|radio)["']/i.test(markupNoScript)
    || /\bdata-(?:node|tok|tile|cell|step|mode|preset|idx|select|pick|item|layer|block)\b/i.test(markupNoScript);

  if (!hasSelectControl && !hasParamInput && !hasInteractiveButton && !hasDirectCanvasManipulation) {
    return '检测到图解仅为被动自动播放动画，缺少可由用户直接操作的交互（请增加可点击的 SVG/Canvas 元素 .ui-hit、可拖拽手柄 P.drag、悬停读数 P.tip，或参数滑块/方案对比切换，避免做成只能观看的视频）';
  }

  if (!/\b(?:addEventListener|P\s*\.\s*(?:drag|tip|timeline|route))\s*\(|\bon(?:click|change|input|key\w+|mouse\w+|pointer\w+|touch\w+|focus)\s*=/i.test(scripts + '\n' + markupNoScript)
      && !/:(?:checked|hover|focus)\b/.test(html)) {
    return '控件缺少交互事件，请让点击或输入实际改变图形与读数';
  }
  if (/<svg\b(?![^>]*\bviewBox\s*=)[^>]*\bwidth\s*=\s*["']?(?:[4-9]\d{2}|\d{4,})(?:px)?["'\s>]/i.test(markupNoScript)) {
    return '固定宽度 SVG 缺少 viewBox，窄栏会裁切；请提供 viewBox 并使用自适应宽度';
  }

  return null;
}
