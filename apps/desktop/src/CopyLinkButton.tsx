import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Copy } from 'lucide-react';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import { L, type Locale } from './i18n.ts';

// A single native popover for every tab, including clipped titles.
export function TitleMenu({ locale }: { locale: Locale }) {
  const ref = useRef<HTMLDivElement>(null);
  const [title, setTitle] = useState('');
  useEffect(() => {
    const popup = ref.current!;
    const controller = new AbortController();
    const target = (event: Event) => event.target instanceof Element
      ? event.target.closest<HTMLElement>('[data-copy-title]') : null;
    document.addEventListener('contextmenu', e => {
      const el = target(e);
      if (!el?.dataset.copyTitle) return;
      e.preventDefault();
      setTitle(el.dataset.copyTitle);
      popup.style.left = Math.max(8, Math.min(e.clientX, innerWidth - 198)) + 'px';
      popup.style.top = Math.max(8, Math.min(e.clientY, innerHeight - 62)) + 'px';
      if (!popup.matches(':popover-open')) popup.showPopover();
      popup.querySelector('button')?.focus();
    }, { signal: controller.signal });
    document.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'c' || !window.getSelection()?.isCollapsed) return;
      const el = target(e);
      if (!el?.dataset.copyTitle) return;
      e.preventDefault();
      void writeClipboardText(el.dataset.copyTitle).catch(() => {});
    }, { signal: controller.signal });
    return () => controller.abort();
  }, []);
  return <div ref={ref} popover="auto" className="title-copy-menu">
    <CopyLinkButton url={title} locale={locale} className="tool-btn" copyTitle />
  </div>;
}

export function CopyLinkButton({ url, locale, className, iconOnly = false, copyTitle }: {
  url: string; locale: Locale; className?: string; iconOnly?: boolean; copyTitle?: boolean;
}) {
  return <CopyTextButton text={url} locale={locale} className={className} iconOnly={iconOnly} copyTitle={copyTitle}
    label={copyTitle ? L(locale, '复制标题', 'Copy title') : L(locale, '复制链接', 'Copy link')} />;
}

export function CopyTextButton({ text, locale, label: action, className, iconOnly = false, copyTitle }: {
  text: string; locale: Locale; label: string; className?: string; iconOnly?: boolean; copyTitle?: boolean;
}) {
  const [result, setResult] = useState<{ text: string; copied: boolean }>();
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => {
      if (copyTitle && result.copied && result.text === text) document.querySelector<HTMLElement>('.title-copy-menu:popover-open')?.hidePopover();
      setResult(undefined);
    }, copyTitle ? 700 : 1800);
    return () => window.clearTimeout(timer);
  }, [result, copyTitle, text]);

  const copied = result?.text === text ? result.copied : undefined;
  const label = copied === undefined ? action
    : copied ? L(locale, '已复制', 'Copied') : L(locale, '复制失败，重试', 'Copy failed, retry');
  const Icon = copied === undefined ? Copy : copied ? Check : CircleAlert;
  return <button type="button" className={className} disabled={!text.trim()} data-copied={copied}
    title={iconOnly ? label : undefined} aria-label={label} aria-live="polite"
    onClick={async event => {
      event.stopPropagation();
      try {
        await writeClipboardText(text);
        setResult({ text, copied: true });
      } catch {
        setResult({ text, copied: false });
      }
    }}>
    <Icon size={13} strokeWidth={1.8} aria-hidden="true" />{!iconOnly && label}
  </button>;
}
