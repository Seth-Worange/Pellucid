import { EventSourceParserStream } from 'eventsource-parser/stream';

export async function hubRequest(path: string, token: string, init: RequestInit = {}, acceptConflict = false) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  if (!res.ok && !(acceptConflict && res.status === 409)) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.message || `服务返回 HTTP ${res.status}`, {cause:err?.signInError ?? err?.profileError ?? (err?.attachmentBusy ? 'attachmentBusy' : undefined)});
  }
  return res;
}

export async function readHub<T>(path: string, token: string, signal?: AbortSignal): Promise<T> {
  return (await hubRequest(path, token, { signal })).json();
}

export async function api<T>(path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  if (method === 'GET' && body === undefined) return readHub(path, token);
  const res = await hubRequest(path, token, { method, body: body === undefined ? undefined : JSON.stringify(body) });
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
