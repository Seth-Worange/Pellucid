import { MAX_IMAGE_BYTES, blobToUploadableDataUrl, encodeImage } from '../../../shared/chat-image.ts';
export { blobToUploadableDataUrl };

export const PELLUCID_IMAGE_MIME = 'application/x-pellucid-image';


export interface DraggedImagePayload {
  asset?: string;
  src?: string;
  alt?: string;
  referer?: string;
  dataUrl?: string;
}

// Shared drag state so the top-level app shell never mistakes in-app or webview drags for file imports.
let activeInternalDrag = false;
let activeWebviewImageDrag: DraggedImagePayload | null = null;

export function setInternalDragActive(active: boolean) {
  activeInternalDrag = active;
}

export function isInternalDragActive(): boolean {
  return activeInternalDrag || activeWebviewImageDrag !== null;
}

export function setWebviewImageDrag(payload: DraggedImagePayload | null) {
  activeWebviewImageDrag = payload;
}

export function parseImageDragData(dt: DataTransfer): DraggedImagePayload | null {
  try {
    const raw = dt.getData(PELLUCID_IMAGE_MIME);
    if (raw) {
      const parsed = JSON.parse(raw) as DraggedImagePayload;
      if (parsed && (parsed.asset || parsed.src || parsed.dataUrl)) return parsed;
    }
  } catch { /* ignore */ }

  if (activeWebviewImageDrag && (activeWebviewImageDrag.src || activeWebviewImageDrag.dataUrl || activeWebviewImageDrag.asset)) {
    return activeWebviewImageDrag;
  }

  // Fallback for images dragged from inside a webview or external browser
  const html = dt.getData('text/html');
  if (html) {
    const srcMatch = html.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (srcMatch?.[1]) {
      const altMatch = html.match(/<img[^>]+alt=["']([^"']*)["']/i);
      const src = srcMatch[1].replace(/&amp;/g, '&');
      if (/^(?:https?:|data:image\/)/i.test(src)) {
        return { src, alt: altMatch?.[1] || '' };
      }
    }
  }

  const uri = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim().split(/\r?\n/)[0]?.trim() || '';
  if (/^https?:\/\/\S+\.(?:png|jpe?g|webp|gif|bmp|avif)(?:[?#].*)?$/i.test(uri)) {
    return { src: uri };
  }

  return null;
}

export function looksLikeImageDrag(dt: DataTransfer): boolean {
  if (activeWebviewImageDrag) return true;
  if (dt.types.includes(PELLUCID_IMAGE_MIME)) return true;
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) return true;
    }
  }
  return false;
}

export async function remoteUrlToDataUrl(src: string, token: string, referer?: string): Promise<string> {
  if (src.startsWith('data:image/')) {
    const comma = src.indexOf(',');
    if (/^data:image\/(?:png|jpeg|webp);base64,$/i.test(src.slice(0, comma + 1))) {
      const padding = src.endsWith('==') ? 2 : src.endsWith('=') ? 1 : 0;
      if ((src.length - comma - 1) * 3 / 4 - padding <= MAX_IMAGE_BYTES) return src;
    }
    return encodeImage(src);
  }
  const params = new URLSearchParams({ url: src });
  if (referer && /^https?:\/\//i.test(referer)) params.set('referer', referer);
  const res = await fetch(`/v1/web/image?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`图片获取失败 (HTTP ${res.status})`);
  const blob = await res.blob();
  return blobToUploadableDataUrl(blob);
}

export async function uploadImageAsset(dataUrl: string, token: string): Promise<string> {
  const res = await fetch('/v1/assets', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ dataUrl }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.message || `图片上传失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { asset: string };
  return data.asset;
}
