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
    translateSelection: value.translateSelection === true,
    opacity: typeof value.opacity === 'number' ? Math.max(0.28, Math.min(0.92, value.opacity)) : DEFAULT_APPEARANCE.opacity,
    blur: typeof value.blur === 'number' ? Math.max(6, Math.min(28, Math.round(value.blur))) : DEFAULT_APPEARANCE.blur,
  };
}

export default defineBackground(() => {
  const translatingTabs = new Map<number, AbortController>();
  const privateStorage = browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  async function loadAppearance() {
    await privateStorage;
    const { appearance } = await browser.storage.local.get('appearance');
    return normalizeAppearance(appearance);
  }

  async function sendToTab(tabId: number, message: ReaderRequest) {
    return browser.tabs.sendMessage(tabId, message);
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.appearance) return;
    const appearance = normalizeAppearance(changes.appearance.newValue);
    void browser.tabs.query({}).then(tabs => {
      for (const tab of tabs) if (tab.id !== undefined) void sendToTab(tab.id, { type: 'reader:appearance', appearance }).catch(() => {});
    });
  });

  // Open through the action event so Chrome grants activeTab for the current page.
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  browser.action.onClicked.addListener(tab => {
    void browser.storage.session.set({ [`invoked:${tab.windowId}`]: Date.now() });
    void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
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

  async function handle(message: BackgroundRequest, tabId?: number, page?: string) {
    await privateStorage;
    if (message.type === 'page:appearance') return loadAppearance();
    const token = await storedToken();
    if (message.type === 'panel:sync') return flush(token);
    if (tabId === undefined || !page) throw new Error('无法识别当前网页');
    const url = sourceUrl(page);
    if (message.type === 'page:translate') {
      if (!(await loadAppearance()).translateSelection) throw new Error('划词翻译已关闭');
      translatingTabs.get(tabId)?.abort();
      const controller = new AbortController();
      translatingTabs.set(tabId, controller);
      try {
        return await api('/v1/translate', token, { text: message.text }, 'POST', AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      } finally {
        if (translatingTabs.get(tabId) === controller) translatingTabs.delete(tabId);
      }
    }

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
      if (!/^[\da-f-]{36}$/i.test(message.annotationId)) throw new Error('无效的高亮标识');
      if (message.action === 'comment') {
        await browser.storage.session.set({ [`focus:${tabId}`]: { url, annotationId: message.annotationId, at: Date.now() } });
        return { ok: true };
      }
      if (message.action !== 'color' || !message.color) throw new Error('无效的高亮操作');
      const queued = await browser.storage.local.get(pendingPrefix + message.annotationId);
      const localCapture = queued[pendingPrefix + message.annotationId] as Capture | undefined;
      if (localCapture?.annotation && sourceUrl(localCapture.url) === url) {
        localCapture.annotation.color = message.color;
        await browser.storage.local.set({ [pendingPrefix + message.annotationId]: localCapture });
        return { ok: true };
      }
      const { sourceId } = await api<{ sourceId: string | null }>(`/v1/annotations?url=${encodeURIComponent(url)}`, token);
      if (!sourceId) throw new Error('找不到此高亮所属网页');
      await api(`/v1/sources/${sourceId}/annotations/${message.annotationId}`, token, { color: message.color }, 'PUT');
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
    if (message.type === 'panel:sync') {
      if (sender.url !== browser.runtime.getURL('/sidepanel.html')) return;
      return respond(handle(message), sendResponse);
    }
    if (!['page:annotations', 'page:appearance', 'page:translate', 'page:capture', 'page:annotation-action'].includes(message.type) || sender.frameId !== 0 || sender.tab?.id === undefined) return;
    const shouldOpen = (message.type === 'page:capture' && Boolean(message.open || message.selection))
      || (message.type === 'page:annotation-action' && message.action === 'comment');
    if (shouldOpen) {
      void browser.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
    }
    return respond(handle(message, sender.tab.id, sender.url), sendResponse);
  });

  browser.tabs.onRemoved.addListener(tabId => {
    translatingTabs.get(tabId)?.abort();
    void browser.storage.session.remove([`selection:${tabId}`, `focus:${tabId}`, `page:${tabId}`]);
  });
});
