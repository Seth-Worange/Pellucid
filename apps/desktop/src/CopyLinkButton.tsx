import { useEffect, useState } from 'react';
import { Check, CircleAlert, Copy } from 'lucide-react';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import { L, type Locale } from './i18n.ts';

export function CopyLinkButton({ url, locale, className, iconOnly = false }: {
  url: string; locale: Locale; className?: string; iconOnly?: boolean;
}) {
  const [result, setResult] = useState<{ url: string; copied: boolean }>();
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [result]);

  const copied = result?.url === url ? result.copied : undefined;
  const label = copied === undefined ? L(locale, '复制链接', 'Copy link')
    : copied ? L(locale, '已复制', 'Copied') : L(locale, '复制失败，重试', 'Copy failed, retry');
  const Icon = copied === undefined ? Copy : copied ? Check : CircleAlert;
  return <button type="button" className={className} disabled={!url.trim()}
    title={iconOnly ? label : undefined} aria-label={label} aria-live="polite"
    onClick={async event => {
      event.stopPropagation();
      try {
        await writeClipboardText(url);
        setResult({ url, copied: true });
      } catch {
        setResult({ url, copied: false });
      }
    }}>
    <Icon size={13} strokeWidth={1.8} aria-hidden="true" />{!iconOnly && label}
  </button>;
}
