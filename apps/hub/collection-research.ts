import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { isStandaloneNote, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, type Citation, type Question, type Source } from '../../shared/protocol.ts';
import { researchLimit, researchModes } from '../../shared/collection-research.ts';
import { sourceCollections, within } from '../../shared/collections.ts';
import { indexNote, readLibrarySourcePassages, sampleSourcePassages, type Answer } from './ai.ts';
import { HttpError, type Store } from './store.ts';

export const collectionId=z.string().regex(/^[0-9a-f]{32}$/);
export const researchRequest=z.strictObject({
  collectionId, mode:z.enum(researchModes), english:z.boolean().default(false),
  question:z.string().trim().max(4000).default(''),
  ids:z.array(z.uuid()).min(1).max(researchLimit).refine(ids=>new Set(ids).size===ids.length),
  history:z.array(z.strictObject({question:z.string().max(4000),answer:z.string().max(2400)})).max(2).default([]),
}).refine(r=>r.mode!=='ask' || !!r.question).refine(r=>r.mode!=='compare' || r.ids.length>=2);

type Request=z.infer<typeof researchRequest>;

function passages(store:Store,item:Source,query:string,budget:number) {
  if (query) {
    const hits=isStandaloneNote(item)
      ? indexNote(store.noteVersion(item.id).body).search(query)
      : readLibrarySourcePassages(store,item,query);
    if (hits.length) return hits.filter(hit=>![WEB_LIVE_ARCHIVE,PDF_PENDING_ARCHIVE].includes(hit.text.trim()));
  }
  return sampleSourcePassages(store,item,Math.max(1,Math.min(8,Math.floor(budget/640))));
}

// Resolve membership in the Hub, never from the renderer's list or from
// model output. This route intentionally gives the model no library tools.
export async function prepareResearch(store:Store,request:Request,maxChars:number,signal:AbortSignal) {
  const {collectionId,mode,ids,question,english}=request;
  const path=store.library.nodes().find(n=>n.id===collectionId)?.path;
  const stale=()=>new HttpError(409,english?'Collection changed. Reopen it to refresh.':'合集已变更，请重新打开。');
  if (!path) throw stale();
  const budget=Math.floor(maxChars/ids.length);
  if (budget<220) throw new HttpError(400,english?'Select fewer items or increase the context limit.':'请减少勾选的资料，或调高上下文上限。');
  const citations:Citation[]=[], skipped:string[]=[];
  const revision=store.library.revision();
  for (const id of ids) {
    signal.throwIfAborted();
    const source=store.source(id);
    if (store.library.isZotero(id) || !sourceCollections(source).some(p=>within(p,path))) throw stale();
    const hits=passages(store,source,question,budget);
    const title=(source.noteTitleOverride && isStandaloneNote(source) ? source.noteTitleOverride : source.title).slice(0,100);
    // Allocate before ranking across sources. A long first PDF must not
    // displace a short paper or the user's selected note.
    let left=budget;
    const start=citations.length;
    for (const [index,hit] of hits.entries()) {
      const share=question ? left : Math.floor(left/(hits.length-index));
      const available=share-title.length-24;
      if (available<80) break;
      const text=hit.text.slice(0,available).replace(/[\uD800-\uDBFF]$/,'').trim();
      if (!text) continue;
      const anchor=hit.anchor && {...hit.anchor,exact:hit.anchor.exact.slice(0,available)};
      citations.push({id:'E'+(citations.length+1),kind:'document',text,title,sourceId:id,versionId:source.versionId,anchor});
      left-=title.length+text.length+24;
    }
    if (start===citations.length) skipped.push(id);
    await setImmediate(undefined,{signal});
  }
  if (revision!==store.library.revision()) throw stale();
  if (ids.length-skipped.length<(mode==='compare'?2:1))
    throw new HttpError(400,english?'Not enough readable items. Check saved text or PDF indexing.':'可读取的资料不足，请检查网页是否已保存正文、PDF 是否已建立索引。');
  const prompt=question || (mode==='compare' ? english?'Compare these sources.':'对比所选资料。' : english?'Write a thematic review.':'撰写专题综述。');
  const input:Question={id:randomUUID(),question:prompt,ephemeral:true,mode:'synthesize'};
  const context:Parameters<Answer>[1]={
    sourceId:'collection:'+collectionId,versionId:input.id,hash:'',title:'',imageAssets:[],
    research:mode,citations,history:mode==='ask' ? request.history : [],
  };
  return {input,context,evidence:{citations,skipped}};
}
