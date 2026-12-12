import { parseChatFlow } from '../../../shared/chat-flow.ts';
import { renderAnswerFigures } from '../../../shared/AnswerFigures.tsx';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import { ChatFlowView } from '../../../shared/ChatFlowView.tsx';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, ExternalLink, MessageSquare, RefreshCw } from 'lucide-react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { normalizeMathDelimiters, type Citation } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';
import { PELLUCID_IMAGE_MIME, setInternalDragActive, type DraggedImagePayload } from './imageUtils.ts';
import { AssetImage } from './PdfViewer.tsx';

const remoteImgCache = new Map<string, string>();
const remoteImgInflight = new Map<string, { promise: Promise<string>; controller: AbortController; refs: number }>();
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

function RemoteImage({
  src, alt, token, referer, locale = 'zh', onOpenExternal,
}: {
  src: string;
  alt: string;
  token?: string;
  referer?: string;
  locale?: Locale;
  onOpenExternal?: (url: string) => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string>(() => remoteImgCache.get(src) || '');
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    setFailed(false);
    const cached = retryCount === 0 ? remoteImgCache.get(src) : undefined;
    if (cached) {
      setBlobUrl(cached);
      return;
    }
    if (!token) {
      setBlobUrl(src);
      return;
    }
    let alive = true;
    let entry = retryCount === 0 ? remoteImgInflight.get(src) : undefined;
    if (!entry) {
      const controller = new AbortController();
      const params = new URLSearchParams({ url: src });
      if (referer && /^https?:\/\//i.test(referer)) params.set('referer', referer);
      const promise = fetch(`/v1/web/image?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      })
        .then(res => {
          if (!res.ok) throw new Error(String(res.status));
          return res.blob();
        })
        .then(blob => {
          const existing = remoteImgCache.get(src);
          if (existing) return existing;
          const objectUrl = URL.createObjectURL(blob);
          if (remoteImgCache.size >= 160) {
            const oldest = remoteImgCache.keys().next().value;
            if (oldest) remoteImgCache.delete(oldest);
          }
          remoteImgCache.set(src, objectUrl);
          return objectUrl;
        })
        .finally(() => {
          if (remoteImgInflight.get(src)?.promise === promise) remoteImgInflight.delete(src);
        });
      entry = { promise, controller, refs: 0 };
      remoteImgInflight.set(src, entry);
    }
    entry.refs += 1;
    const activeEntry = entry;
    activeEntry.promise.then(
      url => { if (alive) setBlobUrl(url); },
      () => { if (alive) setFailed(true); },
    );
    return () => {
      alive = false;
      activeEntry.refs -= 1;
      if (activeEntry.refs <= 0 && remoteImgInflight.get(src) === activeEntry) {
        activeEntry.controller.abort();
        remoteImgInflight.delete(src);
      }
    };
  }, [referer, retryCount, src, token]);

  if (failed) {
    return (
      <span className="remote-img-fallback muted">
        {L(locale, '图片暂无法加载', 'Image unavailable')}：{alt || src}
        <button type="button" className="md-link-btn" onClick={() => setRetryCount(c => c + 1)}>
          <RefreshCw size={11} /> {L(locale, '重试', 'Retry')}
        </button>
        {onOpenExternal && (
          <button type="button" className="md-link-btn" onClick={() => onOpenExternal(src)}>
            <ExternalLink size={11} /> {L(locale, '浏览器打开', 'Open')}
          </button>
        )}
      </span>
    );
  }
  if (!blobUrl) {
    return <span className="asset-placeholder muted">{L(locale, '正在加载图片…', 'Loading image…')}</span>;
  }
  return <img className="asset-thumb" src={blobUrl} alt={alt} onError={() => setFailed(true)} />;
}

function InteractiveImage({
  payload, locale = 'zh', onAskImage, children,
}: {
  payload: DraggedImagePayload;
  locale?: Locale;
  onAskImage?: (payload: DraggedImagePayload) => void;
  children: ReactNode;
}) {
  if (!onAskImage) return <>{children}</>;
  return (
    <span
      className="md-img-wrap"
      draggable
      onDragStart={e => {
        setInternalDragActive(true);
        e.dataTransfer.setData(PELLUCID_IMAGE_MIME, JSON.stringify(payload));
        e.dataTransfer.effectAllowed = 'copy';
      }}
      onDragEnd={() => setInternalDragActive(false)}
    >
      {children}
      <button
        type="button"
        className="md-img-ask-btn"
        draggable={false}
        title={L(locale, '附带此图片向 AI 提问（也可直接拖入聊天框）', 'Ask AI about this image (or drag into chat)')}
        onClick={e => {
          e.preventDefault();
          e.stopPropagation();
          onAskImage(payload);
        }}
      >
        <MessageSquare size={12} />
        <span>{L(locale, '问 AI', 'Ask AI')}</span>
      </button>
    </span>
  );
}

export const MathBlock = memo(function MathBlock({ expr, display }: { expr: string; display: boolean }) {
  const html = renderKatexCached(expr, display);
  return display
    ? <div className="math-block" dangerouslySetInnerHTML={{ __html: html }} />
    : <span className="math-inline" dangerouslySetInnerHTML={{ __html: html }} />;
});

function CodeBlock({ lang, code, locale = 'zh' }: { lang: string; code: string; locale?: Locale }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span className="mono">{lang || 'code'}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={() => {
            void writeClipboardText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }).catch(() => {});
          }}
        >
          {copied ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制', 'Copy')}</>}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

const ASSET_PATH = /^assets\/([a-f0-9]{64}\.(?:png|jpg|webp))$/;

function renderInline(
  raw: string,
  options: {
    token?: string;
    sourceUrl?: string;
    locale?: Locale;
    citations?: Citation[];
    onCite?: (c: Citation) => void;
    onOpenLink?: (url: string) => void;
    onOpenExternal?: (url: string) => void;
    onAskImage?: (payload: DraggedImagePayload) => void;
    allowRemoteImages?: boolean;
    normalized?: boolean;
  } = {},
): ReactNode[] {
  const text = options.normalized ? raw : normalizeMathDelimiters(raw);
  const pattern = /(\[(?:E|W)\d+\]|\[!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\]\(https?:\/\/[^)\s]+\)|!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|`[^`\n]+`|\$\$[^$\n]+?\$\$|\$(?!\s)(?:\\.|[^$\n])+?(?<!\s)\$|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  return text.split(pattern).map((part, idx) => {
    if (!part) return null;
    if (options.citations && options.onCite && /^\[(?:E|W)\d+\]$/.test(part)) {
      const c = options.citations.find(item => `[${item.id}]` === part);
      if (c) {
        return (
          <button
            key={idx}
            type="button"
            className={`reference${c.id.startsWith('W') ? ' web-ref' : ''}`}
            onClick={() => options.onCite!(c)}
          >
            {c.id}
          </button>
        );
      }
      return part;
    }
    if (part.startsWith('[![')) {
      const m = part.match(/^\[!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\]\((https?:\/\/[^)\s]+)\)$/);
      if (m) {
        const alt = m[1] || L(options.locale ?? 'zh', '图片', 'Image');
        const src = m[2]!;
        const href = m[3]!;
        const assetMatch = src.match(ASSET_PATH);
        const imgNode = assetMatch && options.token
          ? <AssetImage asset={assetMatch[1]!} token={options.token} alt={alt} locale={options.locale} />
          : options.allowRemoteImages !== false && /^https?:\/\//.test(src)
            ? <RemoteImage src={src} alt={alt} token={options.token} referer={options.sourceUrl} locale={options.locale} onOpenExternal={options.onOpenExternal} />
            : <span>[{alt}]</span>;
        return (
          <a
            key={idx}
            href={href}
            className="md-link"
            onClick={e => {
              e.preventDefault();
              if (options.onOpenExternal) options.onOpenExternal(href);
              else if (options.onOpenLink) options.onOpenLink(href);
              else window.open(href, '_blank', 'noopener,noreferrer');
            }}
          >
            {imgNode}
          </a>
        );
      }
    }
    if (part.startsWith('![')) {
      const m = part.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
      if (m) {
        const alt = m[1] || L(options.locale ?? 'zh', '图片', 'Image');
        const src = m[2]!;
        const assetMatch = src.match(ASSET_PATH);
        if (assetMatch && options.token) {
          return (
            <InteractiveImage key={idx} payload={{ asset: assetMatch[1]!, alt }} locale={options.locale} onAskImage={options.onAskImage}>
              <AssetImage asset={assetMatch[1]!} token={options.token} alt={alt} locale={options.locale} />
            </InteractiveImage>
          );
        }
        if (options.allowRemoteImages !== false && /^https?:\/\//.test(src)) {
          return (
            <InteractiveImage key={idx} payload={{ src, alt, referer: options.sourceUrl }} locale={options.locale} onAskImage={options.onAskImage}>
              <RemoteImage src={src} alt={alt} token={options.token} referer={options.sourceUrl} locale={options.locale} onOpenExternal={options.onOpenExternal} />
            </InteractiveImage>
          );
        }
        if (/^data:image\//.test(src)) {
          return (
            <InteractiveImage key={idx} payload={{ dataUrl: src, alt }} locale={options.locale} onAskImage={options.onAskImage}>
              <img className="asset-thumb" src={src} alt={alt} />
            </InteractiveImage>
          );
        }
      }
    }
    if (part.startsWith('[') && part.includes('](') && part.endsWith(')')) {
      const m = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      if (m) {
        const label = m[1]!;
        const href = m[2]!;
        return (
          <a
            key={idx}
            href={href}
            className="md-link"
            title={href}
            onClick={e => {
              e.preventDefault();
              if (options.onOpenLink) options.onOpenLink(href);
              else window.open(href, '_blank', 'noopener,noreferrer');
            }}
          >
            {label}
          </a>
        );
      }
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={idx}>{part.slice(1, -1)}</code>;
    if (part.startsWith('$$') && part.endsWith('$$') && part.length > 4) return <MathBlock key={idx} expr={part.slice(2, -2)} display={false} />;
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2) return <MathBlock key={idx} expr={part.slice(1, -1)} display={false} />;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={idx}>{renderInline(part.slice(2, -2), options)}</strong>;
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return <em key={idx}>{renderInline(part.slice(1, -1), options)}</em>;
    return part;
  });
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

function renderBlocks(
  markdown: string,
  options: {
    token?: string;
    sourceUrl?: string;
    locale?: Locale;
    citations?: Citation[];
    onCite?: (c: Citation) => void;
    onOpenLink?: (url: string) => void;
    onOpenExternal?: (url: string) => void;
    onAskImage?: (payload: DraggedImagePayload) => void;
    allowRemoteImages?: boolean;
    headingIds?: boolean;
    copyableCode?: boolean;
  } = {},
): ReactNode[] {
  const locale = options.locale ?? 'zh';
  const blocks: ReactNode[] = [];
  const lines = normalizeMathDelimiters(markdown).split(/\r?\n/);
  const inlineOpts = {
    token: options.token,
    sourceUrl: options.sourceUrl,
    locale,
    onAskImage: options.onAskImage,
    citations: options.citations,
    onCite: options.onCite,
    onOpenLink: options.onOpenLink,
    onOpenExternal: options.onOpenExternal,
    allowRemoteImages: options.allowRemoteImages,
    normalized: true,
  };
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim().split(/\s+/)[0] || '';
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) { code.push(lines[i]!); i++; }
      const closed = i < lines.length;
      i++;
      const joined = code.join('\n');
      const flow = closed && options.copyableCode && parseChatFlow(lang, joined);
      blocks.push(
        flow ? <ChatFlowView key={'flow-' + i} stages={flow} code={joined} inline={value => renderInline(value, options)} en={locale === 'en'} /> : options.copyableCode
          ? <CodeBlock key={`code-${i}`} lang={lang} code={joined} locale={locale} />
          : <pre key={`code-${i}`}>{joined}</pre>,
      );
      continue;
    }

    // Block math $$ ... $$
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blocks.push(<MathBlock key={`math-${i}`} expr={trimmed.slice(2, -2)} display />);
        i++;
        continue;
      }
      const expr: string[] = [trimmed.slice(2)];
      i++;
      while (i < lines.length && !lines[i]!.trim().endsWith('$$')) { expr.push(lines[i]!); i++; }
      if (i < lines.length) {
        const last = lines[i]!.trim();
        if (last.length > 2) expr.push(last.slice(0, -2));
        i++;
      }
      blocks.push(<MathBlock key={`math-${i}`} expr={expr.join('\n')} display />);
      continue;
    }

    // Standalone image ![alt](src) or [![alt](src)](href)
    const linkedImgMatch = trimmed.match(/^\[!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\]\((https?:\/\/[^)\s]+)\)$/);
    const imgMatch = linkedImgMatch ?? trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
    if (imgMatch) {
      const alt = imgMatch[1] || L(locale, '图片', 'Image');
      const src = imgMatch[2]!;
      const assetMatch = src.match(ASSET_PATH);
      if (assetMatch && options.token) {
        blocks.push(
          <figure key={`img-${i}`} className="md-figure">
            <InteractiveImage payload={{ asset: assetMatch[1]!, alt }} locale={locale} onAskImage={options.onAskImage}>
              <AssetImage asset={assetMatch[1]!} token={options.token} alt={alt} locale={locale} />
            </InteractiveImage>
          </figure>,
        );
      } else if (options.allowRemoteImages !== false && /^https?:\/\//.test(src)) {
        blocks.push(
          <figure key={`img-${i}`} className="md-figure">
            <InteractiveImage payload={{ src, alt, referer: options.sourceUrl }} locale={locale} onAskImage={options.onAskImage}>
              <RemoteImage src={src} alt={alt} token={options.token} referer={options.sourceUrl} locale={locale} onOpenExternal={options.onOpenExternal} />
            </InteractiveImage>
          </figure>,
        );
      } else if (/^data:image\//.test(src)) {
        blocks.push(
          <figure key={`img-${i}`} className="md-figure">
            <InteractiveImage payload={{ dataUrl: src, alt }} locale={locale} onAskImage={options.onAskImage}>
              <img className="asset-thumb" src={src} alt={alt} />
            </InteractiveImage>
          </figure>,
        );
      } else {
        blocks.push(<p key={`img-${i}`} className="muted">[{alt}: {src}]</p>);
      }
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|') && !/^\s*$/.test(lines[i]!)) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push(
        <div key={`tbl-${i}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>{headers.map((h, idx) => <th key={idx}>{renderInline(h, inlineOpts)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>{headers.map((_, cIdx) => <td key={cIdx}>{renderInline(row[cIdx] ?? '', inlineOpts)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings H1-H4
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!, inlineOpts);
      const hid = options.headingIds ? `h-${i}` : undefined;
      if (level === 1) blocks.push(<h1 key={`h-${i}`} id={hid}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={`h-${i}`} id={hid}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={`h-${i}`} id={hid}>{content}</h3>);
      else blocks.push(<h4 key={`h-${i}`} id={hid}>{content}</h4>);
      i++;
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(trimmed)) { blocks.push(<hr key={`hr-${i}`} />); i++; continue; }

    // Blockquote
    if (trimmed.startsWith('> ')) {
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('> ')) { quote.push(lines[i]!.trim().slice(2)); i++; }
      blocks.push(<blockquote key={`q-${i}`}>{renderInline(quote.join(' '), inlineOpts)}</blockquote>);
      continue;
    }

    // Bullet / Task / Ordered list (preserving up to 2 levels of nested indentation)
    if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
      const isOrdered = /^\d+\.\s+/.test(trimmed);
      const items: ReactNode[] = [];
      while (i < lines.length && /^(?:[-*+]|\d+\.)\s+/.test(lines[i]!.trim())) {
        const rawLine = lines[i]!;
        const indentSpaces = (rawLine.match(/^(\s*)/)?.[1] ?? '').replace(/\t/g, '  ').length;
        const depth = Math.min(2, Math.floor(indentSpaces / 2));
        const depthClass = depth > 0 ? `md-nested-${depth}` : '';
        const rawItem = rawLine.trim().replace(/^(?:[-*+]|\d+\.)\s+/, '');
        const task = rawItem.match(/^\[( |x|X)\]\s+(.*)$/);
        if (task) {
          const checked = task[1]!.toLowerCase() === 'x';
          items.push(
            <li key={`li-${i}`} className={`md-task${depthClass ? ` ${depthClass}` : ''}`}>
              <input type="checkbox" readOnly checked={checked} aria-label={checked ? L(locale, '已完成', 'Completed') : L(locale, '未完成', 'Incomplete')} />
              <span>{renderInline(task[2]!, inlineOpts)}</span>
            </li>,
          );
        } else {
          items.push(<li key={`li-${i}`} className={depthClass || undefined}>{renderInline(rawItem, inlineOpts)}</li>);
        }
        i++;
      }
      blocks.push(isOrdered ? <ol key={`ol-${i}`}>{items}</ol> : <ul key={`ul-${i}`}>{items}</ul>);
      continue;
    }

    // Paragraph (always advances at least one line)
    const para = [trimmed];
    i++;
    while (
      i < lines.length
      && lines[i]!.trim()
      && !/^(#{1,4}\s+|```|\$\$|>\s+|[-*]\s+|\d+\.\s+|[-*_]{3,}\s*$)/.test(lines[i]!.trim())
      && !(lines[i]!.trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      para.push(lines[i]!.trim());
      i++;
    }
    blocks.push(<p key={`p-${i}`}>{renderInline(para.join(' '), inlineOpts)}</p>);
  }

  return blocks;
}

export const DocumentMarkdown = memo(function DocumentMarkdown({
  markdown, token, citations, onCite, sourceUrl, onOpenLink, onOpenExternal, onAskImage, allowRemoteImages, locale = 'zh',
}: {
  markdown: string;
  citations?: Citation[];
  onCite?: (citation: Citation) => void;
  token?: string;
  sourceUrl?: string;
  onOpenLink?: (url: string) => void;
  onOpenExternal?: (url: string) => void;
  onAskImage?: (payload: DraggedImagePayload) => void;
  allowRemoteImages?: boolean;
  locale?: Locale;
}) {
  const cbRef = useRef({ onCite, onOpenLink, onOpenExternal, onAskImage });
  cbRef.current = { onCite, onOpenLink, onOpenExternal, onAskImage };
  const hasOnCite = Boolean(onCite);
  const hasOnOpenLink = Boolean(onOpenLink);
  const hasOnOpenExternal = Boolean(onOpenExternal);
  const hasOnAskImage = Boolean(onAskImage);

  const rendered = useMemo(() => renderBlocks(markdown, {
    token,
    citations,
    onCite: hasOnCite ? (c => cbRef.current.onCite?.(c)) : undefined,
    sourceUrl,
    onOpenLink: hasOnOpenLink ? (u => cbRef.current.onOpenLink?.(u)) : undefined,
    onOpenExternal: hasOnOpenExternal ? (u => cbRef.current.onOpenExternal?.(u)) : undefined,
    onAskImage: hasOnAskImage ? (p => cbRef.current.onAskImage?.(p)) : undefined,
    allowRemoteImages,
    locale,
    headingIds: true,
    copyableCode: true,
  }), [markdown, token, citations, sourceUrl, allowRemoteImages, locale, hasOnCite, hasOnOpenLink, hasOnOpenExternal, hasOnAskImage]);

  return <>{rendered}</>;
});

export const RichText = memo(function RichText({ text, citations, onCite, locale = 'zh', streaming = false }: { text: string; citations: Citation[]; onCite: (c: Citation) => void; locale?: Locale; streaming?: boolean }) {
  const onCiteRef = useRef(onCite);
  onCiteRef.current = onCite;
  const rendered = useMemo(() => {
    const options = { locale, citations, onCite: (c: Citation) => onCiteRef.current(c), copyableCode: true };
    return renderAnswerFigures(text, md => renderBlocks(md, options), value => renderInline(value, options), locale === 'en', streaming);
  }, [text, citations, locale, streaming]);
  return <div className="markdown">{rendered}</div>;
});
