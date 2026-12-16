import type { AiProtocol, ModelOption } from './protocol.ts';

export type OpenCodePlan = 'opencode' | 'opencode-go';
export const openCodeApis = {
  'chat-completions': 'openai',
  responses: 'openai-responses',
  messages: 'anthropic',
  'generate-content': 'gemini',
} as const;
export type OpenCodeProtocol = typeof openCodeApis[keyof typeof openCodeApis];
export type OpenCodeModel = ModelOption & { protocol: OpenCodeProtocol };
export type OpenCodeCatalog = Record<OpenCodePlan, OpenCodeModel[]> & { restrictedFree: number };

// Only built-in first-party endpoints may share a Console key. Never use a
// provider-supplied URL or a workspace's custom connection for dispatch.
export function openCodeBase(plan: OpenCodePlan, protocol: OpenCodeProtocol) {
  const path = protocol === 'gemini' ? 'google/v1beta' : protocol === 'anthropic' ? 'anthropic/v1' : 'openai/v1';
  return 'https://opencode.ai/inference/' + (plan === 'opencode-go' ? 'go/' : '') + path;
}

export function openCodePlan(raw?: string): OpenCodePlan | undefined {
  const base = raw?.trim().replace(/\/+$/, '');
  if (!base?.startsWith('https://opencode.ai/')) return;
  if (/^https:\/\/opencode\.ai\/(?:zen\/(?:go\/)?v1|inference\/(?:go\/)?(?:(?:openai|anthropic)\/v1|google\/v1beta|v1))$/.test(base)) {
    return base.includes('/go/') ? 'opencode-go' : 'opencode';
  }
}

export function sameOpenCodeService(a?: string, b?: string) {
  return !!openCodePlan(a) && !!openCodePlan(b);
}

export function openCodeRoute(base: string | undefined, protocol: AiProtocol, model?: OpenCodeModel) {
  const plan = openCodePlan(base);
  return plan && model ? { protocol: model.protocol, baseUrl: openCodeBase(plan, model.protocol) } : { protocol, baseUrl: base };
}
