import type { ThemeMode } from '../../../shared/protocol.ts';

export type PanelMode = 'floating' | 'docked';

export const PANEL_MODE_KEY = 'panelMode';
export const OVERLAY_WIDTH_KEY = 'overlayWidth';
export const DEFAULT_OVERLAY_WIDTH = 416;
export const MIN_OVERLAY_WIDTH = 320;
export const MAX_OVERLAY_WIDTH = 640;

export function normalizePanelMode(value: unknown): PanelMode {
  return value === 'docked' ? 'docked' : 'floating';
}

export function normalizeThemeMode(value: unknown): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function clampOverlayWidth(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_OVERLAY_WIDTH;
  return Math.max(MIN_OVERLAY_WIDTH, Math.min(MAX_OVERLAY_WIDTH, Math.round(num)));
}

export type OverlayTabMessage =
  | { type: 'overlay:ping' }
  | { type: 'overlay:open'; tabId: number; theme?: ThemeMode; width?: number }
  | { type: 'overlay:toggle'; tabId: number; theme?: ThemeMode; width?: number }
  | { type: 'overlay:theme'; theme: ThemeMode }
  | { type: 'overlay:close' };

export type PanelModeMessage =
  | { type: 'panel:open-floating'; tabId?: number }
  | { type: 'panel:close-floating'; tabId?: number };
