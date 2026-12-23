import { createContext, useContext, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { ArrowDown, Check, Download, RotateCw } from 'lucide-react';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { L, type Locale } from './i18n.ts';

type Action = 'state' | 'check' | 'download' | 'install' | 'enable' | 'disable';
type Status = {
  notes?: string; previous?: string; reason?: 'offline' | 'interrupted' | 'integrity' | 'installer' | 'storage';
  version: string; automatic: boolean; next?: string; percent?: number; blocked?: boolean;
  phase: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'failed' | 'unpublished';
};
type Bridge = {
  openExternal: (url: string) => Promise<boolean>;
  update: (action: Action) => Promise<Status | null>;
  onUpdate: (notify: (status: Status) => void) => () => void;
};
const bridge = (window as unknown as { pellucidDesktop?: Partial<Bridge> }).pellucidDesktop;
const beforeInstall = 'pellucid-before-install';
export const canRestart = () => window.dispatchEvent(new Event(beforeInstall, { cancelable: true }));

export const TabGuard = createContext<string | null>(null);
export const canCloseTab = (id:string) => window.dispatchEvent(new CustomEvent(beforeInstall, {cancelable:true,detail:id}));

// Every mounted tab gets a vote, including hidden workspaces with pending edits.
export function useUpdateGuard(busy: () => boolean) {
  const scope=useContext(TabGuard);
  const guard = useEffectEvent((event: Event) => {
    if (event instanceof CustomEvent && event.detail !== scope) return;
    if (busy()) event.preventDefault();
  });
  useEffect(() => {
    window.addEventListener(beforeInstall, guard);
    return () => window.removeEventListener(beforeInstall, guard);
  }, []);
}

function useUpdateStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  useEffect(() => {
    if (!bridge?.update || !bridge.onUpdate) return;
    let initial = true;
    const unsubscribe = bridge.onUpdate(value => { initial = false; setStatus(value); });
    void bridge.update('state').then(value => { if (initial) setStatus(value); }).catch(() => {});
    return () => { initial = false; unsubscribe(); };
  }, []);
  return status;
}

export function UpdateButton({ locale }: { locale: Locale }) {
  const state = useUpdateStatus();
  const id = useId();
  const [open, setOpen] = useState(false);
  // Keep the panel open through a retry, even while the target is being rechecked.
  if (!state || (!state.next && state.reason !== 'interrupted' && !open)) return null;
  const title = L(locale, '软件更新', 'Software update');
  const downloading = state.phase === 'downloading';
  const hint = downloading ? L(locale, '正在下载更新', 'Downloading update') + ' ' + state.percent + '%'
    : state.phase === 'ready' ? L(locale, '更新已就绪', 'Update ready') + ' · v' + state.next
    : state.phase === 'available' ? L(locale, '发现新版本', 'Update available') + ' · v' + state.next
    : state.phase === 'failed' ? L(locale, '更新未完成', 'Update incomplete') : title;
  return <>
    <button type="button" className="icon-btn sm update-trigger" popoverTarget={id} aria-haspopup="dialog"
      title={hint} aria-label={hint}>
      {downloading ? <>
        <ArrowDown size={14} strokeWidth={2.7} />
        <svg className="update-ring" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="10" stroke="currentColor" fill="none" strokeWidth="2" opacity=".2" />
          <circle cx="12" cy="12" r="10" stroke="currentColor" fill="none" strokeWidth="2"
            pathLength="100" strokeDasharray="100" strokeDashoffset={100 - (state.percent ?? 0)} />
        </svg>
      </> : <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M10 15.5V5M5 10l5-5 5 5" stroke="currentColor" strokeWidth="2.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>}
    </button>
    <div id={id} popover="auto" role="dialog" aria-label={title} data-liquid-glass="popover" className="update-popover"
      onBeforeToggle={e => setOpen(e.newState === 'open')}>
      {open && <UpdatePanel locale={locale} state={state} compact />}
    </div>
  </>;
}

// Resolve bundled notes on demand. Future updates can also carry the GitHub
// feed's HTML. Extract text only, never mount feed markup in the document.
const releaseFiles = import.meta.glob<string>('../../../docs/releases/v*.md', { query: '?raw', import: 'default' });
function localizedNotes(text: string, locale: Locale) {
  const plain = text.replace(/<h2\b[^>]*>/gi, '\n## ').replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/h2>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const section = plain.split(/^##\s+/m).find(p => (locale === 'en' ? /^English\s/i : /^(简体中文|中文)\s/).test(p));
  return section?.split(/\r?\n/).slice(1).map(s => s.trim().replace(/^[-*]\s+/, '')).filter(Boolean) ?? [];
}

function ReleaseNotes({ version, notes, locale, previous }: { version: string; notes?: string; locale: Locale; previous?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [content, setContent] = useState<string>();
  const lines = content === undefined ? undefined : localizedNotes(content || notes || '', locale);
  const title = L(locale, '更新日志', 'Release notes');
  async function show() {
    dialog.current?.showModal();
    const local = releaseFiles['../../../docs/releases/v' + version + '.md'];
    setContent(await local?.().catch(() => '') || '');
  }
  return <>
    <button type="button" className="tool-btn" aria-haspopup="dialog" onClick={() => void show()}>
      {previous ? L(locale, '上一版本', 'Previous release') : L(locale, '更新日志', 'Release notes')} · v{version}
    </button>
    <dialog className="release-history" ref={dialog} aria-label={title} onKeyDown={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) dialog.current?.close(); }}>
      <article>
        <div className="section-head"><strong>{title} · v{version}</strong>
          <button type="button" className="icon-btn" aria-label={L(locale, '关闭', 'Close')} onClick={() => dialog.current?.close()}>×</button>
        </div>
        {lines?.length ? <ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
          : <p>{lines ? L(locale, '此版本暂无更新说明。', 'No notes available for this release.') : '…'}</p>}
      </article>
    </dialog>
  </>;
}

export function UpdateSettings({ locale }: { locale: Locale }) {
  const state = useUpdateStatus();
  return state ? <UpdatePanel locale={locale} state={state} />
    : <section className="settings-card section-head"><strong>Pellucid</strong><ReleaseNotes locale={locale} version={import.meta.env.PELLUCID_VERSION} /></section>;
}

function UpdatePanel({ locale, state, compact = false }: { locale: Locale; state: Status; compact?: boolean }) {
  const [warning, setWarning] = useState('');
  const { phase, version, next, automatic } = state;
  const installing = phase === 'installing';
  const waiting = phase === 'checking' || phase === 'downloading' || installing;
  const ready = phase === 'ready';
  const label = {
    idle: L(locale, '检查更新', 'Check for updates'),
    current: L(locale, '检查更新', 'Check for updates'),
    checking: L(locale, '正在检查…', 'Checking…'),
    available: L(locale, '下载更新', 'Download'),
    downloading: L(locale, '正在下载', 'Downloading'),
    ready: L(locale, '重启并更新', 'Restart and update'),
    installing: L(locale, '正在重启…', 'Restarting…'),
    failed: L(locale, '重试', 'Retry'),
    unpublished: L(locale, '重新检查', 'Check again'),
  }[phase];
  async function action(command: Action) {
    setWarning('');
    if (command === 'install' && !canRestart()) {
      setWarning(L(locale, '请先保存修改并完成正在进行的任务。', 'Save edits and finish active tasks before restarting.'));
      return;
    }
    try { await bridge?.update?.(command); }
    catch { setWarning(L(locale, '操作失败，请重试。', 'Please try again.')); }
  }
  const message = warning || (state.blocked ? L(locale, '本地核心仍在使用中，请稍后重试。', 'The local Hub is busy. Try again shortly.')
    : state.reason === 'offline' ? L(locale, '暂时无法确认最新版本。已保留下载，请联网重试。', 'Could not verify the latest version. Your download is saved. Retry when online.')
    : state.reason === 'storage' ? L(locale, '请先在「设置 → 存储」将资料库移出安装目录，再更新。', 'Move the library outside the installation folder in Settings → Storage before updating.')
    : state.reason === 'interrupted' ? L(locale, '上次更新未完成，当前版本仍可使用。', 'Update interrupted. You can keep using this version.')
    : state.reason === 'integrity' ? L(locale, '安装包校验失败，请重新下载。', 'Verification failed. Download the update again.')
    : state.reason === 'installer' ? L(locale, '安装程序启动失败，请重试。', 'Could not launch the installer. Retry.')
    : phase === 'failed' ? L(locale, '更新失败，请检查网络或稍后重试。', 'Update failed. Check your connection or retry later.')
    : phase === 'unpublished' ? L(locale, '当前发布版本暂未提供自动更新。', 'The current release has no update feed yet.') : '');
  const controls = <>
    <div className="setting-row update-controls">
      <span className="field-title">Pellucid <span className="muted">v{version}{next && ' → ' + next}</span>
        {phase === 'current' && <span className="update-current" role="status"><Check size={14} />{L(locale, '已是最新版', 'Up to date')}</span>}
      </span>
      {phase === 'downloading' ? <div className="update-progress" role="progressbar" aria-label={label} aria-valuenow={state.percent}>
        <span>{label}</span><span>{state.percent}%</span>
        <div><span style={{ width: `${state.percent}%` }} /></div>
      </div> : <button className={ready || (compact && phase === 'available') ? 'primary' : 'tool-btn'} disabled={waiting} type="button"
        onClick={() => void action(ready ? 'install' : phase === 'available' ? 'download' : 'check')}>
        {ready ? <RotateCw size={14} /> : phase === 'available' ? <Download size={14} />
          : <RefreshIcon busy={waiting} />}
        {label}
      </button>}
    </div>
    {message && <div className="update-message" role="status">{message}</div>}
  </>;
  if (compact) return controls;
  return <section className="settings-card settings-rows update-settings">
    {controls}
    <div className="update-links">
      <ReleaseNotes version={next ?? version} notes={state.notes} locale={locale} key={next ?? version}/>
      {state.previous && releaseFiles['../../../docs/releases/v' + state.previous + '.md'] &&
        <ReleaseNotes version={state.previous} locale={locale} previous />}
    </div>
    <div className="setting-row">
      <label className="field-title" htmlFor="auto-update">{L(locale, '自动检查并下载更新', 'Automatically check and download updates')}</label>
      <button id="auto-update" type="button" role="switch" className="toggle-switch" aria-checked={automatic}
        disabled={waiting} onClick={() => void action(automatic ? 'disable' : 'enable')}><span className="toggle-knob" /></button>
    </div>
  </section>;
}
