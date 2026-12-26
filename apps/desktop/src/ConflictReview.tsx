import { useState } from 'react';
import { AlertCircle, ChevronLeft, ChevronRight, Cloud, Monitor } from 'lucide-react';
import type { ConflictChange, ConflictField, ConflictPreview } from '../../../shared/cloud-sync.ts';
import { L, type Locale } from './i18n.ts';

const fields: Record<ConflictField, [string,string]> = {
  title:['标题','Title'], note:['笔记正文','Note text'], version:['资料正文','Source text'],
  annotations:['批注','Annotation'], turns:['问答','Conversation'], chat:['会话标题','Conversation title'],
  insights:['收录','Saved answer'], knowledge_cards:['知识卡片','Knowledge card'],
  reading_materials:['整理素材','Note material'], organizer:['笔记整理','Note settings'],
  collection:['合集','Collections'], position:['阅读进度','Reading progress'], pinned:['置顶','Pinned'],
  meta:['资料信息','Source details'], drawing:['PDF 标记','PDF markup'], pdf:['PDF 原件','PDF file'],
  image:['图片','Image'], trash:['回收站','Trash'],
};
const sides = ['local','cloud'] as const;
type Side = typeof sides[number];
type Props = {
  data: ConflictPreview; locale: Locale; waiting: boolean;
  retry?: () => void; choose: (side: Side) => void;
};

// Bound the work for long notes. Jump to the first difference even when the
// matching prefix is hundreds of lines long. Render as text, never as HTML.
function excerpt(value: string, other: string, locale: Locale) {
  let from = 0, end = value.length;
  while (from < end && value[from] === other[from]) from++;
  let tail = other.length;
  while (end > from && tail > from && value[end - 1] === other[tail - 1]) { end--; tail--; }
  const prefix = value.slice(0,from);
  const line = (prefix.match(/\n/g)?.length ?? 0) + 1;
  const start = Math.max(0,from - 64,prefix.lastIndexOf('\n',prefix.lastIndexOf('\n')-1)+1);
  const stop = Math.min(value.length,from + 250,end + 64);
  const clipped = start > 0 || stop < value.length;
  const body = <div className="conflict-text">
    {start > 0 && '…'}{value.slice(start,from)}<mark>{value.slice(from,Math.min(end,stop)) || L(locale,'（此处为空）','(empty)')}</mark>
    {end < stop && value.slice(end,stop)}{stop < value.length && '…'}
  </div>;
  return <>{line > 1 && <small>{L(locale,`第 ${line} 行`,`Line ${line}`)}</small>}{body}
    {clipped && <details><summary>{L(locale,'查看全文','Full text')}</summary><div className="conflict-text" tabIndex={0}>{value}</div></details>}
  </>;
}

export function ConflictReview({data,locale,waiting,retry,choose}:Props) {
  const [index,setIndex] = useState(0);
  const l = (cn:string,en:string) => L(locale,cn,en);
  if (data.cloud.invalid) return <div className="sync-unavailable" role="status">
    <AlertCircle size={17}/>
    <div><strong>{data.issue === 'incomplete' ? l('需要重新读取云端副本','Cloud copy needs to be fetched again') :
      l('当前版本无法读取云端副本','This version cannot read the cloud copy')}</strong>
      <p>{retry ? l('未覆盖任何内容。请重试同步，若仍失败，请检查各设备是否为最新版本。',
        'No data was overwritten. Retry sync, then check for updates on all devices if needed.') :
        l('未覆盖任何内容。请恢复同步后重试。','No data was overwritten. Resume sync to try again.')}</p></div>
    {retry && <button type="button" className="tool-btn" disabled={waiting} onClick={retry}>{l('重试同步','Retry sync')}</button>}
  </div>;
  const changes = data.changes ?? [];
  const change = changes[index];
  function value(side:Side, item: ConflictChange) {
    const text = item[side], other = item[side === 'local' ? 'cloud' : 'local'];
    if (item.field === 'trash') return text ? l('在回收站','In Trash') : l('在资料库','In library');
    if (text === undefined) return l('无此项','No entry');
    if (item.field === 'pinned') return text === '1' ? l('已置顶','Pinned') : l('未置顶','Not pinned');
    if (item.field === 'pdf') return text + ' B';
    if (item.field === 'image' || item.field === 'drawing') return l('已添加','Present');
    if (!text) return item.field === 'collection' ? l('未整理','Unfiled') : l('无文本','No text');
    if (text === other) return l('内容相同，关联信息不同','Same text, different metadata');
    return excerpt(text,other ?? '',locale);
  }
  return <div className="settings-stack conflict-review">
    {change && <div className="section-head">
      <strong aria-live="polite">{l(...fields[change.field])}</strong>
      {changes.length > 1 && <div className="actions">
        <button type="button" className="icon-btn sm" aria-label={l('上一项差异','Previous difference')} disabled={!index} onClick={()=>setIndex(index-1)}><ChevronLeft size={15}/></button>
        <span>{index+1} / {changes.length}</span>
        <button type="button" className="icon-btn sm" aria-label={l('下一项差异','Next difference')} disabled={index+1>=changes.length} onClick={()=>setIndex(index+1)}><ChevronRight size={15}/></button>
      </div>}
    </div>}
    <div className="sync-versions" key={index}>{sides.map(side=>{
      const v=data[side], local=side==='local';
      return <div key={side} className="settings-stack">
        <strong>{local ? <Monitor size={15}/> : <Cloud size={15}/>}{local?l('本机','This device'):l('云端','Cloud')}</strong>
        <div>{v.missing ? l('尚未导入','Not imported') : v.purged ? l('已彻底删除','Permanently deleted') : <>
          {v.deleted && change?.field!=='trash' && <small>{l('在回收站','In Trash')}</small>}
          {change ? value(side,change) : <div className="conflict-text">{v.text || l('无法自动合并','Could not merge automatically')}</div>}
        </>}</div>
        {!v.missing && <div><button type="button" disabled={waiting} onClick={()=>choose(side)}>
          {v.purged ? l('确认删除','Confirm deletion') : local?l('保留本机版本','Keep local'):data.local.missing?l('重试导入','Retry import'):l('保留云端版本','Keep cloud')}
        </button></div>}
      </div>;
    })}</div>
    {!!data.total && data.total>1 && <small>{data.total>changes.length ?
      l(`仅预览前 ${changes.length} 项。选择将应用于此资料的全部 ${data.total} 项差异。`,`Showing the first ${changes.length}. Your choice applies to all ${data.total} differences in this source.`) :
      l(`选择将应用于这份资料的全部 ${data.total} 项差异。`,`Your choice applies to all ${data.total} differences in this source.`)}</small>}
  </div>;
}
