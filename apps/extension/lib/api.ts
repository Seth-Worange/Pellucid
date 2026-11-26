import { browser } from 'wxt/browser';
import { HUB_URL } from '../../../shared/protocol.ts';
import type { RequestResult } from '../../../shared/protocol.ts';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成';

export async function storedToken(): Promise<string> {
  const { token } = await browser.storage.local.get('token');
  return typeof token === 'string' ? token : '';
}

export async function request(path: string, token: string, init: RequestInit = {}, acceptConflict = false) {
  if (!token) throw new ApiError(401, '请先在 Pellucid 侧边栏配对');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  let response: Response;
  try {
    response = await fetch(HUB_URL + path, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(15_000) });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, '本地服务未连接，请按启动命令运行本地服务');
  }
  if (!response.ok && !(acceptConflict && response.status === 409)) {
    const failure = await response.json().catch(() => null);
    throw new ApiError(response.status, failure?.message || `本地服务返回 HTTP ${response.status}`);
  }
  return response;
}

export async function api<T>(path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal): Promise<T> {
  const response = await request(path, token, { method, body: body === undefined ? undefined : JSON.stringify(body), signal });
  return response.json();
}

export function unwrap<T>(result: RequestResult<T>): T {
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

export function respond<T>(task: Promise<T>, send: (result: RequestResult<T>) => void) {
  void task.then(data => send({ ok: true, data }), error => send({ ok: false, message: errorMessage(error) }));
  return true;
}
