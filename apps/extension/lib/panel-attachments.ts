import { createContext, useEffect, useRef } from 'react';
import { attachments } from '../../../shared/chat-attachments.ts';
import { blobToUploadableDataUrl } from '../../../shared/chat-image.ts';
import { imageAttachmentAnchor, type ChatSelection, type Turn } from '../../../shared/protocol.ts';
import { api, request } from './api';

export const PanelImages = createContext<ReadonlyMap<string, string> | null>(null);

// Keep local file previews scoped to this panel. Only a saved conversation
// commits files to the Hub. Temporary messages carry their own image bytes.
export function usePanelImages(token: string, draft: ChatSelection | undefined,
  pending: ChatSelection | undefined, temporary: Turn[], attaching: boolean,
  parked: (ChatSelection | undefined)[]) {
  const files = useRef(new Map<string, string>()).current;
  useEffect(() => {
    if (attaching || !files.size) return;
    const used = new Set([draft, pending, ...temporary.map(t => t.selection), ...parked]
      .flatMap(attachments).map(a => a.imageAsset));
    for (const name of files.keys()) if (!used.has(name)) files.delete(name);
  }, [draft, pending, temporary, attaching, files, parked]);

  async function preview(file: File) {
    const data = await blobToUploadableDataUrl(file);
    const comma = data.indexOf(',');
    const bytes = Uint8Array.from(atob(data.slice(comma + 1)), ch => ch.charCodeAt(0));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    const name = hex + '.' + data.slice(11, data.indexOf(';')).replace('jpeg', 'jpg');
    files.set(name, data);
    return imageAttachmentAnchor(name, file.name || '图片');
  }

  async function prepare(selection: ChatSelection | undefined, quick: boolean, signal: AbortSignal) {
    const temporaryImages: string[] = [];
    for (const { imageAsset: name } of attachments(selection)) {
      if (!name) continue;
      const dataUrl = files.get(name);
      if (quick) {
        temporaryImages.push(dataUrl ?? await blobToUploadableDataUrl(await (await request('/v1/assets/' + name, token, { signal })).blob()));
      } else if (dataUrl) {
        const saved = await api<{ asset: string }>('/v1/assets', token, { dataUrl }, 'POST', signal);
        if (saved.asset !== name) throw Error('图片内容已变更，请重新添加');
      }
    }
    return temporaryImages.length ? { temporaryImages } : {};
  }

  return { files, preview, prepare };
}
