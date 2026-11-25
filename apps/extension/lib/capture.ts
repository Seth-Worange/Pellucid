import { Readability } from '@mozilla/readability';
import Turndown from 'turndown';
import { MAX_ARCHIVE_CHARS, type Capture } from '../../../shared/protocol.ts';

const converter = new Turndown({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

export function capturePage(selection?: string): Capture {
  const clone = document.cloneNode(true) as Document;
  const article = new Readability(clone, { serializer: element => element }).parse();
  const fallback = document.querySelector('article, main') ?? document.body;
  const root = (article?.content ?? fallback.cloneNode(true)) as HTMLElement;
  root.querySelectorAll('script,style,iframe,object,form,noscript,template,[hidden],[aria-hidden="true"]').forEach(element => element.remove());
  for (const element of root.querySelectorAll('a[href], img[src]')) {
    const name = element.tagName === 'A' ? 'href' : 'src';
    try {
      const url = new URL(element.getAttribute(name)!, document.baseURI);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) element.removeAttribute(name);
      else element.setAttribute(name, url.href);
    } catch {
      element.removeAttribute(name);
    }
  }
  const body = converter.turndown(root).trim() || selection || document.title.trim();
  if (!body) throw new Error('此网页没有可归档的正文');
  return {
    url: location.href, title: (article?.title || document.title || location.hostname).trim().slice(0, 400),
    markdown: body.length > MAX_ARCHIVE_CHARS ? `${body.slice(0, MAX_ARCHIVE_CHARS - 18)}\n\n（达到归档长度上限）` : body,
  };
}
