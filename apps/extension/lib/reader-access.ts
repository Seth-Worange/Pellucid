import { browser } from 'wxt/browser';
import { unwrap } from './api';
import type { RequestResult } from '../../../shared/protocol.ts';

export const webOrigins = ['http://*/*', 'https://*/*'];
const allSitesId = 'reader-all-sites';
const script = '/content-scripts/reader.js';

function sitePattern(url: string) {
  const { protocol, hostname } = new URL(url);
  return protocol + '//' + hostname + '/*';
}

// A toolbar click or selection menu action grants activeTab without permanent
// host access. Check first so an existing reader keeps its live selection.
export async function attachReader(tabId: number) {
  const active = () => browser.tabs.sendMessage(tabId, {type:'reader:status'}, {frameId:0})
    .then(reply => unwrap(reply as RequestResult<boolean>)).catch(() => false);
  if (await active()) return true;
  await browser.scripting.executeScript({target:{tabId}, files:[script]});
  return active();
}

export async function readerAccess(url?: string) {
  const scripts = await browser.scripting.getRegisteredContentScripts();
  const site = url && sitePattern(url);
  const all = scripts.some(item => item.id === allSitesId) && await browser.permissions.contains({origins:webOrigins});
  const here = !!site && scripts.some(item => item.matches?.includes(site))
    && await browser.permissions.contains({origins:[site]});
  return {all, here};
}

export async function allowSite(url: string, enable = true) {
  const site = sitePattern(url);
  if (enable && !await browser.permissions.request({origins:[site]})) return false;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(site));
  const id = 'reader-' + Array.from(new Uint8Array(bytes).slice(0,12), b => b.toString(16).padStart(2,'0')).join('');
  const registered = await browser.scripting.getRegisteredContentScripts({ids:[id]});
  if (!enable) {
    if (registered.length) await browser.scripting.unregisterContentScripts({ids:[id]});
    await stopReaders([site], []);
    await browser.permissions.remove({origins:[site]});
  } else if (!registered.length) {
    await browser.scripting.registerContentScripts([{id, matches:[site], js:[script.slice(1)], runAt:'document_idle'}]);
  }
  return true;
}

// Unregistering does not stop listeners in already loaded documents.
async function stopReaders(origins: string[], keep: string[]) {
  const tabs = await browser.tabs.query({url:origins});
  await Promise.all(tabs.map(async tab => {
    if (tab.id === undefined || !tab.url || keep.includes(sitePattern(tab.url))) return;
    await browser.tabs.sendMessage(tab.id, {type:'reader:detach'}, {frameId:0}).catch(() => {});
  }));
}

export async function allowAllSites(enable: boolean) {
  const origins = webOrigins;
  if (enable && !await browser.permissions.request({origins})) return false;
  const scripts = await browser.scripting.getRegisteredContentScripts();
  const registered = scripts.some(item => item.id === allSitesId);
  const excludeMatches = scripts.filter(item => item.id !== allSitesId && item.id.startsWith('reader-'))
    .flatMap(item => item.matches ?? []);
  if (!enable) {
    if (registered) await browser.scripting.unregisterContentScripts({ids:[allSitesId]});
    await stopReaders(origins, excludeMatches);
    await browser.permissions.remove({origins});
  } else if (!registered) {
    // Preserve existing per-site registrations without executing twice.
    await browser.scripting.registerContentScripts([{
      id:allSitesId, matches:origins, excludeMatches, js:[script.slice(1)], runAt:'document_idle',
    }]);
  }
  return true;
}
