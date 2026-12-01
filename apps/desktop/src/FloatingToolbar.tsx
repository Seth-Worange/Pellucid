import { AnnotationToolbar } from '../../../shared/annotation-toolbar.tsx';
import type { Anchor, Annotation, HighlightColor } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';
import { usePresence } from './motion.tsx';

export type FloatingToolbarState =
  | { mode: 'create'; rect: { left: number; right: number; top: number; bottom: number }; anchor: Anchor; resolveImage?: () => Promise<Anchor> }
  | { mode: 'edit'; rect: { left: number; right: number; top: number; bottom: number }; annotation: Annotation; removeDrawing?: () => void };

interface Props {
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

export function FloatingToolbar({ locale, state: liveState, busy, onHighlight, onComment, onAskAI, onCollect, onDelete, onClose }: Props) {
  const { value: state, closing } = usePresence(liveState, 130);
  if (!state) return null;
  const snapshot = state.mode === 'create' && !!state.resolveImage;
  return <AnnotationToolbar rect={state.rect} en={locale === 'en'} busy={busy || !liveState} closing={closing}
    activeColor={state.mode === 'edit' ? state.annotation.color : undefined} onHighlight={snapshot ? undefined : onHighlight}
    onComment={onComment} commentLabel={snapshot ? L(locale, '保存为图片批注', 'Save image annotation') : undefined}
    onAsk={onAskAI} onCollect={snapshot ? undefined : onCollect} onDelete={state.mode === 'edit' ? onDelete : undefined} onClose={onClose} />;
}
