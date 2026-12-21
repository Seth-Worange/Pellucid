// Commit the new pane widths once. Compositing the departing panel and a
// short reveal avoids resizing the PDF canvas or webview on every frame.
export function preparePaneMotion(root: HTMLElement | null | undefined, pane: 'library' | 'studio' | 'reader', left: boolean) {
  if (!root || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const readers = Array.from(root.querySelectorAll<HTMLElement>('.source-tab-panel:not([hidden]) > .reader-pane, .home-workspace'));
  const drawer = pane === 'library' ? root.querySelector<HTMLElement>('.sidebar-drawer')
    : pane === 'studio' ? root.querySelector<HTMLElement>('.source-tab-panel:not([hidden]):not([data-current=false]) .inspector-drawer') : null;
  const inner = drawer?.firstElementChild as HTMLElement | null;
  const closing = drawer?.dataset.open === 'true';
  const width = closing ? inner?.offsetWidth : 0;
  const before = readers.map(el => el.getBoundingClientRect());
  const direction = left ? -1 : 1;
  return () => {
    const animations: Animation[] = [];
    const ease = 'cubic-bezier(.2,.75,.25,1)';
    if (inner && drawer && (drawer.dataset.open === 'true') !== closing) {
      if (closing && width) {
        drawer.dataset.depart = left ? 'left' : 'right';
        drawer.style.setProperty('--depart-width', width + 'px');
      }
      const hidden = { transform: `translateX(${direction * 36}px)`, opacity: 0 };
      const shown = { transform: 'translateX(0)', opacity: 1 };
      const slide = inner.animate(closing ? [shown, hidden] : [hidden, shown], {
        duration: closing ? 156 : 204, easing: ease,
      });
      const reset = () => {
        delete drawer.dataset.depart;
        drawer.style.removeProperty('--depart-width');
      };
      slide.onfinish = reset;
      animations.push(slide);
    }
    const after = readers.map(el => el.getBoundingClientRect());
    readers.forEach((el, i) => {
      const start = before[i], end = after[i];
      if (!end.width || (start.width === end.width && start.left === end.left)) return;
      const reveal = Math.min(Math.max(0, end.width - start.width), end.width * .45);
      const dx = Math.max(-22, Math.min(22, start.left - end.left));
      animations.push(el.animate([
        { transform: `translateX(${dx}px)`, clipPath: `inset(0 ${left ? 0 : reveal}px 0 ${left ? reveal : 0}px round var(--pane-radius))` },
        { transform: 'translateX(0)', clipPath: 'inset(0 0 0 0 round var(--pane-radius))' },
      ], { duration: 204, easing: ease }));
    });
    return () => {
      for (const animation of animations) {
        animation.onfinish = null;
        animation.cancel();
      }
      if (drawer) {
        delete drawer.dataset.depart;
        drawer.style.removeProperty('--depart-width');
      }
    };
  };
}
