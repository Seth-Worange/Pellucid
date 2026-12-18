import { useEffect, useState } from 'react';
import { L, type Locale } from './i18n.ts';

// Cache compressed bytes only. Each mounted consumer owns and revokes its object URL.
const cache = new Map<string, Blob>();
const pending = new Map<string, { promise: Promise<Blob>; controller: AbortController; refs: number }>();
const maxBytes = 32 * 1024 * 1024;
let cachedBytes = 0;

function remember(key: string, blob: Blob) {
  if (blob.size > maxBytes) return;
  cachedBytes += blob.size - (cache.get(key)?.size ?? 0);
  cache.delete(key);
  cache.set(key, blob);
  while (cache.size > 96 || cachedBytes > maxBytes) {
    const oldest = cache.keys().next().value!;
    cachedBytes -= cache.get(oldest)!.size;
    cache.delete(oldest);
  }
}

export function useReaderImage(path: string, token?: string, attempt = 0) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setSrc('');
    if (!token) { setSrc(path); return; }
    const cached = !attempt && cache.get(path);
    if (cached) {
      const url = URL.createObjectURL(cached);
      setSrc(url);
      return () => URL.revokeObjectURL(url);
    }

    let entry = pending.get(path);
    if (!entry) {
      const controller = new AbortController();
      const promise = fetch(path, { signal: controller.signal, headers: { Authorization: 'Bearer ' + token } })
        .then(res => {
          if (!res.ok) throw new Error(String(res.status));
          return res.blob();
        })
        .then(blob => {
          if (!controller.signal.aborted) remember(path, blob);
          return blob;
        })
        .finally(() => { if (pending.get(path)?.promise === promise) pending.delete(path); });
      entry = { promise, controller, refs: 0 };
      pending.set(path, entry);
    }
    entry.refs++;
    let active = true, url = '';
    entry.promise.then(blob => {
      if (!active) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }, () => { if (active) setFailed(true); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
      if (--entry.refs === 0 && pending.get(path) === entry) {
        pending.delete(path);
        entry.controller.abort();
      }
    };
  }, [path, token, attempt]);
  return { src, failed, setFailed };
}

export function AssetImage({ asset, token, locale = 'zh', alt, onLoad, width }: {
  width?: string;
  asset: string; token: string; locale?: Locale; alt?: string; onLoad?: () => void;
}) {
  const { src, failed, setFailed } = useReaderImage('/v1/assets/' + asset, token);
  if (failed || !src) {
    return (
      <div className="asset-placeholder muted">
        {failed ? L(locale, '截图加载失败，请重新预览', 'Failed to load snapshot') : L(locale, '加载截图中…', 'Loading snapshot…')}
      </div>
    );
  }
  return <img className="asset-thumb" style={width ? {width} : undefined} src={src} alt={alt || L(locale, 'PDF 区域截图', 'PDF region snapshot')} onLoad={onLoad} onError={() => setFailed(true)} />;
}
