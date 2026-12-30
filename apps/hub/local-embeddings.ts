import { Agent, request } from 'undici';

export type Embed = (inputs: readonly string[], signal: AbortSignal) => Promise<Float32Array[]>;

const MAX_RESPONSE = 2 * 1024 * 1024;

function decode(payload: unknown, count: number) {
  if (!payload || typeof payload !== 'object' || 'error' in payload || !('data' in payload) ||
      !Array.isArray(payload.data) || payload.data.length !== count) throw new Error('Invalid embedding count');
  const vectors = new Array<Float32Array>(count);
  const dimension = payload.data[0]?.embedding?.length;
  for (const item of payload.data) {
    const index = item?.index;
    const values = item?.embedding;
    if (!Number.isInteger(index) || index < 0 || index >= count || vectors[index]) throw new Error('Invalid embedding index');
    if (!Array.isArray(values) || values.length !== dimension || dimension > 4096 ||
        !values.every(Number.isFinite)) throw new Error('Invalid embedding vector');
    const norm = Math.hypot(...values);
    if (!norm || !Number.isFinite(norm)) throw new Error('Invalid embedding norm');
    vectors[index] = Float32Array.from(values, n => n / norm);
  }
  return vectors;
}

export function localEmbeddings(env: NodeJS.ProcessEnv) {
  const model = env.PELLUCID_E5_MODEL?.trim();
  const port = env.PELLUCID_E5_PORT?.trim();
  if (!model || model.length > 256 || !/^\w[\w.+-]*(?:[/:]\w[\w.+-]*)*$/.test(model)) return;
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return;
  const endpoint = 'http://127.0.0.1:' + port + '/v1/embeddings';
  // Keep document text off the app's HTTP proxy and the global dispatcher.
  // undici.request does not follow redirects or decompress responses.
  const direct = new Agent({ maxResponseSize: MAX_RESPONSE });
  const embed: Embed = async (inputs, signal) => {
    signal.throwIfAborted();
    const count = inputs.length;
    if (!Array.isArray(inputs) || !count || count > 32) throw new Error('Invalid local embedding batch');
    for (const s of inputs) {
      if (typeof s !== 'string' || s.length > 1800 || !s.trim()) throw new Error('Invalid local embedding batch');
    }
    const { statusCode, headers, body } = await request(endpoint, {
      dispatcher: direct, method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
      body: JSON.stringify({ model, input: inputs, encoding_format: 'float' }),
    });
    if (statusCode !== 200 || Number(headers['content-length']) > MAX_RESPONSE) {
      // Destroying an unread undici body emits a separate AbortError.
      body.on('error', () => {}).destroy();
      throw new Error('Local embedding service rejected the request');
    }
    const payload = await body.json().catch(() => {
      signal.throwIfAborted();
      throw new Error('Invalid local embedding response');
    });
    signal.throwIfAborted();
    return decode(payload, count);
  };
  return Object.assign(embed, { close: () => direct.destroy() });
}
