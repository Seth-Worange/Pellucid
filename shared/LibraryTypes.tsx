import { libraryTypes, type LibraryType } from './library-view.ts';
import './library-types.css';

export function LibraryTypes({value, onChange, english = false}: {
  value: LibraryType; onChange: (type: LibraryType) => void; english?: boolean;
}) {
  const labels = english ? ['All', 'Sources', 'Notes'] : ['全部', '资料', '笔记'];
  return <div className="library-types" role="group" aria-label={english ? 'Item type' : '内容类型'}>
    <span aria-hidden="true" style={{transform:'translateX(' + libraryTypes.indexOf(value)*100 + '%)'}} />
    {libraryTypes.map((kind,i) => <button key={kind} type="button" aria-pressed={value===kind}
      onClick={() => onChange(kind)}>{labels[i]}</button>)}
  </div>;
}
