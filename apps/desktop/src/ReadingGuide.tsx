import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, BookOpen, Check, Code2, Highlighter, MessageSquare, PenLine, Plus, Workflow, Ellipsis, NotebookPen, X } from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import './reading-guide.css';

type Section = 'annotations' | 'questions' | 'note';
const readingIcons = [BookOpen, Highlighter, MessageSquare, PenLine, Code2, Workflow, Ellipsis, NotebookPen, Plus];
const noteIcons = [NotebookPen,Workflow,Ellipsis];

export default function ReadingGuide({ locale, standalone, sourceId, section, selecting, count, ai, canEditNote, open, finish }: {
  locale: Locale; standalone:boolean; sourceId: string; section: Section; selecting: boolean; count: number; ai: boolean;
  canEditNote: boolean; open: (section: Section) => void; finish: () => void;
}) {
  const [step, setStep] = useState(0);
  const initialCount = useRef(count);
  const card = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const icons=standalone ? noteIcons : readingIcons;
  const lastStep=icons.length-1;
  const Icon = icons[step]!;
  const tr = (zh: string, en: string) => L(locale, zh, en);
  const coloring = !standalone && selecting && step <= 1;
  const [title, text, action] = (standalone ? [
    [tr('给笔记起个名字','Name your note'),tr('点上方标题即可改名。直接在正文里写，左下角会显示保存状态。','Click the title to rename this note. Start typing in the body and check the save status at the lower left.'),tr('下一步','Next')],
    [tr('从标题到流程图','From headings to diagrams'),tr('用工具栏设置标题，或插入图片、表格和 Mermaid 流程图。选中文字可以批注，也能围绕这段笔记提问。','Use the toolbar for headings, images, tables and Mermaid diagrams. Select text to annotate it or ask a question about the passage.'),tr('下一步','Next')],
    [tr('调整笔记与导出','Customize and export'),tr('在「⋯」中调整字体、字号和目录位置，或将笔记导出为 Markdown 和 PDF。','Open ⋯ to adjust the font, size and outline position, or export to Markdown or PDF.'),tr('完成','Done')],
  ] : [
    [tr('从这页开始', 'Start on this page'), tr('这是你的第一份资料。试着划出重点，再把想法写进笔记。', 'Highlight a sentence here and turn it into a note of your own.'), tr('开始体验', 'Start')],
    coloring ? [tr('选一个颜色', 'Pick a color'), tr('点一下色点，选中的话会出现在「摘记」里。', 'Choose a swatch to save the selection to Clippings.'), tr('跳过划词', 'Skip highlighting')]
      : [tr('划出一句话', 'Select a sentence'), tr('按住鼠标拖过框内的文字，松开后选择颜色。', 'Drag across the outlined passage, then pick a highlight color.'), tr('跳过划词', 'Skip highlighting')],
    [tr('围绕原文提问', 'Ask about this page'), ai ? tr('打开「问答」，试着问“怎样判断自己真的读懂了？”', 'Open Chat and ask how you can test your understanding.')
      : tr('已启动本地模型？在「设置 → 本机服务」扫描接入。也可以先跳过问答。', 'Running a local model? Scan for it in Settings → Local AI. You can also skip Chat.'), tr('打开问答', 'Open Chat')],
    [tr('写下自己的理解', 'Capture your thoughts'), tr('打开「笔记」，用一句话复述刚才的重点。内容会自动保存。', 'Open Note and summarize the highlighted passage in one sentence. Changes save automatically.'), tr('打开笔记', 'Open Note')],
    [tr('切换编辑方式', 'Switch editing modes'), canEditNote
      ? tr('点「</>」查看 Markdown 源码，点铅笔切回直接编辑。点「⋯ → 笔记字体」更换字体。', 'Select </> for Markdown source or the pen for live preview. Choose a font under ⋯ → Note font.')
      : tr('点击正文开始编辑。若另一台设备正在编辑，请先在那台设备上关闭笔记。', 'Click the note to start editing. If another device is editing it, close the note there first.'), tr('下一步', 'Next')],
    [tr('给笔记加一张图', 'Add a diagram'), tr('切回铅笔模式，点工具栏的流程图按钮。修改 Mermaid 示例，预览后点「插入」。行首的「＋」也能插入图片、表格和公式。', 'In pen mode, open the diagram tool. Edit the Mermaid example, preview it and select Insert. The + beside a line also inserts images, tables and formulas.'), tr('下一步', 'Next')],
    [tr('整理长笔记', 'Navigate a long note'), tr('用标题划分章节，悬停在笔记侧边的短线上即可跳转。点「⋯」可调整目录位置、字体和字号。', 'Use headings for sections. Hover over the marks along the edge to jump to a heading. Open ⋯ to adjust the outline, font and size.'), tr('下一步', 'Next')],
    [tr('新建独立笔记', 'Create a standalone note'), tr('点「全部笔记」旁的「＋」，新标签页会直接进入编辑。输入的内容自动保存。也可以右键合集，在里面新建笔记。', 'Click + beside Notes to start writing in a new tab. Changes save automatically. You can also right-click a collection to create a note inside it.'), tr('下一步', 'Next')],
    [tr('换一份资料试试', 'Bring your own reading'), tr('用「＋」打开 PDF，框选图表后点星芒就能带图提问。更多操作见「设置 → 帮助」。', 'Open a PDF with +, snip a figure and click the sparkle to ask about it. Find more in Settings → Help.'), tr('完成', 'Done')],
  ])[step]!;
  useEffect(() => {
    if (standalone) return;
    if (section === 'note' && step < 4) setStep(4);
    else if (step >= 4 && step <= 6 && section !== 'note') setStep(7);
    else if (section === 'questions' && step < 3) setStep(3);
    else if (count > initialCount.current && step < 2) setStep(2);
    else if (selecting && step === 0) setStep(1);
  }, [section, step, count, selecting, standalone]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) finish(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [finish]);

  useLayoutEffect(() => {
    const root = document.getElementById('source-tab-panel-' + sourceId);
    const tip = card.current, mark = ring.current;
    if (!root || !tip || !mark) return;
    const article = root.querySelector<HTMLElement>('article.prose');
    const target = standalone ? root.querySelector<HTMLElement>(['.note-name','.note-tools','.organizer-header button[popovertarget]'][step]!) ?? root.querySelector<HTMLElement>('.organizer-header')
      : coloring ? document.querySelector<HTMLElement>('.glass-toolbar .glass-swatches')
      : step === lastStep ? document.querySelector<HTMLElement>('.add-trigger')
      : step === 7 ? document.querySelector<HTMLElement>('.library-notes-row .icon-btn')
      : step === 6 ? root.querySelector<HTMLElement>('.organizer-header button[popovertarget]') ?? root.querySelector<HTMLElement>('.organizer-header')
      : step === 5 ? root.querySelector<HTMLElement>('.note-tools .lucide-workflow')?.parentElement ?? root.querySelector<HTMLElement>('.note-tools') ?? root.querySelector<HTMLElement>('.organizer-header')
      : step === 4 ? root.querySelector<HTMLElement>('.note-modes') ?? root.querySelector<HTMLElement>('.organizer-header')
      : root.querySelector<HTMLElement>(['article.prose h1', 'article.prose p', '.studio-header .tabs button:nth-of-type(2)', '.studio-header .tabs button:nth-of-type(3)'][step]!);
    const anchor = target ?? article ?? root.querySelector<HTMLElement>('.reader-pane');
    if (!anchor) return;
    if ((!standalone && step <= 1 && !coloring) || step===7) anchor.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    let frame = 0;
    const place = () => {
      frame = 0;
      const r = anchor.getBoundingClientRect();
      const clip = anchor.closest('.prose-scroller')?.getBoundingClientRect();
      const top = Math.max(r.top, clip?.top ?? 0), bottom = Math.min(r.bottom, clip?.bottom ?? innerHeight);
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const fitX = (x: number) => Math.max(12, Math.min(x, innerWidth - w - 12));
      const fitY = (y: number) => Math.max(12, Math.min(y, innerHeight - h - 12));
      mark.hidden = !r.width || bottom <= top;
      const toolbar = coloring ? anchor.closest('.glass-toolbar')?.getBoundingClientRect() : null;
      const pin = toolbar ?? r;
      let x = fitX(pin.left + (pin.width - w) / 2), y = pin.bottom + 18;
      const passage = coloring ? article?.getBoundingClientRect() : undefined;
      const right = passage?.right ?? pin.right;
      if (step >= 4 && step <= 6 && pin.left > w + 32) {
        x = pin.left - w - 18;
        y = pin.top;
      } else if (step <= 1 && right + w + 32 < innerWidth) {
        x = right + 18;
        y = pin.top;
      } else if (coloring && pin.right + w + 32 < innerWidth) {
        x = pin.right + 18;
        y = pin.top;
      } else if (coloring && y + 26 + h < innerHeight) {
        y += 26;
      } else if (y + h + 12 > innerHeight && pin.top - h > 24) y = pin.top - h - 18;
      if (mark.hidden) { x = fitX(innerWidth / 2 - w / 2); y = innerHeight - h - 22; }
      Object.assign(mark.style, { transform: 'translate3d(' + (r.left - 5) + 'px,' + (top - 4) + 'px,0)',
        width: r.width + 10 + 'px', height: Math.max(0, bottom - top + 8) + 'px' });
      tip.style.transform = 'translate3d(' + x + 'px,' + fitY(y) + 'px,0)';
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    const observer = new ResizeObserver(schedule);
    observer.observe(anchor); observer.observe(tip);
    if (article) observer.observe(article);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    return () => {
      cancelAnimationFrame(frame); observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [step, coloring, sourceId, locale, canEditNote, standalone]);
  function next() {
    if (step === lastStep) { finish(); return; }
    if (step === 2) open('questions');
    if (step === 3) open('note');
    setStep(step + 1);
  }
  return createPortal(<>
    <div className="guide-anchor" ref={ring} aria-hidden="true" />
    <div className="guide-position" ref={card} role="region" aria-label={tr('阅读入门', 'Reading guide')}>
      <div className="guide-card" data-liquid-glass="popover">
        <header>
          <Icon size={16} className="guide-icon" />
          <strong aria-live="polite">{title}</strong>
          <button className="icon-btn sm" aria-label={tr('结束引导', 'End guide')} title={tr('结束引导', 'End guide')} onClick={finish}><X size={15}/></button>
        </header>
        <p key={title}>{text}</p>
        <footer>
          <div className="guide-progress" role="progressbar" aria-label={tr('引导进度', 'Guide progress')} aria-valuenow={step+1} aria-valuemax={icons.length}>
            {icons.map((_, i) => <i key={i} data-current={i === step} data-complete={i < step}/>)}
          </div>
          <button type="button" className={step === 1 ? 'ghost' : 'primary'} onClick={next}>{action}{step === lastStep ? <Check size={14}/> : <ArrowRight size={14}/>}</button>
        </footer>
      </div>
    </div>
  </>, document.body);
}
