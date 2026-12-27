import { EventSourceParserStream } from 'eventsource-parser/stream';

export class MissingChaptersError extends Error {
  readonly chapters:number[];
  constructor(message:string, chapters:number[]) {
    super(message);
    this.chapters=chapters;
  }
}

export function hubUnavailable(error: unknown) {
  return error instanceof Error && error.cause === 'hubUnavailable';
}

export async function hubRequest(path: string, token: string, init: RequestInit = {}, acceptConflict = false) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  if (!res.ok && !(acceptConflict && res.status === 409)) {
    const err = await res.json().catch(() => null);
    if (res.status===400 && Array.isArray(err?.missingChapters) && err.missingChapters.length &&
        err.missingChapters.every(Number.isSafeInteger)) throw new MissingChaptersError(err.message,err.missingChapters);
    if (res.status === 502 && err?.hubUnavailable === true) {
      throw new Error(err.message, { cause: 'hubUnavailable' });
    }
    throw new Error(err?.message || `服务返回 HTTP ${res.status}`, {cause:err?.signInError ?? err?.profileError ?? (err?.attachmentBusy ? 'attachmentBusy' : err?.attachmentIncomplete ? 'attachmentIncomplete' : undefined)});
  }
  return res;
}

export async function readHub<T>(path: string, token: string, signal?: AbortSignal): Promise<T> {
  // Only these local snapshots are safe to repeat. A login restore can wait for
  // the network, and mutations must never be replayed after a lost response.
  const snapshot = path === '/v1/status' || path === '/v1/settings' ||
    path === '/v1/cloud/status' || path === '/v1/cloud/status?startup=local';
  if (!snapshot) return (await hubRequest(path, token, { signal })).json();
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(12_000);
    try {
      const res = await hubRequest(path, token, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      return await res.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof TypeError && !timeout.aborted) {
        if (!attempt) continue;
        throw new Error('本地核心连接已断开，请重试', { cause: 'hubUnavailable' });
      }
      if (!timeout.aborted && !hubUnavailable(error)) throw error;
      if (attempt) throw timeout.aborted ? new Error('本地核心响应超时，请重试', { cause: 'hubUnavailable' }) : error;
    }
  }
}

export async function api<T>(path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal): Promise<T> {
  if (method === 'GET' && body === undefined) return readHub(path, token, signal);
  const res = await hubRequest(path, token, { method, signal, body: body === undefined ? undefined : JSON.stringify(body) });
  return res.json();
}

export async function consumeSSE<T>(response: Response, onEvent: (event: T) => void | false) {
  if (!response.body) throw new Error('模型响应无法读取');
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (onEvent(JSON.parse(value.data) as T) === false) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
