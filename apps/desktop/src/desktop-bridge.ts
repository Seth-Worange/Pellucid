import type { CaptureViewportRect } from './RegionCaptureOverlay.tsx';

export type ThemeMode = 'system' | 'light' | 'dark';

interface DesktopBridge {
  saveNoteFile?: (format: 'md' | 'pdf', title: string, body: string, english: boolean) => Promise<string | null>;
  platform?: string;
  copyToken: () => Promise<boolean>;
  copyImage?: (dataUrl: string) => Promise<boolean>;
  captureRect?: (rect: CaptureViewportRect) => Promise<string | null>;
  openExternal?: (url: string) => Promise<boolean>;
  pickFile: () => Promise<string | null>;
  pickDirectory: (title?: string) => Promise<string | null>;
  setTheme: (mode: ThemeMode) => Promise<void>;
  setQuitOnClose?: (enabled: boolean, english: boolean) => Promise<void>;
}

export const desktopBridge = (window as unknown as { pellucidDesktop?: DesktopBridge }).pellucidDesktop;
