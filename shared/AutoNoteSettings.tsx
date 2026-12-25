import type { ReadingOrganizer } from './protocol.ts';

export function AutoNoteSettings({ id, basis, busy, en, change }: {
  id: string; basis?: ReadingOrganizer; busy: boolean; en?: boolean; change: (checked: boolean) => void;
}) {
  const questions = basis?.materials.filter(item => item.dialogue) ?? [];
  const hint = en ? 'AI drafts changes from annotations and relevant chats when idle. Review before applying.'
    : '空闲时用模型整理批注和相关问答，确认后写入笔记';
  return <>
    <div className="note-preparation-row">
      <label htmlFor={id} title={hint}>{en ? 'Auto-draft for this source' : '自动整理此资料'}</label>
      <button id={id} type="button" role="switch" className="toggle-switch" title={hint}
        aria-checked={!!basis?.autoPrepare} disabled={busy || !basis}
        onClick={() => change(!basis?.autoPrepare)}><span className="toggle-knob" /></button>
    </div>
    {questions.length > 0 && <details className="note-related-questions">
      <summary>{en ? 'Candidate questions' : '候选问答'} · {questions.length}</summary>
      <ul>{questions.map(item => <li key={item.id}>{item.comment}</li>)}</ul>
    </details>}
  </>;
}
