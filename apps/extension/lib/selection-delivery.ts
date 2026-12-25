import type { RequestResult } from '../../../shared/protocol.ts';

// Only retry opening a question draft. Retrying a capture or a model request
// could duplicate data or spend quota.
export async function deliverSelection(send: () => Promise<RequestResult<unknown> | undefined>) {
  for (const delay of [0, 100, 350]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    let result;
    try {
      result = await send();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/context invalidated/i.test(message)) throw Error('扩展已更新，请刷新网页后重试');
      if (!/receiving end|establish connection|message (port|channel).*closed|disconnected/i.test(message)) throw err;
      continue;
    }
    if (!result) continue;
    if (!result.ok) throw Error(result.message);
    return;
  }
  throw Error('未能唤起扩展，请刷新网页后重试');
}
