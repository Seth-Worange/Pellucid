import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { isStandaloneNote, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, type Citation, type Question, type Source } from '../../shared/protocol.ts';
import { researchLimit, researchModes } from '../../shared/collection-research.ts';
import { COLLECTION_EXCERPT, fitsHistoryRequest, MAX_WIRE_EXCHANGES, EXCHANGE_OVERHEAD } from '../../shared/history-window.ts';
import { sourceCollections, within } from '../../shared/collections.ts';
import { mapOutsideFences } from '../../shared/markdown-utils.ts';
import { indexNote, readLibrarySourcePassages, sampleDocumentPassages, sourceChunks, type SourceSnapshot } from './document-search.ts';
import type { Answer } from './ai.ts';
import { HttpError, type Store } from './store.ts';
import { historyBudget } from './conversation-window.ts';

export const collectionId=z.string().regex(/^[0-9a-f]{32}$/);
export const researchRequest=z.strictObject({
  collectionId, mode:z.enum(researchModes), english:z.boolean().default(false),
  question:z.string().trim().max(4000).default(''),
  ids:z.array(z.uuid()).min(1).max(researchLimit).refine(ids=>new Set(ids).size===ids.length),
  history:z.array(z.strictObject({
    question:z.string().max(COLLECTION_EXCERPT.question), answer:z.string().max(COLLECTION_EXCERPT.answer),
  })).max(MAX_WIRE_EXCHANGES).refine(fitsHistoryRequest).default([]),
}).refine(r=>r.mode!=='ask' || !!r.question).refine(r=>r.mode!=='compare' || r.ids.length>=2);

type Request=z.infer<typeof researchRequest> & Pick<Question,'model'|'reasoningEffort'|'cliUsage'>;

// Each search assigns new E numbers. The client supplies prior answers without
// their source maps, so old prose references cannot safely be rebound.
function previousAnswer(answer:string) {
  return mapOutsideFences(answer,prose=>prose.replace(
    /(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)|[ \t]*(?<![!\\\[])\[[EW]\d+(?:[ \t]*[,，、][ \t]*[EW]\d+)*\](?![\](:]|\[(?![EW]\d+\]))/g,
    (match,ticks)=>ticks ? match : ''));
}

function passages(store:Store,item:Source,query:string,budget:number,overview:boolean) {
  const note=isStandaloneNote(item) ? indexNote(store.noteVersion(item.id).body) : undefined;
  // Search and overview sampling share one version and one parse. Drop its
  // text before moving on to the next source, even in a large collection.
  let archive:string|undefined;
  const snapshot:SourceSnapshot={
    archive:()=>archive ??= store.archive(item.id,item.versionId),
    chunks:sourceChunks(),
    index:item.kind==='pdf' ? store.pdfIndex(item.versionId) : undefined,
  };
  const hits=query ? (note ? note.search(query) : readLibrarySourcePassages(store,item,query,undefined,snapshot))
    .filter(hit=>![WEB_LIVE_ARCHIVE,PDF_PENDING_ARCHIVE].includes(hit.text.trim())) : [];
  if (hits.length && !overview) return hits;
  // A broad question may match one heading repeatedly. Reserve room for the
  // rest of each source, while keeping the most relevant passages first.
  const count=Math.max(1,Math.min(8,Math.floor(budget/640)));
  const ranked=hits.slice(0,Math.min(2,Math.ceil(count/3)));
  if (ranked.length===count) return ranked;
  const sample=note ? note.sample(count-ranked.length) : sampleDocumentPassages(store,item,count-ranked.length,snapshot);
  const seen=new Set(ranked.map(hit=>hit.text));
  return [...ranked,...sample.filter(hit=>!seen.has(hit.text))];
}

// Resolve membership in the Hub, never from the renderer's list or from
// model output. This route intentionally gives the model no library tools.
export async function prepareResearch(store:Store,request:Request,maxChars:number,signal:AbortSignal) {
  const {collectionId,mode,ids,question,english}=request;
  const path=store.library.nodes().find(n=>n.id===collectionId)?.path;
  const stale=()=>new HttpError(409,english?'Collection changed. Reopen it to refresh.':'合集已变更，请重新打开。');
  if (!path) throw stale();
  const minimum=220*ids.length;
  if (maxChars<minimum) throw new HttpError(400,english
    ? 'Select fewer items or choose a model with a larger context window.'
    : '请减少勾选的资料，或换用上下文窗口更大的模型');
  // Keep complete recent exchanges only when every selected item still has room.
  const history:Request['history']=[];
  let availableChars=maxChars;
  if (mode==='ask') {
    // In small windows the per-source minimum already tightly bounds replay.
    let left = Math.max(256, historyBudget(maxChars));
    for (let i=request.history.length-1;i>=0;i--) {
      const turn=request.history[i]!;
      const answer=previousAnswer(turn.answer);
      if (!turn.question.trim() || !answer.trim()) continue;
      const size=turn.question.length+answer.length;
      if (availableChars-size<minimum || size>left) break;
      left-=size+EXCHANGE_OVERHEAD;
      history.unshift({question:turn.question,answer});
      availableChars-=size;
    }
  }
  const budget=Math.floor(availableChars/ids.length);
  const overview=mode!=='ask' || /综述|总结|概括|归纳|核心观点|对比|比较|\b(?:overview|summar\w+|review|compar\w+|key points)\b/i.test(question);
  const citations:Citation[]=[], skipped:string[]=[];
  const titles=new Set<string>();
  const revision=store.library.revision();
  for (const id of ids) {
    signal.throwIfAborted();
    const source=store.source(id);
    if (store.library.isZotero(id) || !sourceCollections(source).some(p=>within(p,path))) throw stale();
    const hits=passages(store,source,question,budget,overview);
    const title=(source.noteTitleOverride && isStandaloneNote(source) ? source.noteTitleOverride : source.title).slice(0,100);
    // Allocate before ranking across sources. A long first PDF must not
    // displace a short paper or the user's selected note.
    let left=budget;
    const start=citations.length;
    for (const [index,hit] of hits.entries()) {
      const share=overview ? Math.floor(left/(hits.length-index)) : left;
      const available=share-title.length-24;
      if (available<80) break;
      const text=hit.text.slice(0,available).replace(/[\uD800-\uDBFF]$/,'').trim();
      if (!text) continue;
      const anchor=hit.anchor && {...hit.anchor,exact:hit.anchor.exact.slice(0,available)};
      citations.push({id:'E'+(citations.length+1),kind:'document',text,title,sourceId:id,versionId:source.versionId,anchor});
      left-=title.length+text.length+24;
    }
    if (start===citations.length) skipped.push(id);
    else titles.add(title.trim().normalize('NFKC').toLowerCase());
    await setImmediate(undefined,{signal});
  }
  if (revision!==store.library.revision()) throw stale();
  if (ids.length-skipped.length<(mode==='compare'?2:1))
    throw new HttpError(400,english?'Not enough readable items. Check saved text or PDF indexing.':'可读取的资料不足，请检查网页是否已保存正文、PDF 是否已建立索引。');
  const prompt=question || (mode==='compare' ? english?'Compare these sources.':'对比所选资料。' : english?'Write a thematic review.':'撰写专题综述。');
  const input:Question={
    id:randomUUID(),question:prompt,ephemeral:true,mode:'synthesize',
    model:request.model,reasoningEffort:request.reasoningEffort,cliUsage:request.cliUsage,
  };
  // The model sees titles but no local IDs. If two titles collide, number
  // sources in selection order. Keep the original titles for the UI and notes.
  const modelCitations=titles.size===ids.length-skipped.length ? citations :
    citations.map(c=>({...c,title:`${ids.indexOf(c.sourceId!)+1} · ${c.title}`}));
  const context:Parameters<Answer>[1]={
    sourceId:'collection:'+collectionId,versionId:input.id,hash:'',title:'',imageAssets:[],
    research:mode,citations:modelCitations,history,
  };
  return {input,context,evidence:{citations,skipped}};
}
