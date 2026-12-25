export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('无法读取图片数据'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Ensures any image Blob (including gif/svg/avif/bmp) is converted to a PNG/JPEG/WebP dataUrl
 * accepted by Hub's POST /v1/assets endpoint.
 */
export async function blobToUploadableDataUrl(blob: Blob): Promise<string> {
  const supported = blob.type === 'image/png' || blob.type === 'image/jpeg' || blob.type === 'image/webp';
  if (supported && blob.size <= MAX_IMAGE_BYTES) {
    return readBlobAsDataUrl(blob);
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await encodeImage(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function encodeImage(src: string): Promise<string> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片解码失败'));
    el.src = src;
  });
  const maxDim = 2048;
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
  const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('画布初始化失败');
  ctx.drawImage(img, 0, 0, w, h);
  for (const format of ['image/png', 'image/jpeg']) {
    const encoded = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, format, 0.85));
    if (encoded && encoded.size <= MAX_IMAGE_BYTES) return readBlobAsDataUrl(encoded);
  }
  throw new Error('图片压缩后仍超过 5 MB');
}
