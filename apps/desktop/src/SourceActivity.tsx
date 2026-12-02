import { Highlighter, MessageSquare } from 'lucide-react';
import type { SourceSummary } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';

export function SourceActivity({ item, locale }: { item: Pick<SourceSummary, 'annotationCount' | 'turnCount'>; locale: Locale }) {
  const hasAnnotations = item.annotationCount > 0;
  const hasChat = (item.turnCount ?? 0) > 0;
  if (!hasAnnotations && !hasChat) return null;

  const annotations = L(locale, '有批注', 'Has annotations');
  const chat = L(locale, '有问答', 'Has chat history');
  return (
    <span className="source-activity">
      {hasAnnotations && (
        <span role="img" aria-label={annotations} title={annotations}>
          <Highlighter size={13} strokeWidth={1.7} aria-hidden="true" />
        </span>
      )}
      {hasChat && (
        <span role="img" aria-label={chat} title={chat}>
          <MessageSquare size={13} strokeWidth={1.7} aria-hidden="true" />
        </span>
      )}
    </span>
  );
}
