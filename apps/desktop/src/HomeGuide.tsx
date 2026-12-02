import { useRef } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, FileText, Highlighter, ListPlus, MessageSquare } from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import './home-guide.css';

const lessons = [
  ['打开一份资料', 'Open a source', '从 PDF、Markdown 或网页开始。先用这篇短文练习。', 'Bring in a PDF, Markdown file, or web link. Start with this sample article.'],
  ['标出值得留下的一句', 'Highlight a passage', '阅读时可以划选原文，再高亮或写批注。试着划选或点击示例句。', 'Select text while reading to highlight or annotate it. Try selecting or clicking the sample sentence.'],
  ['围绕选区提问', 'Ask about the passage', '问答可以带上刚选中的原文。点一下示例问题，看看回答。', 'A question can include the passage you selected. Try the sample question.'],
  ['把回答带进笔记', 'Keep an answer', '把有价值的回答加入整理，就能和原文高亮放在一起。', 'Bring a useful answer into your notes alongside the highlighted passage.'],
  ['你的第一份阅读笔记', 'Your first reading note', '正式笔记可以继续手写，也可以发布到设置中启用的笔记软件。', 'You can edit your own reading notes and publish them to the destination you chose in Settings.'],
] as const;

export function HomeGuide({ locale, step, onStep, onClose, onImport }: {
  locale: Locale; step: number; onStep: (step: number) => void; onClose: () => void; onImport: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const line = lessons[step]!;
  const title = L(locale, '光入水时', 'When light enters water');
  const passage = L(locale, '光从空气斜着进入水中，会向法线偏折。', 'Light entering water at an angle bends toward the normal.');
  const question = L(locale, '垂直入水也会拐弯吗？', 'What if the light enters straight on?');
  const answer = L(locale, '垂直入射时，光在水中的速度仍会变慢，方向却保持不变。', 'At normal incidence, light still travels more slowly in water, but its direction stays the same.');
  const advance = (next: number) => { onStep(next); heading.current?.focus({ preventScroll: true }); };

  return <section className="home-guide" id="home-guide" aria-label={L(locale, '阅读入门', 'Reading guide')}>
    <div className="guide-instructions">
      <div className="guide-byline"><BookOpen size={15} />{L(locale, '阅读入门', 'Reading guide')}</div>
      <h2 ref={heading} tabIndex={-1} aria-live="polite">{L(locale, line[0], line[1])}</h2>
      <p>{L(locale, line[2], line[3])}</p>
      <div className="guide-navigation">
        {step > 0 && <button type="button" className="icon-btn sm" aria-label={L(locale, '上一步', 'Previous step')} onClick={() => advance(step - 1)}><ArrowLeft size={15} /></button>}
        <span className="guide-progress" aria-label={L(locale, `第 ${step + 1} 步，共 5 步`, `Step ${step + 1} of 5`)}>{lessons.map((_, i) => <i key={i} data-reached={i <= step} />)}</span>
        <span className="tabular">{step + 1} / {lessons.length}</span>
        <button type="button" className="tool-btn" onClick={onClose}>{step === 4 ? L(locale, '完成', 'Done') : L(locale, '跳过', 'Skip')}</button>
      </div>
    </div>
    <div className="guide-sheet">
      <div className="guide-sheet-type"><FileText size={13} />{step === 4 ? L(locale, '示例笔记', 'Sample note') : L(locale, '示例短文', 'Sample article')}</div>
      <h3>{step === 4 ? L(locale, '光在什么时候会转弯？', 'When does light bend?') : title}</h3>
      {step === 0 && <>
        <div className="guide-optics" role="img" aria-label={L(locale, '光从空气进入水中，向法线偏折', 'A ray of light bends toward the normal as it enters water')}>
          <span>{L(locale, '空气', 'Air')}</span><span>{L(locale, '水', 'Water')}</span><small>{L(locale, '法线', 'Normal')}</small><i />
        </div>
        <button type="button" className="guide-action" onClick={() => advance(1)}>{L(locale, '打开示例', 'Open sample')}<ArrowRight size={14} /></button>
      </>}
      {step === 1 && <>
        <p>{L(locale, '水杯里的铅笔看起来像折了一下。原因在水面上。', 'A pencil in a glass seems to bend where it meets the water.')}</p>
        <button type="button" className="guide-mark" onClick={() => advance(2)} onPointerUp={e => {
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && e.currentTarget.contains(selection.anchorNode) && e.currentTarget.contains(selection.focusNode)) {
            selection.removeAllRanges();
            advance(2);
          }
        }}><Highlighter size={15} />{passage}</button>
      </>}
      {(step === 2 || step === 3) && <>
        <p className="guide-highlight"><mark>{passage}</mark></p>
        {step === 2 ? <button type="button" className="guide-question" onClick={() => advance(3)}><MessageSquare size={14} />{question}<ArrowRight size={14} /></button>
          : <><h4>{question}</h4><p>{answer}</p></>}
        {step === 3 && <button type="button" className="guide-action" onClick={() => advance(4)}><ListPlus size={15} />{L(locale, '加入整理', 'Add to notes')}</button>}
      </>}
      {step === 4 && <>
        <p>{L(locale, '光从空气进入水中会减速。它是否改变方向，还要看入射角。', 'Light slows as it enters water. Whether it changes direction depends on the angle of incidence.')}</p>
        <ul className="guide-note-points">
          <li>{L(locale, '斜着入水，向法线偏折。', 'At an angle, it bends toward the normal.')}</li>
          <li>{L(locale, '垂直入水，沿原方向前进。', 'Straight on, it keeps its direction.')}</li>
        </ul>
        <button type="button" className="guide-action" onClick={onImport}>{L(locale, '导入我的资料', 'Import my source')}<ArrowRight size={14} /></button>
      </>}
    </div>
  </section>;
}
