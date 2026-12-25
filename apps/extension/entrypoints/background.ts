import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { attachReader, readerAccess, webOrigins } from '../lib/reader-access';
import { anchorPageHash, MAX_QUOTE_CHARS, DEFAULT_APPEARANCE, sourceUrl } from '../../../shared/protocol.ts';
import type { Anchor, Annotation, AppearanceSettings, BackgroundRequest, Capture, ReaderRequest, Source } from '../../../shared/protocol.ts';
import { api, ApiError, respond, storedToken } from '../lib/api';
import {
  clampOverlayWidth,
  DEFAULT_OVERLAY_WIDTH,
  normalizePanelMode,
  normalizeThemeMode,
  OVERLAY_WIDTH_KEY,
  PANEL_MODE_KEY,
  type OverlayTabMessage,
  type OverlayWidthMessage,
  type PanelMode,
  type PanelModeMessage,
} from '../lib/overlay';

const pendingPrefix = 'pending:';
const queuedKey = (capture: Capture) => pendingPrefix + capture.annotation!.id;

function normalizeAppearance(raw: unknown) {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<AppearanceSettings>;
  const isLegacyDefault =
    (value.opacity === 0.64 && value.blur === 20)
    || (value.opacity === 0.38 && value.blur === 12);
  const rawOpacity = isLegacyDefault ? DEFAULT_APPEARANCE.opacity : value.opacity;
  const rawBlur = isLegacyDefault ? DEFAULT_APPEARANCE.blur : value.blur;
  return {
    translateSelection: value.translateSelection === true,
    interactiveVisuals: value.interactiveVisuals !== false,
    opacity: typeof rawOpacity === 'number' && Number.isFinite(rawOpacity)
      ? Math.max(0, Math.min(0.92, rawOpacity))
      : DEFAULT_APPEARANCE.opacity,
    blur: typeof rawBlur === 'number' && Number.isFinite(rawBlur)
      ? Math.max(0, Math.min(20, Math.round(rawBlur * 2) / 2))
      : DEFAULT_APPEARANCE.blur,
    theme: normalizeThemeMode(value.theme),
  };
}

function isInjectableUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.hostname === 'chromewebstore.google.com' || parsed.hostname === 'chrome.google.com') return false;
    return true;
  } catch {
    return false;
  }
}

export default defineBackground(() => {
  // The isolated overlay requests a one-use ticket for its own tab. Session
  // storage survives worker suspension and is inaccessible to page scripts.
  const checking = new Set<number>();
  const ticketKey = (tabId:number) => 'panel-ticket:' + tabId;
  const translatingTabs = new Map<number, AbortController>();
  const privateStorage = browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  let cachedPanelMode: PanelMode = 'floating';
  let cachedAppearance = normalizeAppearance(DEFAULT_APPEARANCE);
  let cachedOverlayWidth = DEFAULT_OVERLAY_WIDTH;
  let settingsLoaded = false;

  const settingsReady = privateStorage
    .then(() => browser.storage.local.get([PANEL_MODE_KEY, OVERLAY_WIDTH_KEY, 'appearance']))
    .then(res => {
      cachedPanelMode = normalizePanelMode(res[PANEL_MODE_KEY]);
      if (res[OVERLAY_WIDTH_KEY] !== undefined) cachedOverlayWidth = clampOverlayWidth(res[OVERLAY_WIDTH_KEY]);
      cachedAppearance = normalizeAppearance(res.appearance);
    })
    .catch(() => {})
    .finally(() => { settingsLoaded = true; syncPanelBehavior(); });

  function syncPanelBehavior() {
    void browser.sidePanel.setPanelBehavior({openPanelOnActionClick:cachedPanelMode === 'docked'}).catch(()=>{});
  }

  async function loadAppearance() {
    await privateStorage;
    const { appearance } = await browser.storage.local.get('appearance');
    return normalizeAppearance(appearance);
  }

  async function sendToTab(tabId: number, message: ReaderRequest) {
    return browser.tabs.sendMessage(tabId, message);
  }

  async function sendOverlay(tabId: number, message: OverlayTabMessage): Promise<boolean> {
    try {
      const res = await browser.tabs.sendMessage(tabId, message, {frameId: 0}) as { ok?: boolean } | undefined;
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  async function ensureOverlayAndSend(tabId: number, action: 'open' | 'toggle'): Promise<boolean> {
    await settingsReady;
    const { theme, opacity, blur } = cachedAppearance;
    const msg: OverlayTabMessage = {
      type: action === 'open' ? 'overlay:open' : 'overlay:toggle',
      tabId, theme, opacity, blur, width: cachedOverlayWidth,
    };
    if (await sendOverlay(tabId, msg)) return true;
    try {
      await browser.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/overlay.js'] });
      return await sendOverlay(tabId, msg);
    } catch {
      return false;
    }
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.readerAccessChanged) refreshAccess();
    if (changes[PANEL_MODE_KEY]) {
      cachedPanelMode = normalizePanelMode(changes[PANEL_MODE_KEY].newValue);
      syncPanelBehavior();
    }
    if (changes[OVERLAY_WIDTH_KEY]) {
      cachedOverlayWidth = clampOverlayWidth(changes[OVERLAY_WIDTH_KEY].newValue);
    }
    if (changes.appearance) {
      const appearance = normalizeAppearance(changes.appearance.newValue);
      cachedAppearance = appearance;
      const { theme, opacity, blur } = appearance;
      void browser.tabs.query({}).then(tabs => {
        for (const tab of tabs) {
          if (tab.id === undefined) continue;
          void sendToTab(tab.id, { type: 'reader:appearance', appearance }).catch(() => {});
          void sendOverlay(tab.id, { type: 'overlay:theme', theme, opacity, blur });
        }
      });
    }
  });

  // Dynamic content scripts cover future navigations. For pages already open
  // when access is granted, attach lazily on activation, never scan all tabs.
  const allGranted = () => readerAccess().then(value => value.all, () => false);
  let access = allGranted();
  const refreshAccess = () => { access = allGranted(); };
  browser.permissions.onRemoved.addListener(refreshAccess);
  browser.tabs.onActivated.addListener(({tabId}) => {
    void access.then(async all => {
      if (!all) return;
      const tab = await browser.tabs.get(tabId);
      if (tab.status === 'complete' && isInjectableUrl(tab.url)) return attachReader(tabId);
    }).catch(() => {});
  });

  const menuId = 'ask-pellucid';
  browser.runtime.onInstalled.addListener(() => {
    browser.contextMenus.create({id:menuId, title:'向 Pellucid 提问', contexts:['selection'], documentUrlPatterns:webOrigins});
  });
  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== menuId || tab?.id === undefined || !info.selectionText?.trim()) return;
    const page = tab.url ?? info.pageUrl;
    if (!page || !isInjectableUrl(page)) return;
    const text = info.selectionText.trim();
    const exact = text.slice(0, MAX_QUOTE_CHARS);
    const selection = {exact, prefix:'', suffix:'', start:0, pageHash:anchorPageHash(exact)};
    // The browser's selection command grants temporary tab access, even if
    // no Pellucid content script has run on this site.
    void openQuestion(tab.id, page, selection, text.length > exact.length).catch(() => {});
  });

  browser.action.onClicked.addListener(tab => {
    void browser.storage.session.set({ [`invoked:${tab.windowId}`]: Date.now() });
    // Call sidePanel.open() synchronously while the user gesture is active!
    if (tab.id === undefined || !isInjectableUrl(tab.url) || (settingsLoaded && cachedPanelMode === 'docked')) {
      void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      if (tab.id !== undefined) void sendOverlay(tab.id, { type: 'overlay:close' });
      return;
    }
    const tabId = tab.id;
    const openFloating = () => {
      if (cachedPanelMode === 'docked') {
        void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
        void sendOverlay(tabId, { type: 'overlay:close' });
        return;
      }
      void ensureOverlayAndSend(tabId, 'toggle').then(ok => {
        if (!ok) {
          void browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
        }
      });
    };
    if (settingsLoaded) openFloating();
    else void settingsReady.then(openFloating);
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
        try {
          await api('/v1/captures', token, capture);
          await browser.storage.local.remove(queuedKey(capture));
        } catch (error) {
          // Drop permanently invalid 4xx captures instead of wedging the entire offline queue.
          if (error instanceof ApiError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status)) {
            await browser.storage.local.remove(queuedKey(capture));
            continue;
          }
          throw error;
        }
      }
    })().finally(() => { sync = undefined; });
  }

  async function openPanel(tabId: number) {
    if (!settingsLoaded) await settingsReady;
    if (cachedPanelMode === 'docked') {
      try { await browser.sidePanel.open({tabId}); return true; } catch { /* Fall back after a cold worker start. */ }
      return ensureOverlayAndSend(tabId, 'open');
    }
    if (await ensureOverlayAndSend(tabId, 'open')) return true;
    return browser.sidePanel.open({tabId}).then(() => true, () => false);
  }

  async function openQuestion(tabId: number, page: string, anchor: Anchor, truncated = false) {
    const url = sourceUrl(page);
    const key = 'selection:' + tabId;
    const [, opened] = await Promise.all([
      browser.storage.session.set({[key]: {url, anchor, at:Date.now(), truncated}}),
      openPanel(tabId),
    ]);
    if (!opened) throw Error('选文已保留，请点击扩展图标打开问答');
    return { queued: false };
  }

  async function handle(message: BackgroundRequest, tabId?: number, page?: string) {
    if (message.type === 'page:ask') {
      if (tabId === undefined || !page || sourceUrl(message.url) !== sourceUrl(page)) throw Error('网页地址已变化，请重试');
      return openQuestion(tabId, page, message.selection);
    }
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
      ...(message.open === 'comment' && message.capture.annotation
        ? { [`focus:${tabId}`]: { url, annotationId: message.capture.annotation.id, at: Date.now() } } : {}),
    });
    return { queued: false, sourceId };
  }

  browser.runtime.onMessage.addListener((message: BackgroundRequest | PanelModeMessage | OverlayWidthMessage | {type:'overlay:ticket'} | {type:'panel:authorize';ticket:string;tabId:number}, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) return;
    if (message.type === 'overlay:ticket') {
      const id=sender.tab?.id;
      if (sender.frameId!==0 || id===undefined || !isInjectableUrl(sender.url)) return;
      const ticket=crypto.randomUUID();
      void browser.storage.session.set({[ticketKey(id)]:{ticket,expires:Date.now()+30_000}})
        .then(()=>sendResponse({ticket,tabId:id}),()=>sendResponse(null));
      return true;
    }
    if (message.type === 'overlay:save-width') {
      if (sender.frameId !== 0 || sender.tab?.id === undefined || !isInjectableUrl(sender.url) || !Number.isFinite(message.width)) return;
      const width = clampOverlayWidth(message.width);
      return respond(privateStorage.then(() => browser.storage.local.set({ [OVERLAY_WIDTH_KEY]: width })), sendResponse);
    }
    const panelPrefix = browser.runtime.getURL('/sidepanel.html');
    const fromPanel = Boolean(sender.url && sender.url.split(/[?#]/,1)[0] === panelPrefix);

    if (message.type === 'panel:authorize') {
      const id=sender.tab?.id;
      if (!fromPanel || !sender.frameId || id===undefined || message.tabId!==id || checking.has(id)) return;
      checking.add(id);
      const key=ticketKey(id);
      void browser.storage.session.get(key).then(async session=>{
        const grant=session[key];
        if (!grant || typeof grant!=='object' || !('expires' in grant) || typeof grant.expires!=='number'
          || grant.expires<Date.now() || !('ticket' in grant) || grant.ticket!==message.ticket) return false;
        await browser.storage.session.remove(key);
        return true;
      }).then(sendResponse,()=>sendResponse(false)).finally(()=>checking.delete(id));
      return true;
    }
    if (message.type === 'panel:sync') {
      if (!fromPanel) return;
      return respond(handle(message), sendResponse);
    }

    if (message.type === 'panel:open-floating') {
      if (!fromPanel) return;
      return respond((async () => {
        let targetId = message.tabId;
        if (targetId === undefined) {
          const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
          targetId = activeTab?.id;
        }
        if (targetId === undefined) throw new Error('当前页面不支持侧边悬浮');
        const tab = await browser.tabs.get(targetId).catch(() => undefined);
        if (!tab || !isInjectableUrl(tab.url)) throw new Error('当前页面受浏览器保护，请保持分栏模式');
        const ok = await ensureOverlayAndSend(targetId, 'open');
        if (!ok) throw new Error('无法在当前页面打开侧边悬浮');
        return { ok: true };
      })(), sendResponse);
    }

    if (message.type === 'panel:close-floating') {
      if (!fromPanel) return;
      return respond((async () => {
        let targetId = message.tabId ?? sender.tab?.id;
        if (targetId === undefined) {
          const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
          targetId = activeTab?.id;
        }
        if (targetId !== undefined) await sendOverlay(targetId, { type: 'overlay:close' });
        return { ok: true };
      })(), sendResponse);
    }

    if (!['page:annotations', 'page:appearance', 'page:translate', 'page:ask', 'page:capture', 'page:annotation-action'].includes(message.type) || sender.frameId !== 0 || sender.tab?.id === undefined) return;
    const shouldOpen = (message.type === 'page:capture' && !!message.open)
      || (message.type === 'page:annotation-action' && message.action === 'comment');
    const tabId = sender.tab.id;
    const task = handle(message, tabId, sender.url);
    if (!shouldOpen) return respond(task, sendResponse);

    return respond(Promise.all([task, openPanel(tabId).catch(() => false)]).then(([value]) => value), sendResponse);
  });

  browser.tabs.onRemoved.addListener(tabId => {
    translatingTabs.get(tabId)?.abort();
    void browser.storage.session.remove([ticketKey(tabId), `selection:${tabId}`, `focus:${tabId}`, `page:${tabId}`]);
  });
});
