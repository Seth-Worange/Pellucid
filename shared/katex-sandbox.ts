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

export function readHostTheme(view: HTMLElement) {
  const style = getComputedStyle(view);
  const rootStyle = getComputedStyle(document.documentElement);
  const keys = [
    'card-bg', 'subbar-bg', 'input-bg', 'ink', 'ink-secondary', 'ink-muted',
    'divider', 'track', 'hover', 'sky', 'primary', 'primary-ink', 'positive', 'amber', 'rose', 'sage', 'violet',
  ];
  const colors = Object.fromEntries(keys.map(key => [key, style.getPropertyValue('--' + key).trim()]));
  const font = rootStyle.fontFamily.trim();
  const mono = rootStyle.getPropertyValue('--ui-font-mono').trim();
  return { colors, font, mono };
}
