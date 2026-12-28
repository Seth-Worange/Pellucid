/**
 * Pellucid glass. CSS supplies the filtered backdrop, tint, highlights and ink.
 * A cached nine-slice map (inspired by kubai087/glasswork) refracts that same
 * backdrop continuously across the surface. The SVG lives in its own tree scope.
 */
import { lensLayout, lensTiles } from './glass-optics.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const LENS_MIN_PX = 24;
const SETTLE_MS = 140;
const TILE_CACHE_MAX = 64;

export type LiquidGlassPreset = 'modal' | 'toolbar' | 'popover' | 'chip' | 'control' | 'navigation';

export interface LiquidGlassPresetConfig {
  rim: number;
  /** Whether this surface can auto-flip light/dark ink by sampling background luminance < 0.5 */
  autoFlipKind: boolean;
  /** Whether to sample background complexity to modulate density/keep/floor */
  sampleBackdrop: boolean;
  trackPointer: boolean;
}

export const LIQUID_GLASS_PRESETS: Record<LiquidGlassPreset, LiquidGlassPresetConfig> = {
  modal: {
    rim: 44,
    autoFlipKind: false,
    sampleBackdrop: true,
    trackPointer: true,
  },
  toolbar: {
    rim: 44,
    autoFlipKind: true,
    sampleBackdrop: true,
    trackPointer: true,
  },
  popover: {
    rim: 36,
    autoFlipKind: false,
    sampleBackdrop: true,
    trackPointer: true,
  },
  // Persistent controls sit over the app's own palette. They don't need a
  // page pixel readback or automatic ink switching on every layout change.
  navigation: {
    rim: 0,
    autoFlipKind: false,
    sampleBackdrop: false,
    trackPointer: true,
  },
  control: {
    rim: 24,
    autoFlipKind: false,
    sampleBackdrop: false,
    trackPointer: true,
  },
  chip: {
    rim: 28,
    autoFlipKind: true,
    sampleBackdrop: true,
    trackPointer: false,
  },
};

// Only open native popovers should allocate a controller entry. A large
// library has one dormant actions menu per row.
export const LIQUID_GLASS_SELECTOR = '[data-liquid-glass]:not([hidden], [data-visible="false"]):is(:not([popover]), :popover-open)';

export function inferLiquidGlassPreset(el: HTMLElement): LiquidGlassPreset {
  const preset = el.dataset.liquidGlass as LiquidGlassPreset | undefined;
  return preset && Object.hasOwn(LIQUID_GLASS_PRESETS, preset) ? preset : 'popover';
}

export function isLensSupported(): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
  if (!CSS.supports('backdrop-filter', 'url(#a)')) return false;
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent;
    if (/Firefox\//.test(ua)) return false;
    if (/Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Electron\//.test(ua)) return false;
  }
  return true;
}

interface TileBundle {
  size: number;
  urls: string[];
}

const tileCache = new Map<string, Promise<TileBundle>>();

function getLensTiles(radius: number, bezel: number): Promise<TileBundle> {
  const key = `${radius}:${bezel}`;
  const hit = tileCache.get(key);
  if (hit) {
    tileCache.delete(key);
    tileCache.set(key, hit);
    return hit;
  }

  const tiles = lensTiles(radius, bezel);
  // Use data URLs (safe under `img-src data:` CSP in Electron & Chrome MV3) and pre-decode before attaching.
  const entry = Promise.all(tiles.map(async tile => {
    const canvas = document.createElement('canvas');
    canvas.width = tile.width;
    canvas.height = tile.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    const imgData = ctx.createImageData(tile.width, tile.height);
    imgData.data.set(tile.data);
    ctx.putImageData(imgData, 0, 0);
    const url = canvas.toDataURL('image/png');
    const decoded = new Image();
    decoded.src = url;
    await decoded.decode().catch(() => {});
    return url;
  })).then(urls => ({ size: radius, urls }));

  tileCache.set(key, entry);
  while (tileCache.size > TILE_CACHE_MAX) {
    const oldest = tileCache.keys().next().value;
    if (oldest) tileCache.delete(oldest);
  }
  return entry;
}

/* ========== Background Luminance & Complexity Adaptation (glasswork adapt.js) ========== */

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const smoothstep = (v: number) => {
  const a = clamp(v, 0, 1);
  return a * a * (3 - 2 * a);
};
const luma = ([r, g, b]: [number, number, number]) => (r * 0.299 + g * 0.587 + b * 0.114) / 255;
const chroma = ([r, g, b]: [number, number, number]) => (Math.max(r, g, b) - Math.min(r, g, b)) / 255;

const TEXT_CONTRAST = 4.5;
const MAX_FLOOR = 0.72;
const INK_RGB: Record<'light' | 'dark', [number, number, number]> = {
  light: [245, 245, 247],
  dark: [29, 29, 31],
};

function linearChannel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function grayRgb(level: number): [number, number, number] {
  const v = Math.round(clamp(level, 0, 1) * 255);
  return [v, v, v];
}

/** Pick 'light' ink (dark glass) when average luminance < 0.5, with ±0.05 hysteresis band. */
export function pickAdaptiveKind(luminance: number, previous?: 'light' | 'dark', threshold = 0.5, band = 0.05): 'light' | 'dark' {
  // Returns glass kind ('dark' glass has light ink; 'light' glass has dark ink).
  const prevInk = previous === 'dark' ? 'light' : previous === 'light' ? 'dark' : undefined;
  const shift = prevInk === 'light' ? band : prevInk === 'dark' ? -band : 0;
  return luminance < threshold + shift ? 'dark' : 'light';
}

export function adaptMaterial(
  sample: { luminance: number; texture: number; color: [number, number, number] },
  glassKind: 'light' | 'dark',
): { density: number; keep: number; floor: number } {
  const ink: 'light' | 'dark' = glassKind === 'dark' ? 'light' : 'dark';
  const near = ink === 'dark'
    ? smoothstep((0.8 - sample.luminance) / 0.35)
    : smoothstep((sample.luminance - 0.12) / 0.4);
  const c = chroma(sample.color);
  const density = clamp(near * 0.55 + sample.texture * 0.7 + c * 0.3, 0, 1);
  const keep = clamp(1 - c * 0.75, 0.45, 1);

  const tintLevel = glassKind === 'dark' ? 20 / 255 : 1;
  const spread = clamp(sample.texture, 0, 1) / 2;
  const mean = clamp(sample.luminance, 0, 1);
  const backdrop = ink === 'light' ? Math.min(1, mean + spread) : Math.max(0, mean - spread);
  const reads = (alpha: number) => contrastRatio(INK_RGB[ink], grayRgb(backdrop + (tintLevel - backdrop) * alpha)) >= TEXT_CONTRAST;

  let floor = 0;
  if (!reads(0)) {
    if (!reads(MAX_FLOOR)) {
      floor = MAX_FLOOR;
    } else {
      let low = 0;
      let high = MAX_FLOOR;
      for (let step = 0; step < 14; step += 1) {
        const mid = (low + high) / 2;
        if (reads(mid)) high = mid;
        else low = mid;
      }
      floor = high;
    }
  }

  return { density, keep, floor };
}

function parseRgbString(str: string): [number, number, number, number] | null {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i.exec(str);
  if (!m) return null;
  let a = 1;
  if (m[4] !== undefined) {
    a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  }
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number.isFinite(a) ? clamp(a, 0, 1) : 1];
}

function parseGradientColors(bgImage: string): [number, number, number][] {
  if (!bgImage || bgImage === 'none' || !bgImage.includes('gradient')) return [];
  const out: [number, number, number][] = [];
  const re = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bgImage)) !== null) {
    const a = m[4] !== undefined ? (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])) : 1;
    if (a > 0.12) out.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  return out;
}

const SAMPLE_XS = [0.18, 0.34, 0.5, 0.66, 0.82];
const SAMPLE_YS = [0.24, 0.5, 0.76];

/**
 * Samples a 5×3 grid behind `el` (dropping 2 darkest & 2 brightest points,
 * matching glasswork's `adapt.js`) using same-origin `<canvas>` pixels when
 * available and DOM `elementsFromPoint` backgrounds/gradients/text otherwise.
 */
function sampleBackdropUnder(
  el: HTMLElement,
  defaultDark: boolean,
): { luminance: number; texture: number; color: [number, number, number]; reliable: boolean } {
  const fallbackRgb: [number, number, number] = defaultDark ? [24, 28, 36] : [245, 247, 251];
  if (typeof document === 'undefined' || typeof document.elementsFromPoint !== 'function') {
    return { luminance: luma(fallbackRgb), texture: 0.25, color: fallbackRgb, reliable: false };
  }

  const rect = el.getBoundingClientRect();
  if (rect.width < 12 || rect.height < 12) {
    return { luminance: luma(fallbackRgb), texture: 0.25, color: fallbackRgb, reliable: false };
  }

  const samples: { color: [number, number, number]; luminance: number }[] = [];
  let sawGraphicOrText = false;
  let reliable = false;
  const hostRoot = el.getRootNode();
  const shadowHost = hostRoot instanceof ShadowRoot ? hostRoot.host : null;

  for (const fy of SAMPLE_YS) {
    for (const fx of SAMPLE_XS) {
      const sx = clamp(rect.left + rect.width * fx, 1, Math.max(1, window.innerWidth - 2));
      const sy = clamp(rect.top + rect.height * fy, 1, Math.max(1, window.innerHeight - 2));
      const stack = document.elementsFromPoint(sx, sy);

      let composited: [number, number, number] = [...fallbackRgb];
      const layers: [number, number, number, number][] = [];

      for (const hit of stack) {
        if (!(hit instanceof Element)) continue;
        if (hit === el || el.contains(hit)) continue;
        if (shadowHost && (hit === shadowHost || shadowHost.contains(hit))) continue;
        if (hit.classList.contains('modal-backdrop')) continue;

        if (hit instanceof HTMLCanvasElement && hit.width > 0 && hit.height > 0 && hit.width * hit.height <= 2_000_000) {
          const cRect = hit.getBoundingClientRect();
          if (cRect.width > 0 && cRect.height > 0) {
            try {
              const ctx = hit.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                const cx = clamp(Math.floor(((sx - cRect.left) / cRect.width) * hit.width), 0, hit.width - 1);
                const cy = clamp(Math.floor(((sy - cRect.top) / cRect.height) * hit.height), 0, hit.height - 1);
                const px = ctx.getImageData(cx, cy, 1, 1).data;
                if (px[3]! > 10) {
                  layers.push([px[0]!, px[1]!, px[2]!, px[3]! / 255]);
                  sawGraphicOrText = true;
                  reliable = true;
                  if (px[3]! >= 250) break;
                }
              }
            } catch {
              // Tainted canvas — ignore and continue down the DOM stack
            }
          }
        }

        const cs = getComputedStyle(hit);
        const gradColors = parseGradientColors(cs.backgroundImage);
        if (gradColors.length) {
          // Pick gradient stop corresponding roughly to horizontal/vertical position across the element
          const hRect = hit.getBoundingClientRect();
          const rel = hRect.width > 0 ? clamp((sx - hRect.left) / hRect.width, 0, 1) : fx;
          const idx = Math.min(gradColors.length - 1, Math.floor(rel * gradColors.length));
          const gc = gradColors[idx]!;
          const op = clamp(parseFloat(cs.opacity) || 1, 0, 1);
          layers.push([gc[0], gc[1], gc[2], op * 0.85]);
          sawGraphicOrText = true;
          reliable = true;
        }

        const bg = parseRgbString(cs.backgroundColor);
        if (bg && bg[3] > 0.02) {
          const op = clamp(parseFloat(cs.opacity) || 1, 0, 1);
          const alpha = bg[3] * op;
          layers.push([bg[0], bg[1], bg[2], alpha]);
          reliable = true;
          if (alpha >= 0.98) break;
        }

        if (!sawGraphicOrText && hit.children.length === 0 && hit.textContent?.trim()) {
          sawGraphicOrText = true;
        }
      }

      // Composite from back to front
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const [r, g, b, a] = layers[i]!;
        composited = [
          composited[0] * (1 - a) + r * a,
          composited[1] * (1 - a) + g * a,
          composited[2] * (1 - a) + b * a,
        ];
      }

      samples.push({ color: composited, luminance: luma(composited) });
    }
  }

  samples.sort((a, b) => a.luminance - b.luminance);
  const rawSpread = samples[samples.length - 1]!.luminance - samples[0]!.luminance;
  const kept = samples.length > 4 ? samples.slice(2, -2) : samples;
  const meanLum = kept.reduce((s, v) => s + v.luminance, 0) / kept.length;
  const meanColor: [number, number, number] = [
    kept.reduce((s, v) => s + v.color[0], 0) / kept.length,
    kept.reduce((s, v) => s + v.color[1], 0) / kept.length,
    kept.reduce((s, v) => s + v.color[2], 0) / kept.length,
  ];
  // Text-heavy / patterned regions add mild visual texture even over a solid paper background
  const texture = clamp(rawSpread + (sawGraphicOrText ? 0.16 : 0), 0, 1);
  return { luminance: meanLum, texture, color: meanColor, reliable };
}

/* ========== Per-Surface SVG Filter Builder (1 <svg> per surface!) ========== */

function svgNode(tag: string, attrs: Record<string, string | number>, parent?: Element): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  parent?.append(el);
  return el;
}

interface LensFilter {
  id: string;
  host: SVGSVGElement;
  filter: SVGElement;
  pieces: SVGElement[];
  scatter?: SVGElement;
  tiles: TileBundle;
}

let globalFilterSeq = 0;

function buildLensFilter(
  mountParent: ParentNode,
  prefix: string,
  width: number,
  height: number,
  tiles: TileBundle,
  bezel: number,
  scatterPx: number,
): LensFilter {
  const id = `${prefix}-${++globalFilterSeq}`;
  const host = svgNode('svg', {
    'aria-hidden': 'true',
    width: 0,
    height: 0,
    style: 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;z-index:-1',
  }) as SVGSVGElement;

  const filter = svgNode('filter', {
    id,
    filterUnits: 'userSpaceOnUse',
    'color-interpolation-filters': 'sRGB',
    x: 0,
    y: 0,
    width,
    height,
  }, host);

  svgNode('feFlood', { 'flood-color': 'rgb(128,128,0)', result: 'flat' }, filter);
  const rects = lensLayout(width, height, tiles.size);
  const pieces = rects.map(([x, y, w, h], idx) => svgNode('feImage', {
    href: tiles.urls[idx]!,
    preserveAspectRatio: 'none',
    x,
    y,
    width: w,
    height: h,
    result: `t${idx}`,
  }, filter));

  const merge = svgNode('feMerge', { result: 'map' }, filter);
  svgNode('feMergeNode', { in: 'flat' }, merge);
  rects.forEach((_, idx) => svgNode('feMergeNode', { in: `t${idx}` }, merge));

  // Exactly one sample location per pixel. Blending in a second, unbent
  // copy of the backdrop here produces a doubled contour on straight lines.
  svgNode('feDisplacementMap', {
    in: 'SourceGraphic',
    in2: 'map',
    xChannelSelector: 'R',
    yChannelSelector: 'G',
    scale: bezel,
    result: 'bent',
  }, filter);

  let scatter: SVGElement | undefined;
  if (scatterPx > 0) {
    // Two levels of detail of the SAME ray field. Even at half strength
    // the soft and sharp contours have the same geometric registration.
    scatter = svgNode('feGaussianBlur', {
      in: 'bent', stdDeviation: scatterPx, edgeMode: 'duplicate', result: 'soft',
    }, filter);
    svgNode('feColorMatrix', {
      in: 'map', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'clarity',
    }, filter);
    svgNode('feComposite', { in: 'bent', in2: 'clarity', operator: 'in', result: 'detail' }, filter);
    svgNode('feComposite', { in: 'detail', in2: 'soft', operator: 'over' }, filter);
  }
  mountParent.append(host);
  return { id, host, filter, pieces, tiles, scatter };
}

function placeLensFilter(lens: LensFilter, width: number, height: number) {
  lens.filter.setAttribute('width', String(width));
  lens.filter.setAttribute('height', String(height));
  lensLayout(width, height, lens.tiles.size).forEach(([x, y, w, h], idx) => {
    const piece = lens.pieces[idx]!;
    piece.setAttribute('x', String(x));
    piece.setAttribute('y', String(y));
    piece.setAttribute('width', String(w));
    piece.setAttribute('height', String(h));
  });
}

export function isRootDarkMode(host?: HTMLElement): boolean {
  if (typeof document === 'undefined') return false;
  const themeAttr = host?.dataset.theme || document.documentElement.dataset.theme;
  if (themeAttr === 'dark') return true;
  if (themeAttr === 'light') return false;
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

interface AttachedSurface {
  el: HTMLElement;
  preset: LiquidGlassPreset;
  current: { key: string; lens: LensFilter; width: number; height: number } | null;
  token: number;
  lastChange: number;
  lastSampleAt: number;
  settleTimer: number;
  lastKind?: 'light' | 'dark';
  pointerFrame?: number;
  pendingPointer?: { x: number; y: number };
  onPointerMove?: (e: PointerEvent) => void;
  onPointerLeave?: () => void;
}

const SKIP_SCAN_ANCESTOR = '.markdown,.prose,.textLayer,.katex,[data-ui-tip]';

function releaseLens(record: AttachedSurface) {
  window.clearTimeout(record.settleTimer);
  record.current?.lens.host.remove();
  record.current = null;
  record.el.style.removeProperty('--glass-lens');
}

/**
 * Manages live Glasswork-architecture Liquid Glass surfaces across either an
 * entire Document (Desktop / Extension Sidepanel) or a closed ShadowRoot
 * (Extension in-page selection toolbar).
 */
export class LiquidGlassController {
  private readonly root: Document | ShadowRoot;
  private readonly prefix: string;
  private readonly surfaces = new Map<HTMLElement, AttachedSurface>();
  private readonly ro: ResizeObserver;
  private readonly mo?: MutationObserver;
  private readonly themeMo?: MutationObserver;
  private readonly mq?: MediaQueryList;
  private readonly onMqChange?: () => void;
  private readonly supported: boolean;
  private readonly solid = window.matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
  private readonly refreshMaterial = () => this.refreshAll();
  private readonly onToggle = (event: Event) => {
    const el = event.target;
    if (!(el instanceof HTMLElement) || !el.matches('[data-liquid-glass][popover]')) return;
    if (el.matches(LIQUID_GLASS_SELECTOR)) this.attach(el);
    else this.detach(el);
  };
  private readonly pendingAdded = new Set<HTMLElement>();
  private needsPrune = false;
  private readonly pendingAttrs = new Set<HTMLElement>();
  private moFrame = 0;
  private themeFrame = 0;
  private disposed = false;

  constructor(root: Document | ShadowRoot, prefix = 'lg-lens', autoObserveDom = true) {
    this.root = root;
    this.prefix = prefix;
    this.supported = isLensSupported();
    this.solid.addEventListener('change', this.refreshMaterial);

    this.ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        this.updateSurface(el);
      }
    });

    if (autoObserveDom) {
      root.addEventListener('toggle', this.onToggle, true);
      this.scan(root instanceof Document ? root.documentElement : root);
      const flushMutations = () => {
        this.moFrame = 0;
        if (this.disposed) return;
        if (this.needsPrune) {
          // A panel replacement may remove hundreds of nodes in one frame.
          // Check each surface just once and keep nodes reordered in this root.
          for (const el of this.surfaces.keys()) {
            if (!el.isConnected || !this.root.contains(el)) this.detach(el);
          }
          this.needsPrune = false;
        }
        if (this.pendingAdded.size) {
          for (const node of this.pendingAdded) {
            if (node.isConnected) this.scan(node);
          }
          this.pendingAdded.clear();
        }
        if (this.pendingAttrs.size) {
          for (const el of this.pendingAttrs) {
            if (!el.isConnected) continue;
            if (el.matches(LIQUID_GLASS_SELECTOR)) {
              if (this.surfaces.get(el)?.preset !== inferLiquidGlassPreset(el)) {
                this.detach(el);
                this.attach(el);
              } else this.updateSurface(el);
            } else this.detach(el);
          }
          this.pendingAttrs.clear();
        }
      };
      this.mo = new MutationObserver(mutations => {
        let dirty = false;
        for (const m of mutations) {
          if (m.type === 'childList') {
            const targetEl = m.target instanceof HTMLElement ? m.target : null;
            if (targetEl && !this.surfaces.has(targetEl) && targetEl.closest(SKIP_SCAN_ANCESTOR)) {
              continue;
            }
            for (const node of m.addedNodes) {
              if (node instanceof HTMLElement) {
                this.pendingAdded.add(node);
                dirty = true;
              }
            }
            if (!this.needsPrune && this.surfaces.size > 0) {
              for (const node of m.removedNodes) {
                if (node instanceof HTMLElement) {
                  this.needsPrune = true;
                  dirty = true;
                  break;
                }
              }
            }
          } else if (m.type === 'attributes' && m.target instanceof HTMLElement) {
            if (this.surfaces.has(m.target) || m.target.matches(LIQUID_GLASS_SELECTOR)) {
              this.pendingAttrs.add(m.target);
              dirty = true;
            }
          }
        }
        if (dirty && !this.moFrame) {
          this.moFrame = requestAnimationFrame(flushMutations);
        }
      });
      this.mo.observe(root instanceof Document ? root.body : root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-liquid-glass', 'hidden', 'data-visible', 'popover'],
      });

      let resample = false;
      const scheduleThemeRefresh = (forceSample: boolean) => {
        resample ||= forceSample;
        if (this.themeFrame) return;
        this.themeFrame = requestAnimationFrame(() => {
          this.themeFrame = 0;
          if (!this.disposed) this.refreshAll(undefined, resample);
          resample = false;
        });
      };
      this.themeMo = new MutationObserver(mutations => {
        const themeChanged = mutations.some(m => m.attributeName === 'data-theme' || m.attributeName === 'data-palette');
        scheduleThemeRefresh(themeChanged);
      });
      this.themeMo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style', 'data-theme', 'data-palette'],
      });
      if (typeof window !== 'undefined' && window.matchMedia) {
        this.mq = window.matchMedia('(prefers-color-scheme: dark)');
        this.onMqChange = () => scheduleThemeRefresh(true);
        this.mq.addEventListener('change', this.onMqChange);
      }
    }
  }

  private getMountParent(): ParentNode {
    if (this.root instanceof Document) return this.root.body || this.root.documentElement;
    return this.root;
  }

  private scan(container: ParentNode) {
    if (container instanceof HTMLElement && container.matches(LIQUID_GLASS_SELECTOR)) {
      this.attach(container);
    }
    const found = container.querySelectorAll<HTMLElement>(LIQUID_GLASS_SELECTOR);
    for (const el of found) this.attach(el);
  }

  attach(el: HTMLElement, explicitPreset?: LiquidGlassPreset) {
    if (this.disposed || this.surfaces.has(el)) return;
    const preset = explicitPreset ?? inferLiquidGlassPreset(el);
    const record: AttachedSurface = {
      el,
      preset,
      current: null,
      token: 0,
      lastChange: 0,
      lastSampleAt: 0,
      settleTimer: 0,
    };

    const cfg = LIQUID_GLASS_PRESETS[preset];
    if (cfg.trackPointer && !el.matches('.custom-select-menu, .cap-popover')) {
      el.dataset.lgReflect = preset;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
      record.onPointerMove = (e: PointerEvent) => {
        if (e.pointerType === 'touch' || reduced.matches || this.solid.matches) return;
        if (e.target instanceof Element && e.target.closest('[data-liquid-glass]')?.isSameNode(el) === false) {
          if (record.pendingPointer) record.onPointerLeave?.();
          return;
        }
        record.pendingPointer = { x: e.clientX, y: e.clientY };
        if (record.pointerFrame) return;
        record.pointerFrame = requestAnimationFrame(() => {
          record.pointerFrame = 0;
          const pt = record.pendingPointer;
          if (!pt || !el.isConnected) return;
          // Scrolling and entrance transforms move the surface without a resize.
          const rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          const rx = ((pt.x - rect.left) / rect.width) * 100;
          const ry = ((pt.y - rect.top) / rect.height) * 100;
          el.style.setProperty('--lg-mx', `${rx.toFixed(1)}%`);
          el.style.setProperty('--lg-my', `${ry.toFixed(1)}%`);
          el.style.setProperty('--lg-hover-glow', '1');
        });
      };
      record.onPointerLeave = () => {
        if (record.pointerFrame) {
          cancelAnimationFrame(record.pointerFrame);
          record.pointerFrame = 0;
        }
        record.pendingPointer = undefined;
        el.style.setProperty('--lg-hover-glow', '0');
      };
      el.addEventListener('pointermove', record.onPointerMove, { passive: true });
      el.addEventListener('pointerleave', record.onPointerLeave, { passive: true });
      el.addEventListener('pointercancel', record.onPointerLeave, { passive: true });
    }

    this.surfaces.set(el, record);
    // Fixed chrome needs a moving reflection, but there is no document
    // underneath it to refract. Avoid filters, observers and pixel reads.
    if (preset === 'navigation') return;
    this.ro.observe(el);
    this.updateSurface(el, undefined, true);
  }

  detach(el: HTMLElement) {
    const record = this.surfaces.get(el);
    if (!record) return;
    this.ro.unobserve(el);
    if (record.pointerFrame) cancelAnimationFrame(record.pointerFrame);
    if (record.onPointerMove) el.removeEventListener('pointermove', record.onPointerMove);
    if (record.onPointerLeave) el.removeEventListener('pointerleave', record.onPointerLeave);
    if (record.onPointerLeave) el.removeEventListener('pointercancel', record.onPointerLeave);
    for (const key of ['--lg-mx', '--lg-my', '--lg-hover-glow']) el.style.removeProperty(key);
    record.token += 1;
    releaseLens(record);
    el.style.removeProperty('--lg-density');
    el.style.removeProperty('--lg-keep');
    el.style.removeProperty('--lg-floor');
    el.style.removeProperty('--lg-shadow-k');
    el.removeAttribute('data-lg-reflect');
    el.removeAttribute('data-glass-kind');
    el.removeAttribute('data-pill');
    el.removeAttribute('data-lg-ready');
    this.surfaces.delete(el);
  }

  updateSurface(el: HTMLElement, forcedDark?: boolean, forceSample = false) {
    const record = this.surfaces.get(el);
    if (!record || record.preset === 'navigation' || !el.isConnected || this.disposed) return;

    // Invalidate any in-flight decode even if we return early (hidden or
    // resized back to the previously installed filter).
    const mine = ++record.token;
    const width = Math.round(el.offsetWidth);
    const height = Math.round(el.offsetHeight);
    // Inactive documents stay mounted for instant switching. Let the resize
    // observer restore their lenses from the tile cache when visible again.
    if (width < LENS_MIN_PX || height < LENS_MIN_PX) {
      releaseLens(record);
      record.lastSampleAt = 0;
      el.removeAttribute('data-lg-ready');
      return;
    }

    const cfg = LIQUID_GLASS_PRESETS[record.preset];
    const cs = getComputedStyle(el);
    const cssRadius = parseFloat(cs.borderTopLeftRadius) || 0;
    const radius = Math.min(Math.round(cssRadius), Math.floor(Math.min(width, height) / 2));

    // Mark true capsules (radius >= half short side) so corner-shape stays round
    const isPill = radius >= Math.min(width, height) * 0.48;
    if (isPill) el.setAttribute('data-pill', '');
    else el.removeAttribute('data-pill');

    // Layer 4 & Layer 6: Adaptive background luminance & complexity sampling
    const defaultDark = forcedDark ?? isRootDarkMode(el);
    const themeKind: 'light' | 'dark' = defaultDark ? 'dark' : 'light';
    const allowAutoFlip = cfg.autoFlipKind && forcedDark === undefined && el.dataset.glassAutoInk !== 'off';
    let resolvedKind: 'light' | 'dark' = themeKind;

    // Entrance animations often start at opacity 0. The geometry and the
    // underlying document are already available before the first visible frame.
    const hiddenSurface = cs.visibility === 'hidden' || cs.display === 'none';
    if (cfg.sampleBackdrop && !hiddenSurface && !this.solid.matches) {
      const nowSample = performance.now();
      const shouldSample = forceSample || forcedDark !== undefined || record.lastSampleAt === 0 || (nowSample - record.lastSampleAt >= 220);
      if (shouldSample) {
        record.lastSampleAt = nowSample;
        const sample = sampleBackdropUnder(el, defaultDark);
        if (allowAutoFlip && sample.reliable) {
          resolvedKind = pickAdaptiveKind(sample.luminance, record.lastKind, 0.5, 0.05);
        }
        const adapted = adaptMaterial(sample, resolvedKind);
        el.style.setProperty('--lg-density', adapted.density.toFixed(3));
        el.style.setProperty('--lg-keep', adapted.keep.toFixed(3));
        el.style.setProperty('--lg-floor', adapted.floor.toFixed(3));
        el.style.setProperty('--lg-shadow-k', (0.76 + sample.texture * 0.5).toFixed(2));
      } else if (allowAutoFlip && record.lastKind) {
        resolvedKind = record.lastKind;
      }
    } else if (!cfg.sampleBackdrop) {
      el.style.setProperty('--lg-density', '0.38');
      el.style.setProperty('--lg-keep', '1');
      el.style.setProperty('--lg-floor', '0');
    }

    record.lastKind = resolvedKind;
    // Fixed-theme surfaces inherit the same CSS tokens as their labels.
    // Caching a second theme on each one races Electron's system-theme change.
    if (allowAutoFlip || forcedDark !== undefined) el.dataset.glassKind = resolvedKind;
    else el.removeAttribute('data-glass-kind');

    if (!this.supported || this.solid.matches || radius === 0) {
      releaseLens(record);
      el.dataset.lgReady = '1';
      return;
    }

    // The radius is also the distance to the medial axis at the corners.
    // A larger bevel would carry nonzero offsets through that axis.
    const bezel = Math.min(radius, cfg.rim, Math.round(Math.min(width, height) / 3.5));
    const scatterPx = parseFloat(cs.getPropertyValue('--lg-scatter')) || 0;
    const key = `${radius}:${bezel}:${scatterPx > 0}`;

    if (record.current && (record.current.width !== width || record.current.height !== height)) {
      placeLensFilter(record.current.lens, width, height);
      record.current.width = width;
      record.current.height = height;
    }
    if (record.current?.key === key) {
      const scatter = record.current.lens.scatter;
      if (scatter && scatter.getAttribute('stdDeviation') !== String(scatterPx)) {
        scatter.setAttribute('stdDeviation', String(scatterPx));
      }
      el.dataset.lgReady = '1';
      return;
    }

    const now = performance.now();
    const settling = Boolean(record.current && now - record.lastChange < SETTLE_MS);
    record.lastChange = now;
    if (settling && record.current) {
      window.clearTimeout(record.settleTimer);
      record.settleTimer = window.setTimeout(() => this.updateSurface(el, forcedDark), SETTLE_MS);
      return;
    }

    void getLensTiles(radius, bezel).then(tiles => {
      if (this.disposed || mine !== record.token || !el.isConnected) return;
      const lens = buildLensFilter(this.getMountParent(), this.prefix, width, height, tiles, bezel, scatterPx);
      const previous = record.current;
      record.current = { key, lens, width, height };
      el.style.setProperty('--glass-lens', `url(#${lens.id})`);
      el.dataset.lgReady = '1';
      // Let the new filter paint before removing the old one (prevents blink in Chromium)
      if (previous) {
        requestAnimationFrame(() => requestAnimationFrame(() => previous.lens.host.remove()));
      }
    });
  }

  refreshAll(forcedDark?: boolean, forceSample = true) {
    for (const [el] of this.surfaces) {
      if (!el.isConnected) {
        this.detach(el);
        continue;
      }
      this.updateSurface(el, forcedDark, forceSample);
    }
  }

  dispose() {
    this.disposed = true;
    if (this.moFrame) cancelAnimationFrame(this.moFrame);
    if (this.themeFrame) cancelAnimationFrame(this.themeFrame);
    this.pendingAdded.clear();
    this.needsPrune = false;
    this.pendingAttrs.clear();
    this.root.removeEventListener('toggle', this.onToggle, true);
    this.solid.removeEventListener('change', this.refreshMaterial);
    this.mo?.disconnect();
    this.themeMo?.disconnect();
    if (this.mq && this.onMqChange) this.mq.removeEventListener('change', this.onMqChange);
    for (const [el] of [...this.surfaces]) this.detach(el);
    this.ro.disconnect();
  }
}
