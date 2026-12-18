import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { L, type Locale } from './i18n.ts';
import { canRestart } from './Updates.tsx';

const groups = [
  ['pdf', 'PDF 文档', 'PDF files', '#5088dd'],
  ['media', '图片与附件', 'Images & attachments', '#32a38d'],
  ['archive', '归档正文', 'Archived text', '#e9a647'],
  ['database', '笔记、会话与索引', 'Notes, chats & index', '#a080d3'],
  ['other', '其他', 'Other', '#8795ac'],
] as const;
type Storage = { path: string; total: number; bytes: Record<string, number>; free: number | null; fixedLocation: boolean };
const bridge = (window as unknown as { pellucidDesktop?: {
  storage?: () => Promise<Storage>; changeStorage: (english: boolean) => Promise<boolean>;
} }).pellucidDesktop;
export const hasStorage = !!bridge?.storage;
function size(bytes: number) {
  const i = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return Number((bytes / 1024 ** i).toFixed(1)) + ' ' + ['B','KB','MB','GB','TB'][i];
}

export function StorageSettings({ locale }: { locale: Locale }) {
  const [data, setData] = useState<Storage>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    setError('');
    bridge?.storage?.().then(result => { if (current) setData(result); })
      .catch(e => { if (current) setError(e.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [refresh]);
  async function change() {
    if (!canRestart()) { setError(L(locale, '请先保存修改并完成进行中的任务。', 'Finish active tasks and save edits first.')); return; }
    setBusy(true);
    setError('');
    try { await bridge!.changeStorage(locale === 'en'); }
    catch (err) { setError(String(err).replace(/^.*?Error: (?:.*?Error: )?/, '')); }
    finally { setBusy(false); }
  }
  const retry = L(locale,'刷新','Refresh');
  return <div className="settings-stack storage-settings">
    <section className="settings-card settings-stack">
      <div className="section-head">
        <strong>{L(locale, '本地资料库', 'Local library')}</strong>
        <button type="button" className="icon-btn sm" disabled={busy || loading} aria-busy={loading} aria-label={retry} title={retry}
          onClick={() => { setLoading(true); setRefresh(n => n + 1); }}><RefreshIcon busy={loading}/></button>
      </div>
      {data ? <>
        <div className="storage-summary"><strong>{size(data.total)}</strong>
          {data.free !== null && <span className="muted">{L(locale,'磁盘可用 ','Free on disk ')}{size(data.free)}</span>}
        </div>
        <div className="storage-bar" aria-hidden="true">
          {groups.map(([key,,,color]) => data.bytes[key] > 0 && <i key={key} style={{ background: color, flex: data.bytes[key] }}/>)}
        </div>
        <dl>{groups.map(([key, zh, en, color]) => <div key={key}>
          <dt><i style={{ background: color }}/>{L(locale,zh,en)}</dt><dd>{size(data.bytes[key])}</dd>
        </div>)}</dl>
      </> : !error && <span role="status">{L(locale,'正在计算…','Calculating…')}</span>}
    </section>
    {data && <section className="settings-card settings-stack">
      <div className="section-head">
        <strong>{L(locale,'存储位置','Location')}</strong>
        {!data.fixedLocation && <button className="tool-btn" disabled={busy || loading} onClick={() => void change()}>
          <FolderOpen size={15}/>{L(locale,'更改位置','Change location')}</button>}
      </div>
      <div className="storage-path">{data.path}</div>
      {data.fixedLocation && <span className="muted">{L(locale,'由环境变量 PELLUCID_DATA_DIR 指定','Set by PELLUCID_DATA_DIR')}</span>}
    </section>}
    {busy && <p role="status">{L(locale,'正在处理，请保留存储设备连接…','Please keep the drive connected…')}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}
