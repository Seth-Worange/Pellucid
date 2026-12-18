import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { DocumentMarkdown } from './MarkdownView.tsx';
import { L, type Locale } from './i18n.ts';
import './print-note.css';

// Render the entire snapshot, not the editor's virtualized viewport.
export async function printNote(title: string, body: string, locale: Locale, token: string, save: () => Promise<string | null>) {
  if (document.querySelector('.note-print-sheet')) throw Error(L(locale, '正在导出', 'Export in progress'));
  const sheet = document.createElement('article');
  sheet.className = 'note-print-sheet prose';
  sheet.setAttribute('aria-hidden', 'true');
  document.body.append(sheet);
  const root = createRoot(sheet);
  try {
    if (body.includes('$')) await import('./MathContent.tsx');
    flushSync(() => root.render(<>
      {!/^#\s+\S/.test(body.trimStart()) && <h1>{title}</h1>}
      <DocumentMarkdown markdown={body} token={token} locale={locale} allowRemoteImages={false}/>
    </>));
    const until = performance.now() + 15000;
    while (sheet.querySelector('.asset-placeholder, [aria-busy="true"]')) {
      if (performance.now() >= until) throw Error(L(locale, '请检查图片或公式是否能正常显示', 'Check images and formulas before exporting'));
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    await Promise.all(Array.from(sheet.querySelectorAll('img'), image => image.decode()));
    await document.fonts.ready;
    document.body.classList.add('printing-note');
    return await save();
  } finally {
    document.body.classList.remove('printing-note');
    root.unmount();
    sheet.remove();
  }
}
