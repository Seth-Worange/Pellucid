import { CollectionResearchIcon } from '../../../shared/action-icons.ts';
import { lazy, Suspense, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, Ellipsis, Folder, FolderMinus, FolderPlus, FolderInput, Pencil, PenLine, ListPlus } from 'lucide-react';
import { childOf, collectionLimit, leafOf, parentOf, planCollectionChange, separator, validPath, within } from '../../../shared/collections.ts';
import { L, type Locale } from './i18n.ts';
import type { useLibraryDrop } from './library-drop.ts';

const AccountDialog=lazy(()=>import('./AccountControls.tsx').then(m=>({default:m.AccountDialog})));

type Action='create'|'rename'|'move'|'remove';
type Props={
  paths:string[]; active:string; locale:Locale; select:(name:string)=>void;
  research:(path:string)=>void; add:(path:string)=>void; note:(path:string)=>void;
  drop:ReturnType<typeof useLibraryDrop>; assign:(id:string,path:string)=>void;
  save:(from:string,to:string|null)=>Promise<void>;
};

export function CollectionTree({paths,active,locale,select,add,research,note,drop,assign,save}:Props) {
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const [open,expand]=useState(true);
  const [folded,fold]=useState(new Set<string>());
  const [target,setTarget]=useState('');
  const [action,setAction]=useState<Action>();
  const [value,setValue]=useState('');
  const [pending,setPending]=useState(false);
  const [failed,setFailed]=useState(false);
  const menu=useRef<HTMLDivElement>(null);
  const create=tr('新建合集','New collection'), child=tr('新建子合集','New subcollection');
  const rename=tr('重命名','Rename'), move=tr('移动到…','Move to…'), remove=tr('删除合集','Delete collection');
  const title=action==='remove'?remove:action==='move'?move:action==='rename'?rename:target?child:create;
  const parent=action==='create'?target:action==='move'?value:parentOf(target);
  const next=action==='remove'?null:childOf(parent,action==='move'?leafOf(target):value.trim());
  const from=action==='create'?'':target;
  const naming=action==='create'||action==='rename';
  const invalid=naming && (!value.trim() || value.includes(separator));
  const issue=!action || invalid || next===from ? undefined : from ? planCollectionChange(paths,from,next)
    : !validPath(next!) ? 'invalid' : paths.includes(next!) ? 'duplicate' : undefined;
  const warning=naming && value.includes(separator) ? tr('名称中不能包含分隔符「 › 」','Names cannot contain the path separator “ › ”')
    :failed||issue==='missing'?tr('合集已变更或操作失败，请刷新后重试','Could not update this collection. Refresh and try again.')
    :issue==='duplicate' && action==='remove'?tr('上一级已有同名合集。请先移动或重命名冲突的子合集。','A collection at the destination has the same name. Move or rename the conflicting subcollection first.')
    :issue==='duplicate'?tr('目标位置已有同名合集','A collection with this name already exists')
    :issue==='invalid'?tr('请检查合集名称和层级','Check the collection name and nesting depth.'):'';
  const disabled=pending || invalid || next===from || typeof issue==='string';
  function begin(kind:Action,path=target) {
    setFailed(false); setTarget(path); setAction(kind);
    setValue(kind==='rename'?leafOf(path):kind==='move'?parentOf(path):'');
  }
  async function submit() {
    if (disabled) return;
    setPending(true);
    try {
      await save(from,next);
      fold(new Set([...folded].filter(path=>!within(next??parent,path) && (!from || !within(path,from)))));
      expand(true);
      setAction(undefined);
    } catch { setFailed(true); }
    finally { setPending(false); }
  }
  function showMenu(path:string,x:number,y:number) {
    setTarget(path);
    const el=menu.current!;
    el.showPopover();
    el.style.top=Math.max(8,Math.min(y,innerHeight-el.offsetHeight-8))+'px';
    el.style.left=Math.max(8,Math.min(x,innerWidth-el.offsetWidth-8))+'px';
  }
  function deletionNotice() {
    const result=parent
      ? tr('其中的资料和子合集会移到「'+parent+'」。','Items and subcollections will move to “'+parent+'”.')
      : tr('子合集会移到顶层。没有其他合集的资料会移到「未整理」。','Subcollections move to the top level. Items without other collections become unfiled.');
    const same=paths.includes(childOf(target,leafOf(target)));
    return tr('删除「'+target+'」？','Delete “'+target+'”? ')+result+(same
      ? tr('同名子合集会保留，所有资料都不会被删除。','The same-named subcollection and all items will be kept.')
      : tr('所有资料都会保留。','All items will be kept.'));
  }
  const nodes=[];
  let levels=1;
  let hidden='';
  if(open) for(const [index,path] of paths.entries()) {
    const depth=path.split(separator).length-1;
    levels=Math.max(levels,depth);
    if(hidden && within(path,hidden)) continue;
    const branch=parentOf(paths[index+1]??'')===path;
    hidden=branch && folded.has(path)?path:'';
    const label=tr('合集操作','Collection actions')+' · '+path;
    nodes.push(<div key={path} className="lib-col-item" style={{'--tree-depth':depth} as CSSProperties}
      onContextMenu={e=>{e.preventDefault();showMenu(path,e.clientX,e.clientY);}}>
      {branch && <button className="icon-btn xs" type="button" aria-expanded={!hidden} aria-label={(hidden?tr('展开','Expand'):tr('收起','Collapse'))+' · '+path}
        onClick={()=>{const updated=new Set(folded); if(updated.has(path))updated.delete(path);else updated.add(path);fold(updated);}}>
        {hidden?<ChevronRight size={13}/>:<ChevronDown size={13}/>}
      </button>}
      <button className={'lib-nav-row'+(path===active?' active':'')} type="button" title={path} aria-label={path}
        aria-current={path===active?'true':undefined} onClick={()=>select(path===active?'all':path)}
        {...drop(id=>assign(id,path))}>
        <Folder size={14} strokeWidth={1.7}/><span className="lib-nav-label">{leafOf(path)}</span>
      </button>
      <div className="lib-col-actions">
        <button type="button" className="icon-btn xs" title={child} aria-label={child+' · '+path} onClick={()=>begin('create',path)}><FolderPlus size={14}/></button>
        <button type="button" className="icon-btn xs" aria-label={label} title={label} onClick={e=>{
          const rect=e.currentTarget.getBoundingClientRect();showMenu(path,rect.right-32,rect.bottom+3);
        }}><Ellipsis size={15}/></button>
      </div>
    </div>);
  }
  return <>
    <div className="lib-section-head">
      <button type="button" className="lib-section-toggle" aria-expanded={open} onClick={()=>expand(!open)}>
        {open?<ChevronDown size={13}/>:<ChevronRight size={13}/>}<span>{tr('合集','Collections')}</span>
      </button>
      <button type="button" className="icon-btn xs" aria-label={create} title={create} onClick={()=>begin('create','')}><FolderPlus size={13}/></button>
    </div>
    {!!nodes.length && <div className="lib-col-tree" style={{'--tree-levels':levels} as CSSProperties}>{nodes}</div>}
    <div className="note-export-menu" data-liquid-glass="popover" ref={menu} popover="auto" onClick={e=>{
      if ((e.target as Element).closest('button')) e.currentTarget.hidePopover();
    }}>
      <button type="button" onClick={()=>begin('create')}><FolderPlus size={15}/>{child}</button>
      <button type="button" onClick={()=>note(target)}><PenLine size={15}/>{tr('新建笔记','New note')}</button>
      <button type="button" onClick={()=>research(target)}><CollectionResearchIcon size={16} strokeWidth={1.85} />{tr('合集研究','Collection research')}</button>
      <button type="button" onClick={()=>add(target)}><ListPlus size={15}/>{tr('添加到此合集','Add items here')}</button>
      <hr/>
      <button type="button" onClick={()=>begin('rename')}><Pencil size={15}/>{rename}</button>
      <button type="button" onClick={()=>begin('move')}><FolderInput size={15}/>{move}</button>
      <button type="button" className="danger" onClick={()=>begin('remove')}><FolderMinus size={15}/>{remove}</button>
    </div>
    {action && <Suspense fallback={null}><AccountDialog locale={locale} title={title} icon={action==='remove'?<FolderMinus size={20}/>:<Folder size={20}/>}
      pending={pending} danger={action==='remove'} disabled={disabled} cancel={()=>setAction(undefined)}
      description={action==='remove'?deletionNotice():target}
      action={{label:action==='remove'?remove:action==='create'?tr('创建','Create'):tr('保存','Save'),run:()=>void submit()}}>
      {action==='move'?<select className="collection-field" autoFocus value={value} aria-label={move} disabled={pending} onChange={e=>{setFailed(false);setValue(e.target.value);}}>
        <option value="">{tr('顶层','Top level')}</option>
        {paths.filter(p=>!within(p,target)).map(p=><option key={p} value={p}>{p}</option>)}
      </select>:action!=='remove'&&<input className="collection-field" maxLength={collectionLimit} autoFocus value={value} aria-label={title} placeholder={tr('合集名称','Collection name')}
        onFocus={e=>e.target.select()} onChange={e=>{setFailed(false);setValue(e.target.value);}} disabled={pending}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)void submit();}}/>}
      {warning && <p className="error" role="alert">{warning}</p>}
    </AccountDialog></Suspense>}
  </>;
}
