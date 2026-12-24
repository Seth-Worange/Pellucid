// Standard Mermaid comments keep resized diagrams portable to other Markdown readers.
const sizeLine=/^%% pellucid:width=(1[5-9]|[2-9]\d|100)%\n/;
const fence='\x60\x60\x60';

export function diagramSource(text:string) {
  const start=text.indexOf('\n')+1, end=text.lastIndexOf('\n');
  const body=text.slice(start,end);
  const size=body.match(sizeLine);
  return { code:size ? body.slice(size[0].length) : body, width:size ? Number(size[1]) : undefined };
}

export function diagramBlock(code:string,width?:number,original?:string) {
  const opening=original?.slice(0,original.indexOf('\n')) ?? fence+'mermaid';
  const closing=original?.slice(original.lastIndexOf('\n')+1) ?? fence;
  const size=width && Number.isInteger(width) && width>=15 && width<=100 ? '%% pellucid:width='+width+'%\n' : '';
  return opening+'\n'+size+code+'\n'+closing;
}
