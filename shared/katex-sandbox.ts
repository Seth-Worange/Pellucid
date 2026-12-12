export interface KatexSandboxPayload {
  js: string;
  css: string;
}

let cached: Promise<KatexSandboxPayload | null> | null = null;

/**
 * Fetches the local offline KaTeX bundle (JS + WOFF2-inlined CSS) once per session
 * so opaque-origin `reading-lab.html` iframes can render crisp publication-grade LaTeX
 * without weakening `sandbox="allow-scripts"` or touching the network.
 */
export function loadKatexSandbox(): Promise<KatexSandboxPayload | null> {
  if (!cached) {
    cached = fetch('/assets/katex-sandbox.json')
      .then(res => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (
          data && typeof data === 'object'
          && typeof (data as KatexSandboxPayload).js === 'string'
          && typeof (data as KatexSandboxPayload).css === 'string'
        ) {
          return data as KatexSandboxPayload;
        }
        cached = null;
        return null;
      })
      .catch(() => {
        cached = null;
        return null;
      });
  }
  return cached;
}
