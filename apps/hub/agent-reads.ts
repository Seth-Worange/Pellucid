import { HttpError } from './store.ts';

// A read may be retried by the model, never by a hidden second dispatch.
// Only typed failures carry this permission. Don't forward provider messages
// or local paths as tool instructions.
function transientRead(error: unknown) {
  if (error instanceof HttpError) return [408, 503, 504].includes(error.status);
  return error instanceof Error && (error.name === 'TimeoutError' ||
    ('code' in error && error.code === 'ERR_SQLITE_ERROR' && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)));
}

class RetrievalLimit extends Error {}

export function readFailure(error: unknown, message: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (error instanceof Error && error.name === 'AbortError') throw error;
  if (error instanceof RetrievalLimit) return { error: error.message };
  if (transientRead(error)) return { error: message + '，服务暂时不可用，可用相同参数重试一次。', recovery: 'retry_once' };
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return { error: message + '，无访问权限。' };
  if (error instanceof HttpError && error.status === 429) return { error: message + '，服务限流，请使用已有证据。' };
  return { error: message };
}

type Retrieval = { result: Promise<unknown>; readers: number; cancel?: (reason: unknown) => void };

// Each AgentSession owns one pool. Only identical reads in the same turn
// may share a result. Mutating tools never enter the pool.
export class AgentReads {
  private retrievals = new Map<string, Retrieval>();
  private transientFailures = new Set<string>();
  private retrievalAttempts = 0;
  private searches = 0;

  limit(toolName: string) {
    if (toolName === 'web_search' && this.searches >= 2) return '本轮已尝试两次搜索，请根据已有证据回答';
    if (this.retrievalAttempts >= 16) return '本轮已达到检索上限，请使用已有证据回答';
  }

  // A canceled subscriber stops waiting immediately. The last subscriber also
  // cancels the underlying read. A completed cache entry survives either case.
  private async waitForRead<T>(entry: Retrieval, signal: AbortSignal): Promise<T> {
    const canceled = Promise.withResolvers<never>();
    entry.readers++;
    const onAbort = () => {
      if (--entry.readers === 0) entry.cancel?.(signal.reason);
      canceled.reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await Promise.race([entry.result, canceled.promise]);
      signal.throwIfAborted();
      return result as T;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!signal.aborted) entry.readers--;
    }
  }

  retrieve<T>(toolName: string, args: unknown[], signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const key = JSON.stringify([toolName, args]);
    const cached = this.retrievals.get(key);
    if (cached) return this.waitForRead(cached, signal);
    const limit = this.limit(toolName);
    if (limit) return Promise.reject(new RetrievalLimit(limit));
    // Even failed attempts consume a dispatch. Reserve before starting work
    // so concurrent calls and retries share the same limit.
    this.retrievalAttempts++;
    if (toolName === 'web_search') this.searches++;
    const controller = new AbortController();
    let queued = true;
    const cancel = (reason: unknown) => {
      if (this.retrievals.get(key) === entry) this.retrievals.delete(key);
      if (queued) {
        this.retrievalAttempts--;
        if (toolName === 'web_search') this.searches--;
      }
      controller.abort(reason);
    };
    const result = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      queued = false;
      return run(controller.signal);
    }).catch(err => {
      // Only transient failures release their slot for one retry. Refreshing
      // a changed source uses a different key, leaving hard denials intact.
      if (controller.signal.aborted || !transientRead(err)) throw err;
      if (this.transientFailures.has(key) || this.limit(toolName))
        throw new RetrievalLimit('本轮无法继续重试该项，请使用其他可用证据或说明缺少的依据。');
      this.transientFailures.add(key);
      if (this.retrievals.get(key) === entry) this.retrievals.delete(key);
      throw err;
    }).finally(() => { entry.cancel = undefined; });
    const entry: Retrieval = { result, cancel, readers: 0 };
    this.retrievals.set(key, entry);
    return this.waitForRead(entry, signal);
  }
}
