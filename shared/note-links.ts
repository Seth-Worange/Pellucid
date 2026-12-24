import { mapOutsideFences } from './markdown-utils.ts';

// A fragment is inert outside Pellucid. Never put a file path, a token or a
// captured URL in a note. The title stays readable in other Markdown editors.
const prefix = '#pellucid-source-';
export function sourceLinkId(href: string) {
  if (!href.startsWith(prefix)) return;
  const key = href.slice(prefix.length);
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(key) ? key : undefined;
}

export function noteSourceLink(id: string, title: string) {
  const href = prefix + id;
  if (!sourceLinkId(href)) throw Error('Invalid source id');
  const label = title.replace(/\s+/g, ' ').trim().replace(/[\\\x60*_\[\]<>~$|]/g, '\\$&');
  return '[' + (label || id) + '](' + href + ')';
}

// Map only the target of an internal Markdown link. Code, labels, other
// links and plain occurrences of the same UUID must remain byte-for-byte intact.
export function mapNoteLinks(body:string, resolve:(key:string)=>string) {
  if (!body.includes(prefix)) return body;
  return mapOutsideFences(body, prose => prose.replace(
    /(\x60+)[^\x60\n]*?\1|(?<![!\\])\[(?:\\.|[^\[\]\\\n]){1,800}\]\((#pellucid-source-[a-f0-9-]{36})\)/g,
    (match:string,_code:string|undefined,href:string|undefined)=>{
      const id=href && sourceLinkId(href);
      if (!id) return match;
      const key=resolve(id);
      return id===key ? match : match.slice(0,-id.length-1)+key+')';
    }));
}

export function noteSourceIds(body: string) {
  const keys = new Set<string>();
  mapNoteLinks(body,id=>{keys.add(id);return id;});
  return keys;
}
