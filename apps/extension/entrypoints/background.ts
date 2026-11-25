import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { sourceUrl } from '../../../shared/protocol.ts';
import type { Annotation, BackgroundRequest, Capture } from '../../../shared/protocol.ts';
import { api, ApiError, respond, storedToken } from '../lib/api';

const pendingPrefix = 'pending:';
const queuedKey = (capture: Capture) => pendingPrefix + capture.annotation!.id;

export default defineBackground(() => {
  const privateStorage = browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  // Open through the action event so Chrome grants activeTab for the current page.
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  browser.action.onClicked.addListener(tab => {
    void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    void browser.storage.session.set({ [`invoked:${tab.windowId}`]: Date.now() });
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
    const token = await storedToken();
    if (message.type === 'panel:sync') return flush(token);
    if (tabId === undefined || !page) throw new Error('无法识别当前网页');
    const url = sourceUrl(page);
    if (message.type === 'page:annotations') {
      try {
        if (token) await flush(token);
        return (await api<{ annotations: Annotation[] }>(`/v1/annotations?url=${encodeURIComponent(url)}`, token)).annotations;
      } catch (error) {
        if (!(error instanceof ApiError) || ![0, 401].includes(error.status)) throw error;
        return (await pending()).filter(capture => sourceUrl(capture.url) === url).map(capture => ({
          ...capture.annotation!, versionId: '', comment: '',
        }));
      }
    }

    if (sourceUrl(message.capture.url) !== url) throw new Error('网页地址已变化，请重试');
    try {
      await api('/v1/captures', token, message.capture);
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
    });
    return { queued: false };
  }

  browser.runtime.onMessage.addListener((message: BackgroundRequest, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) return;
    if (message.type === 'panel:sync' && sender.url?.startsWith(browser.runtime.getURL(''))) {
      return respond(handle(message), sendResponse);
    }
    if (!['page:annotations', 'page:capture'].includes(message.type) || sender.frameId !== 0 || sender.tab?.id === undefined) return;
    if (message.type === 'page:capture' && message.selection) {
      void browser.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
    }
    return respond(handle(message, sender.tab.id, sender.url), sendResponse);
  });

  browser.tabs.onRemoved.addListener(tabId => { void browser.storage.session.remove([`selection:${tabId}`, `page:${tabId}`]); });
});
