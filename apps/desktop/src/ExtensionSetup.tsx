import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FolderOpen, Globe, Puzzle } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

type Pair = { id: string; code: string };
type Browser = 'chrome' | 'edge';
type Bridge = {
  openExternal: (url: string) => Promise<boolean>;
  extension: {
    (action: 'request'): Promise<Pair | null>;
    (action: 'available' | 'folder' | Browser): Promise<boolean>;
  };
  answerPair: (id: string, allow: boolean) => Promise<boolean>;
  onPair: (callback: (request: Pair | null) => void) => () => void;
};
const bridge = (window as unknown as { pellucidDesktop?: Bridge }).pellucidDesktop;

export function ExtensionApproval({ locale }: { locale: Locale }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState<Pair | null>(null);
  useEffect(() => {
    if (!bridge?.onPair) return;
    let current = true;
    const off = bridge.onPair(next => { current = false; setRequest(next); });
    void bridge.extension('request').then(next => { if (current) setRequest(next); });
    return () => { current = false; off(); };
  }, []);
  useEffect(() => {
    if (!request) return;
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, [request]);
  if (!request) return null;
  const decide = (allow: boolean) => {
    setRequest(null);
    void bridge?.answerPair(request.id, allow).then(sent => {
      if (sent && allow) window.dispatchEvent(new Event('pellucid-pair-approved'));
    });
  };
  return <dialog ref={dialog} className="modal-card extension-approval" data-liquid-glass="modal"
    aria-labelledby="pair-heading" onCancel={() => decide(false)} onKeyDown={e => e.stopPropagation()}>
    <h2 id="pair-heading">{L(locale, '允许浏览器扩展连接？', 'Connect the browser extension?')}</h2>
    <strong className="pair-code">{request.code.slice(0, 3)} {request.code.slice(3)}</strong>
    <p>{L(locale, '请与扩展中的数字核对。允许后，扩展可读写本机资料库并调用已配置的模型。',
      'Match the code in the extension. It will be able to read and edit your library and use your configured models.')}</p>
    <div className="actions">
      <button type="button" onClick={() => decide(false)}>{L(locale, '拒绝', 'Deny')}</button>
      <button type="button" className="primary" onClick={() => decide(true)}>{L(locale, '允许连接', 'Allow connection')}</button>
    </div>
  </dialog>;
}

export function ExtensionSetup({ locale, copy }: { locale: Locale; copy?: () => Promise<boolean> }) {
  const [available, setAvailable] = useState<boolean | null>(bridge?.extension ? null : false);
  const [message, setMessage] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (bridge?.extension) void bridge.extension('available').then(setAvailable).catch(() => setAvailable(false));
    const approved = () => setMessage(L(locale, '已允许连接', 'Connection approved'));
    window.addEventListener('pellucid-pair-approved', approved);
    return () => window.removeEventListener('pellucid-pair-approved', approved);
  }, [locale]);
  async function open(action: Browser | 'folder') {
    setMessage('');
    if (!await bridge?.extension(action).catch(() => false)) {
      setMessage(action === 'folder' ? L(locale, '未找到扩展目录', 'Extension folder not found')
        : L(locale, '请在地址栏打开 ', 'Open in the address bar: ') + action + '://extensions/');
    }
  }
  return <>
    {available && <>
      <div className="extension-actions">
        {(['chrome', 'edge'] as const).map(browser => (
          <button key={browser} type="button" title={browser + '://extensions/'} onClick={() => void open(browser)}>
            <Globe size={15} />{browser === 'chrome' ? 'Chrome' : 'Edge'}
          </button>
        ))}
        <button type="button" onClick={() => void open('folder')}><FolderOpen size={15} />{L(locale, '扩展目录', 'Extension folder')}</button>
      </div>
      <ol className="extension-steps">
        <li>{L(locale, '开启开发者模式，点击「加载已解压的扩展程序」。', 'Enable Developer mode and select “Load unpacked”.')}</li>
        <li>{L(locale, '选择 ChromeExtension 文件夹。', 'Select the ChromeExtension folder.')}</li>
        <li>{L(locale, '打开 Pellucid 扩展，点击「连接桌面端」，核对数字。', 'In the Pellucid extension, choose Connect to desktop and match the code.')}</li>
      </ol>
    </>}
    <div className="actions">
      {available === false && <button type="button" onClick={() => void bridge?.openExternal('https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-extension-chrome.zip')}>
        <Puzzle size={14} />{L(locale, '下载扩展', 'Download extension')}
      </button>}
      {copy && <button type="button" className={available ? 'tool-btn' : ''} onClick={async () => {
        if (await copy()) { setCopied(true); setTimeout(() => setCopied(false), 1800); }
        else setMessage(L(locale, '复制失败，请重试', 'Could not copy the token'));
      }}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
        {copied ? L(locale, '已复制令牌', 'Copied') : L(locale, '复制配对令牌', 'Copy pairing token')}
      </button>}
    </div>
    {message && <p className="field-hint" role="status">{message}</p>}
  </>;
}
