import { AnnotationToolbar } from '../../../shared/annotation-toolbar.tsx';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import { useEffect, useState } from 'react';
import type { Anchor, Annotation, HighlightColor, TranslationResult } from '../../../shared/protocol.ts';
import { lookupMessage, translationLookup } from '../../../shared/translation-web.ts';
import { L, type Locale } from './i18n.ts';
import { usePresence } from '../../../shared/motion.tsx';

export type FloatingToolbarState =
  | { mode: 'create'; rect: { left: number; right: number; top: number; bottom: number }; anchor: Anchor; rewrite?: () => void; resolveImage?: () => Promise<Anchor> }
  | { mode: 'edit'; rect: { left: number; right: number; top: number; bottom: number }; annotation: Annotation; removeDrawing?: () => void };

interface Props {
  translationToken?: string;
  onOpenExternal: (url: string) => void;
  locale: Locale;
  state: FloatingToolbarState | null;
  busy: boolean;
  onHighlight: (color: HighlightColor) => void;
  onComment: () => void;
  onAskAI: () => void;
  onCollect?: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function FloatingToolbar({ locale, state: liveState, translationToken, onOpenExternal, busy, onHighlight, onComment, onAskAI, onCollect, onDelete, onClose }: Props) {
  const { value: state, closing } = usePresence(liveState, 130);
  const text = translationToken && liveState?.mode === 'create' && !liveState.resolveImage && !liveState.anchor.imageAsset && !liveState.anchor.shape ? liveState.anchor.exact.trim() : '';
  const [result, setResult] = useState<{ text: string; value: TranslationResult; copyFailed?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setResult(undefined);
    if (!text || !translationToken) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch('/v1/translate', { method: 'POST', headers: { Authorization: 'Bearer ' + translationToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }), signal: controller.signal });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message);
        if (!controller.signal.aborted) setResult({ text, value: data });
      } catch (err) {
        if (!controller.signal.aborted) setResult({ text, value: { translation: err instanceof Error ? err.message : L(locale, '翻译暂不可用', 'Translation unavailable') } });
      }
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [text, translationToken, locale, attempt]);
  if (!state) return null;
  function translationContent() {
    if (!text) return;
    if (result?.text !== text) return L(locale, '翻译中…', 'Translating…');
    if ('translation' in result.value) return result.value.translation;
    const link = translationLookup(result.value.lookup, text, locale === 'en');
    const reason = result.value.reason;
    return <><span>{lookupMessage(reason, locale === 'en')}</span><div className="translation-actions">
      {reason !== 'no-entry' && reason !== 'verification' && <button className="translation-lookup" type="button" onClick={() => setAttempt(n => n + 1)}>{L(locale, '重试', 'Retry')}</button>}
      <button className="translation-lookup" type="button" onClick={async () => {
      if (link.copy && !result.copyFailed) {
        try { await writeClipboardText(text); }
        catch { setResult(current => current === result ? { ...current, copyFailed: true } : current); return; }
      }
      onOpenExternal(link.url);
    }}>{result.copyFailed ? L(locale, '无法复制 · 打开网页', 'Copy unavailable · Open website') : link.label} ↗</button></div></>;
  }
  const snapshot = state.mode === 'create' && !!state.resolveImage;
  return <AnnotationToolbar rect={state.rect} en={locale === 'en'} busy={busy || !liveState} closing={closing}
    translation={translationContent()}
    activeColor={state.mode === 'edit' ? state.annotation.color : undefined} onHighlight={snapshot ? undefined : onHighlight}
    onComment={onComment} commentLabel={snapshot ? L(locale, '保存为图片批注', 'Save image annotation') : undefined}
    onRewrite={state.mode === 'create' ? state.rewrite : undefined} dismissOnScroll={state.mode === 'create' ? state.anchor.note : state.annotation.anchor.note}
    onAsk={onAskAI} onCollect={snapshot ? undefined : onCollect} onDelete={state.mode === 'edit' ? onDelete : undefined} onClose={onClose} />;
}
