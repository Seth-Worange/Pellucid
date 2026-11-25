import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { DEFAULT_APPEARANCE, sourceUrl } from '../../../shared/protocol.ts';
import type { Annotation, AppearanceSettings, BackgroundRequest, Capture, ReaderRequest, Source } from '../../../shared/protocol.ts';
import { api, ApiError, respond, storedToken } from '../lib/api';

const pendingPrefix = 'pending:';
const queuedKey = (capture: Capture) => pendingPrefix + capture.annotation!.id;

function normalizeAppearance(raw: unknown): AppearanceSettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<AppearanceSettings>;
  return {
    panelMode: value.panelMode === 'sidepanel' ? 'sidepanel' : 'floating',
    opacity: typeof value.opacity === 'number' ? Math.max(0.28, Math.min(0.92, value.opacity)) : DEFAULT_APPEARANCE.opacity,
    blur: typeof value.blur === 'number' ? Math.max(6, Math.min(28, Math.round(value.blur))) : DEFAULT_APPEARANCE.blur,
  };
}

export default defineBackground(() => {
  const privateStorage = browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  let cachedAppearance: AppearanceSettings = DEFAULT_APPEARANCE;

  async function loadAppearance() {
    await privateStorage;
    const { appearance } = await browser.storage.local.get('appearance');
    cachedAppearance = normalizeAppearance(appearance);
    return cachedAppearance;
  }
  void loadAppearance();

  async function sendToTab(tabId: number, message: ReaderRequest) {
    return browser.tabs.sendMessage(tabId, message);
  }

  async function ensureDrawer(tabId: number, open: 'toggle' | 'open' | 'close') {
    try {
      await sendToTab(tabId, { type: 'reader:drawer', open });
      return true;
    } catch {
      if (open === 'close') return true;
      await browser.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/reader.js'] });
      await sendToTab(tabId, { type: 'reader:drawer', open: 'open' });
      return true;
    }
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.appearance) return;
    cachedAppearance = normalizeAppearance(changes.appearance.newValue);
    void browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (tab?.id !== undefined) void sendToTab(tab.id, { type: 'reader:appearance', appearance: cachedAppearance }).catch(() => {});
    });
  });

  // Open through the action event so Chrome grants activeTab for the current page.
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  browser.action.onClicked.addListener(tab => {
    void browser.storage.session.set({ [`invoked:${tab.windowId}`]: Date.now() });
    const canFloat = tab.id !== undefined && Boolean(tab.url && /^https?:\/\//.test(tab.url));
    if (cachedAppearance.panelMode === 'sidepanel' || !canFloat) {
      void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      return;
    }
    void ensureDrawer(tab.id!, 'toggle').catch(() => {
      void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    });
  });

  browser.windows.onRemoved.addListener(windowId => {
    void browser.storage.session.remove(`invoked:${windowId}`);
  });

  async function pending() {
    const values = await browser.storage.local.get(null);
    return Object.entries(values).filter(([key]) => key.startsWith(pendingPrefix)).map(([, value]) => value as Capture);
  }

  let sync: Promise<void> | undefined;
  function flush(token: string) {
    return sync ??= (async () => {
      for (const capture of await pending()) {
        await api('/v1/captures', token, capture);
        await browser.storage.local.remove(queuedKey(capture));
      }
    })().finally(() => { sync = undefined; });
  }

  async function handle(message: BackgroundRequest, tabId?: number, page?: string, windowId?: number) {
    await privateStorage;
    if (message.type === 'page:appearance') return loadAppearance();
    if (message.type === 'panel:switch-mode') {
      const next: AppearanceSettings = { ...(await loadAppearance()), panelMode: message.mode };
      cachedAppearance = next;
      await browser.storage.local.set({ appearance: next });
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      const targetTabId = tabId ?? activeTab?.id;
      const targetWindowId = windowId ?? activeTab?.windowId;
      if (message.mode === 'sidepanel') {
        if (targetTabId !== undefined) void sendToTab(targetTabId, { type: 'reader:drawer', open: 'close' }).catch(() => {});
        if (targetWindowId !== undefined) void browser.sidePanel.open({ windowId: targetWindowId }).catch(() => {});
      } else if (targetTabId !== undefined) {
        await ensureDrawer(targetTabId, 'open');
      }
      return { ok: true };
    }

    const token = await storedToken();
    if (message.type === 'panel:sync') return flush(token);
    if (tabId === undefined || !page) throw new Error('无法识别当前网页');
    const url = sourceUrl(page);

    if (message.type === 'page:annotations') {
      try {
        if (token) await flush(token);
        return await api<{ sourceId: string | null; annotations: Annotation[] }>(`/v1/annotations?url=${encodeURIComponent(url)}`, token);
      } catch (error) {
        if (!(error instanceof ApiError) || ![0, 401].includes(error.status)) throw error;
        return {
          sourceId: null,
          annotations: (await pending()).filter(capture => sourceUrl(capture.url) === url).map(capture => ({
            ...capture.annotation!, color: capture.annotation!.color ?? 'amber', versionId: '', comment: '',
          })),
        };
      }
    }

    if (message.type === 'page:annotation-action') {
      if (message.action === 'comment') {
        await browser.storage.session.set({ [`focus:${tabId}`]: { url, annotationId: message.annotationId, at: Date.now() } });
        return { ok: true };
      }
      const queued = await browser.storage.local.get(pendingPrefix + message.annotationId);
      const localCapture = queued[pendingPrefix + message.annotationId] as Capture | undefined;
      if (localCapture?.annotation) {
        if (message.action === 'delete') await browser.storage.local.remove(pendingPrefix + message.annotationId);
        if (message.action === 'color' && message.color) {
          localCapture.annotation.color = message.color;
          await browser.storage.local.set({ [pendingPrefix + message.annotationId]: localCapture });
        }
        return { ok: true };
      }
      const sourceId = message.sourceId || (await api<{ sourceId: string | null }>(`/v1/annotations?url=${encodeURIComponent(url)}`, token)).sourceId;
      if (!sourceId) throw new Error('找不到此高亮所属网页');
      if (message.action === 'delete') {
        await api(`/v1/sources/${sourceId}/annotations/${message.annotationId}`, token, undefined, 'DELETE');
      } else if (message.action === 'color' && message.color) {
        await api(`/v1/sources/${sourceId}/annotations/${message.annotationId}`, token, { color: message.color }, 'PUT');
      }
      await browser.storage.session.set({ [`page:${tabId}`]: Date.now() });
      return { ok: true };
    }

    if (sourceUrl(message.capture.url) !== url) throw new Error('网页地址已变化，请重试');
    let sourceId: string | undefined;
    try {
      sourceId = (await api<{ source: Source }>('/v1/captures', token, message.capture)).source.id;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 0 || !message.capture.annotation) throw error;
      const queued = await pending();
      if (queued.length >= 12) throw new Error('待同步高亮已满，请启动本地服务后重试');
      await browser.storage.local.set({ [queuedKey(message.capture)]: message.capture });
      return { queued: true };
    }
    await browser.storage.session.set({
      [`page:${tabId}`]: Date.now(),
      ...(message.selection ? { [`selection:${tabId}`]: { url, anchor: message.selection } } : {}),
      ...(message.open === 'comment' && message.capture.annotation
        ? { [`focus:${tabId}`]: { url, annotationId: message.capture.annotation.id, at: Date.now() } } : {}),
    });
    return { queued: false, sourceId };
  }

  browser.runtime.onMessage.addListener((message: BackgroundRequest, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) return;
    const fromExtension = Boolean(sender.url?.startsWith(browser.runtime.getURL('')));
    if ((message.type === 'panel:sync' || message.type === 'panel:switch-mode') && fromExtension) {
      if (message.type === 'panel:switch-mode' && message.mode === 'sidepanel' && sender.tab?.windowId !== undefined) {
        void browser.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
      }
      return respond(handle(message, sender.tab?.id, sender.tab?.url, sender.tab?.windowId), sendResponse);
    }
    if (!['page:annotations', 'page:appearance', 'page:capture', 'page:annotation-action'].includes(message.type) || sender.frameId !== 0 || sender.tab?.id === undefined) return;
    const shouldOpen = (message.type === 'page:capture' && Boolean(message.open || message.selection))
      || (message.type === 'page:annotation-action' && message.action === 'comment');
    if (shouldOpen && cachedAppearance.panelMode === 'sidepanel') {
      void browser.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
    }
    return respond(handle(message, sender.tab.id, sender.url, sender.tab.windowId), sendResponse);
  });

  browser.tabs.onRemoved.addListener(tabId => { void browser.storage.session.remove([`selection:${tabId}`, `focus:${tabId}`, `page:${tabId}`]); });
});
