import { useEffect, useState } from 'react';
import { FolderOpen, Trash2 } from 'lucide-react';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { CustomSelect } from '../../../shared/CustomSelect.tsx';
import { AccountDialog } from './AccountControls.tsx';
import { InfoTip } from './InfoTip.tsx';
import { checkAttachments, type AttachmentApi, type AttachmentSummary } from './attachment-cleanup.ts';
import { L, type Locale } from './i18n.ts';
import { canRestart } from './Updates.tsx';

const groups = [
  ['pdf', 'PDF 文档', 'PDF files', '#5088dd'],
  ['media', '图片与附件', 'Images & attachments', '#32a38d'],
  ['archive', '归档正文', 'Archived text', '#e9a647'],
  ['database', '笔记、会话与索引', 'Notes, chats & index', '#a080d3'],
  ['journal', '数据库日志', 'Database journal', '#8795ac'],
  ['other', '其他', 'Other', '#8795ac'],
] as const;
type Storage = { path: string; total: number; bytes: Record<string, number>; free: number | null; fixedLocation: boolean };
type Cache = {used:number;limit:number;choices:number[]};
type CacheAction = 'status'|'limit'|'clear';
const bridge = (window as unknown as { pellucidDesktop?: {
  cache?:(action:CacheAction,value?:number)=>Promise<Cache>;
  storage?: () => Promise<Storage>; changeStorage: (english: boolean) => Promise<boolean>;
} }).pellucidDesktop;
export const hasStorage = !!bridge?.storage;
function size(bytes: number) {
  const i = Math.min(4, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return Number((bytes / 1000 ** i).toFixed(2)) + ' ' + ['B','KB','MB','GB','TB'][i];
}

function CacheSettings({locale}:{locale:Locale}) {
  const [cache,setCache]=useState<Cache>();
  const [action,setAction]=useState<CacheAction>();
  const [error,setError]=useState(false);
  const l=(zh:string,en:string)=>L(locale,zh,en);
  async function run(next:CacheAction,value?:number) {
    setAction(next);
    setError(false);
    try { setCache(await bridge!.cache!(next,value)); }
    catch { setError(true); }
    finally { setAction(undefined); }
  }
  useEffect(()=>{void run('status');},[]);
  const label=l('缓存上限','Cache limit');
  const refresh=l('刷新缓存用量','Refresh cache usage');
  return <section className="settings-card settings-stack" aria-busy={!!action}>
    <div className="section-head">
      <strong className="field-title-row">{l('网页缓存','Web cache')}<InfoTip label={l('关于网页缓存','About web cache')}
        text={l('启动时和每 5 分钟检查一次，超出上限时自动清理。仅清理可重新下载的网页资源，保留登录状态、离线正文和附件。',
          'Checked at startup and every 5 minutes. Exceeding the limit clears downloadable web resources. Sign-ins, offline text and attachments are kept.')}/></strong>
      <div className="actions">
        <span role="status">{cache && size(cache.used)}</span>
        <button type="button" className="icon-btn sm" aria-label={refresh} title={refresh} disabled={!!action}
          onClick={()=>void run('status')}><RefreshIcon busy={action==='status'}/></button>
      </div>
    </div>
    {cache && <div className="section-head">
      <span>{label}</span>
      <div className="actions">
        <CustomSelect size="sm" ariaLabel={label} value={String(cache.limit)} disabled={!!action}
          options={cache.choices.map(n=>({value:String(n),label:n+' MB'}))} onChange={value=>void run('limit',Number(value))}/>
        <button type="button" className="tool-btn" disabled={!!action || !cache.used} onClick={()=>void run('clear')}>
          {action==='clear' ? l('正在清理…','Clearing…') : l('清理缓存','Clear cache')}</button>
      </div>
    </div>}
    {error && <p className="error" role="alert">{l('缓存操作失败，请刷新后重试。','Could not update the cache. Refresh and try again.')}</p>}
  </section>;
}

type StorageProps = { locale:Locale; api:AttachmentApi; token:string };

export function StorageSettings({ locale,api,token }: StorageProps) {
  const [data, setData] = useState<Storage>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [unused,setUnused]=useState<AttachmentSummary>();
  const [confirming,setConfirming]=useState(false);
  const [cleaning,setCleaning]=useState(false);
  const [notice,setNotice]=useState<'changed'|'busy'|'failed'>();
  const [scanError,setScanError]=useState<'scan'|'incomplete'>();
  const scanning=!unused && !scanError;
  const feedback=scanError ?? notice;
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const messages={
    changed:l('图片清单已更新，请重新确认。','The list of images changed. Review it again.'),
    busy:l('请先保存草稿并等待当前任务完成。','Save drafts and wait for active tasks to finish.'),
    failed:l('部分图片未能清理，请稍后重试。','Some images could not be removed. Try again later.'),
    incomplete:l('有归档缺失或损坏，已暂停图片清理。','An archive is missing or damaged. Image cleanup is paused.'),
    scan:l('无法核对图片引用，请刷新后重试。','Could not verify image references. Refresh and try again.'),
  };
  function reload() {
    setLoading(true);
    setUnused(undefined);
    setRefresh(n=>n+1);
  }
  async function clean() {
    if (!unused || cleaning) return;
    setCleaning(true);
    setNotice(undefined);
    try {
      const result=await checkAttachments(api,token,'clean',unused.stamp);
      if (result.changed) setNotice('changed');
      else if (result.failed) setNotice('failed');
    } catch (e) {
      setNotice(e instanceof Error && e.cause==='attachmentBusy' ? 'busy' : 'failed');
    } finally {
      setCleaning(false);
      setConfirming(false);
      reload();
    }
  }
  useEffect(() => {
    let current = true;
    setError('');
    setUnused(undefined);
    setScanError(undefined);
    void checkAttachments(api,token,'inspect')
      .then(result=>{if(current) setUnused(result);})
      .catch(error=>{if(current) setScanError(error?.cause==='attachmentIncomplete'?'incomplete':'scan');});
    bridge?.storage?.().then(result => { if (current) setData(result); })
      .catch(e => { if (current) setError(e.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [refresh,api,token]);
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
        <strong className="field-title-row">{L(locale, '本地资料库', 'Local library')}<InfoTip label={L(locale,'本机用量说明','About local storage')}
          text={L(locale,'包含本机附件、离线正文、搜索索引和数据库日志。云端文件空间只统计上传的 PDF 和图片，文字单独计量。',
            'Includes local attachments, offline text, search indexes and database logs. Cloud file storage counts uploaded PDFs and images. Text is metered separately.')}/></strong>
        <button type="button" className="icon-btn sm" disabled={busy || loading || cleaning || scanning} aria-busy={loading || scanning} aria-label={retry} title={retry}
          onClick={() => { setNotice(undefined); reload(); }}><RefreshIcon busy={loading || scanning}/></button>
      </div>
      {data ? <>
        <div className="storage-summary"><strong>{size(data.total)}</strong>
          {data.free !== null && <span className="muted">{L(locale,'磁盘可用 ','Free on disk ')}{size(data.free)}</span>}
        </div>
        <div className="storage-bar" aria-hidden="true">
          {groups.map(([key,,,color]) => data.bytes[key] > 0 && <i key={key} style={{ background: color, flex: data.bytes[key] }}/>)}
        </div>
        <dl>{groups.map(([key, zh, en, color]) => data.bytes[key]>0 && <div key={key}>
          <dt><i style={{ background: color }}/>{L(locale,zh,en)}</dt><dd>{size(data.bytes[key])}</dd>
        </div>)}</dl>
        <div className="section-head">
          <span className="field-title-row">{l('未使用的图片','Unused images')}<InfoTip label={l('关于图片清理','About image cleanup')}
            text={l('从首次检测到没有资料引用时起保留 7 天，之后自动清理。重新使用会重置计时。仅清理本机图片，不影响云端。',
              'Unused images are kept for 7 days after detection. Reuse resets the timer. Cleanup only affects local images.')}/></span>
          <div className="actions">
            <span role="status">{unused ? size(unused.bytes) : scanError ? '—' : '…'}</span>
            <button type="button" className="tool-btn" disabled={!unused?.count || busy || cleaning || loading}
              onClick={()=>setConfirming(true)}>{l('清理图片…','Clean up…')}</button>
          </div>
        </div>
        {feedback && <p role="alert" className="error">{messages[feedback]}</p>}
        {confirming && unused && <AccountDialog locale={locale} danger icon={<Trash2 size={22}/>} pending={cleaning}
          title={l('清理未使用的图片？','Remove unused images?')}
          description={l(`将立即从本机永久删除 ${unused.count} 张图片（${size(unused.bytes)}），包括保留期内的图片。此操作无法撤销。`,
            `Permanently delete ${unused.count} local image(s) (${size(unused.bytes)}), including images within the 7-day retention period. This cannot be undone.`)}
          cancel={()=>setConfirming(false)} action={{label:l('永久删除','Delete permanently'),run:()=>void clean()}}/>}
      </> : !error && <span role="status">{L(locale,'正在计算…','Calculating…')}</span>}
    </section>
    {bridge?.cache && <CacheSettings locale={locale}/>}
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
