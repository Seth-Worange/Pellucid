import { useEffect, useEffectEvent, useState } from 'react';
import { Download, RefreshCw, RotateCw, Settings2 } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

type Action = 'state' | 'check' | 'download' | 'install' | 'enable' | 'disable';
type Status = {
  previous?: string; reason?: 'interrupted' | 'integrity' | 'installer';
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

// Every mounted tab gets a vote, including hidden workspaces with pending edits.
export function useUpdateGuard(busy: () => boolean) {
  const guard = useEffectEvent((event: Event) => { if (busy()) event.preventDefault(); });
  useEffect(() => {
    if (!bridge?.update) return;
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

export function SettingsTrigger({ locale, warm, open }: { locale: Locale; warm: () => void; open: () => void }) {
  const status = useUpdateStatus();
  const title = L(locale, '设置', 'Settings');
  const hint = status?.phase === 'ready' ? L(locale, '重启更新至', 'Restart to update to') + ' v' + status.next
    : status?.phase === 'available' ? L(locale, '可下载', 'Download available') + ' v' + status.next
    : status?.phase === 'downloading' ? L(locale, '正在下载更新', 'Downloading update') + ' ' + status.percent + '%'
    : status?.reason === 'interrupted' ? L(locale, '上次更新未完成', 'Update interrupted') : '';
  const label = hint ? title + ' · ' + hint : title;
  return <button className="icon-btn sm settings-trigger" title={label} aria-label={label}
    onPointerEnter={warm} onFocus={warm} onClick={open}>
    <Settings2 size={16} strokeWidth={1.8} />
    {status?.phase === 'downloading' ? <svg className="update-ring" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
      <circle cx="13" cy="13" r="12" stroke="currentColor" strokeWidth="1.5" fill="none" pathLength="100" strokeDasharray={`${status.percent} 100`} />
    </svg> : hint && <span className="update-dot" />}
  </button>;
}

export function UpdateSettings({ locale }: { locale: Locale }) {
  const state = useUpdateStatus();
  const [warning, setWarning] = useState('');
  if (!state) return null;
  const { phase, version, next, automatic } = state;
  const installing = phase === 'installing';
  const waiting = phase === 'checking' || phase === 'downloading' || installing;
  const ready = phase === 'ready';
  const label = {
    idle: L(locale, '检查更新', 'Check for updates'),
    current: L(locale, '已是最新版', 'Up to date'),
    checking: L(locale, '正在检查…', 'Checking…'),
    available: L(locale, '下载更新', 'Download'),
    downloading: L(locale, '正在下载', 'Downloading') + ' ' + state.percent + '%',
    ready: L(locale, '重启并更新', 'Restart and update'),
    installing: L(locale, '正在重启…', 'Restarting…'),
    failed: L(locale, '重试', 'Retry'),
    unpublished: L(locale, '重新检查', 'Check again'),
  }[phase];
  async function action(command: Action) {
    setWarning('');
    if (command === 'install' && !window.dispatchEvent(new Event(beforeInstall, { cancelable: true }))) {
      setWarning(L(locale, '请先保存修改并完成正在进行的任务。', 'Save edits and finish active tasks before restarting.'));
      return;
    }
    try { await bridge?.update?.(command); }
    catch { setWarning(L(locale, '操作失败，请重试。', 'Please try again.')); }
  }
  const message = warning || (state.blocked ? L(locale, '本地核心仍在使用中，请稍后重试。', 'The local Hub is busy. Try again shortly.')
    : state.reason === 'interrupted' ? L(locale, '上次更新未完成，当前版本仍可使用。', 'Update interrupted. You can keep using this version.')
    : state.reason === 'integrity' ? L(locale, '安装包校验失败，请重新下载。', 'Verification failed. Download the update again.')
    : state.reason === 'installer' ? L(locale, '安装程序启动失败，请重试。', 'Could not launch the installer. Retry.')
    : phase === 'failed' ? L(locale, '更新失败，请检查网络或稍后重试。', 'Update failed. Check your connection or retry later.')
    : phase === 'unpublished' ? L(locale, '当前发布版本暂未提供自动更新。', 'The current release has no update feed yet.') : '');
  return <section className="settings-card settings-rows update-settings">
    <div className="setting-row">
      <span className="field-title">Pellucid <span className="muted">v{version}{next && ' → ' + next}</span></span>
      <button className={ready ? 'primary' : 'tool-btn'} disabled={waiting} type="button"
        onClick={() => void action(ready ? 'install' : phase === 'available' ? 'download' : 'check')}>
        {ready ? <RotateCw size={14} /> : phase === 'available' || phase === 'downloading' ? <Download size={14} />
          : <RefreshCw size={14} className={waiting ? 'spin' : ''} />}
        {label}
      </button>
    </div>
    {message && <div className="update-message" role="status">{message}</div>}
    {(next || state.previous || phase === 'failed') && <div className="update-links">
      <button type="button" className="tool-btn" onClick={() => void bridge?.openExternal?.(
        'https://github.com/Seth-Worange/Pellucid/releases/tag/v' + (next ?? version))}>
        {L(locale, '更新日志', 'Release notes')}
      </button>
      {state.previous && <button type="button" className="tool-btn" onClick={() => void bridge?.openExternal?.(
        'https://github.com/Seth-Worange/Pellucid/releases/tag/v' + state.previous)}>
        {L(locale, '查看上一版本', 'Previous release')} v{state.previous}
      </button>}
    </div>}
    <div className="setting-row">
      <label className="field-title" htmlFor="auto-update">{L(locale, '自动检查并下载更新', 'Automatically check and download updates')}</label>
      <button id="auto-update" type="button" role="switch" className="toggle-switch" aria-checked={automatic}
        disabled={waiting} onClick={() => void action(automatic ? 'disable' : 'enable')}><span className="toggle-knob" /></button>
    </div>
  </section>;
}
