type RenderMath = (expression:string,options:{
  displayMode:boolean; throwOnError:false; strict:false; trust:false;
})=>string;

// Each app imports its own lazy KaTeX chunk. Bound both the number of entries
// and the retained text, since a single expression can produce large markup.
export function createMathContent(render:RenderMath, capacity:number) {
  const cache=new Map<string,string>();
  const maxChars=2_000_000;
  let chars=0;
  function cached(expr:string,display:boolean) {
    const clean=expr.trim();
    const key=(display ? 'D:' : 'I:')+clean;
    const hit=cache.get(key);
    if (hit!==undefined) {
      cache.delete(key);
      cache.set(key,hit);
      return hit;
    }
    const html=render(clean,{displayMode:display,throwOnError:false,strict:false,trust:false});
    const length=key.length+html.length;
    if (length>maxChars) return html;
    cache.set(key,html);
    chars+=length;
    while (cache.size>capacity || chars>maxChars) {
      const oldest=cache.entries().next().value;
      if (!oldest) break;
      chars-=oldest[0].length+oldest[1].length;
      cache.delete(oldest[0]);
    }
    return html;
  }
  return function MathContent({expr,display}:{expr:string;display:boolean}) {
    const html=cached(expr,display);
    return display
      ? <div className="math-block" dangerouslySetInnerHTML={{__html:html}}/>
      : <span className="math-inline" dangerouslySetInnerHTML={{__html:html}}/>;
  };
}
