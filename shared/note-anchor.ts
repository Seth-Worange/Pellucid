import { anchorPageHash, MAX_QUOTE_CHARS, type Anchor } from './protocol.ts';

export function noteAnchor(body:string,from:number,to:number,hash?:string):Anchor | undefined {
  const raw=body.slice(from,to);
  const exact=raw.trim();
  if (!exact || exact.length>MAX_QUOTE_CHARS) return;
  const start=from+raw.length-raw.trimStart().length;
  return {note:true,exact,start,pageHash:hash ?? anchorPageHash(body),
    prefix:body.slice(Math.max(0,start-40),start),suffix:body.slice(start+exact.length,start+exact.length+40)};
}

// Never move a mark onto a different identical sentence just because it is closer.
export function locateNoteMark(body:string,anchor:Anchor,hash?:string) {
  if (anchor.note) return locateTextMark(body,anchor,hash);
}

export function locateTextMark(body:string,anchor:Anchor,hash?:string) {
  const {start,exact,prefix,suffix}=anchor;
  if (!exact) return;
  if (body.startsWith(exact,start) && (hash ?? anchorPageHash(body))===anchor.pageHash) return {from:start,to:start+exact.length};
  const first=body.indexOf(exact);
  if (first<0) return;
  if (body.indexOf(exact,first+1)<0) return {from:first,to:first+exact.length};
  const surrounding=prefix+exact+suffix;
  const match=body.indexOf(surrounding);
  if (match<0 || body.indexOf(surrounding,match+1)>=0) return;
  return {from:match+prefix.length,to:match+prefix.length+exact.length};
}
