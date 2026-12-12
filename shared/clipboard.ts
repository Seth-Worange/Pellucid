/** The desktop workbench uses its own clipboard bridge. Browser clients use the Web API. */
export async function writeClipboardText(text: string): Promise<void> {
  const { pellucidDesktop } = window as Window & { pellucidDesktop?: { copyText?: (value: string) => Promise<void> } };
  if (pellucidDesktop?.copyText) return pellucidDesktop.copyText(text);
  await navigator.clipboard.writeText(text);
}
