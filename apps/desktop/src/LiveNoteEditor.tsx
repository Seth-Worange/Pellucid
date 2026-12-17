import { useLayoutEffect, useRef, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { Bold, Code2, Heading2, Italic, List, Quote } from 'lucide-react';
import { Compartment, EditorState, StateEffect, StateField, Transaction, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import { MAX_NOTE_CHARS } from '../../../shared/protocol.ts';
import { DocumentMarkdown, MathBlock } from './MarkdownView.tsx';
import { AssetImage } from './AssetImage.tsx';
import { L, type Locale } from './i18n.ts';
import './live-note.css';

type Props = {
  value: string; locale: Locale; token: string; disabled: boolean; autoFocus: boolean;
  hint: string; host: RefObject<HTMLDivElement | null>;
  onChange: (value: string) => void; onSave: () => void; onError: (error: string) => void;
  upload: (file: File) => Promise<string>; openLink: (url: string) => void;
};
type Settings = Pick<Props, 'token' | 'locale' | 'openLink'>;
const focus = StateEffect.define<boolean>();
const external = StateEffect.define<null>();
const editable = new Compartment();
const writable = (enabled: boolean) => [EditorState.readOnly.of(!enabled), EditorView.editable.of(enabled)];
const disposePreview = new WeakMap<HTMLElement, () => void>();

// Widgets are views over exact source ranges. The Markdown is never reconstructed from HTML.
class Preview extends WidgetType {
  constructor(readonly text: string, readonly kind: 'block' | 'math' | 'image', readonly settings: Settings) { super(); }
  eq(other: Preview) { return this.text === other.text && this.kind === other.kind && this.settings === other.settings; }
  toDOM(view: EditorView) {
    const { token, locale, openLink } = this.settings;
    const block = this.kind === 'block';
    const el = document.createElement(block ? 'div' : 'span');
    el.className = block ? 'live-block prose' : 'live-inline';
    el.addEventListener('mousedown', e => {
      if (!(e instanceof MouseEvent) || e.button !== 0 || (e.target as Element).closest('button,a,input,select,textarea')) return;
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: Math.min(pos + 1, view.state.doc.length) } });
      view.focus();
    });
    const root = createRoot(el);
    const asset = /^!\[([^\]]*)\]\(assets\/([a-f0-9]{64}\.(?:png|jpg|webp))\)$/.exec(this.text);
    root.render(asset ? <AssetImage asset={asset[2]} alt={asset[1]} token={token} locale={locale} />
      : this.kind === 'math' ? <MathBlock expr={this.text.slice(1, -1)} display={false} />
      : <DocumentMarkdown markdown={this.text} token={token} locale={locale} allowRemoteImages={false} onOpenExternal={openLink} />);
    const observer = new ResizeObserver(() => view.requestMeasure());
    observer.observe(el);
    disposePreview.set(el, () => { observer.disconnect(); queueMicrotask(() => root.unmount()); });
    return el;
  }
  destroy(dom: HTMLElement) { disposePreview.get(dom)?.(); disposePreview.delete(dom); }
}

function layout(state: EditorState, focused: boolean, settings: Settings) {
  const { doc, selection: { main } } = state;
  const ranges: Range<Decoration>[] = [];
  const inside = (a: number, b: number) => focused && main.empty && main.head > a && main.head < b;
  const line = (pos: number, name: string) => ranges.push(Decoration.line({ class: name }).range(doc.lineAt(pos).from));
  const style = (a: number, b: number, name: string) => {
    if (b > a) ranges.push(Decoration.mark({ class: name }).range(a, b));
  };
  function hide(a: number, b: number) {
    if (b > a && !inside(a, b)) ranges.push(Decoration.replace({}).range(a, b));
  }
  const blocked: [number, number][] = [];
  function render(a: number, b: number, kind: Preview['kind']) {
    blocked.push([a, b]);
    if (!inside(a, b)) ranges.push(Decoration.replace({
      widget: new Preview(doc.sliceString(a, b), kind, settings), block: kind === 'block',
    }).range(a, b));
  }
  syntaxTree(state).iterate({ enter({ name, from, to, node }) {
    if (name === 'Table' || name === 'FencedCode' || name === 'CodeBlock') {
      render(from, to, 'block');
      return false;
    }
    if (name === 'Image') {
      if (/^!\[[^\]]*\]\(assets\/[a-f0-9]{64}\.(png|jpg|webp)\)$/.test(doc.sliceString(from, to))) render(from, to, 'image');
      return false;
    }
    if (/^ATXHeading[1-6]$/.test(name)) {
      line(from, 'live-heading live-h' + name.at(-1));
    } else if (name === 'HeaderMark' || name === 'QuoteMark' || name === 'ListMark') {
      if (name === 'ListMark' && node.parent?.parent?.name !== 'BulletList') return;
      if (name === 'QuoteMark') line(from, 'live-quote');
      if (name === 'ListMark') line(from, 'live-bullet');
      const end = doc.sliceString(to, to + 1) === ' ' ? to + 1 : to;
      hide(from, end);
    } else if (name === 'StrongEmphasis' || name === 'Emphasis' || name === 'Strikethrough' || name === 'InlineCode') {
      style(from, to, 'live-' + name);
      if (name === 'InlineCode') blocked.push([from, to]);
    } else if (name === 'EmphasisMark' || name === 'StrikethroughMark' || name === 'CodeMark') {
      hide(from, to);
    } else if (name === 'Link') {
      const end = node.getChildren('LinkMark')[1]?.from;
      if (end && end > from + 1 && !inside(from, to)) {
        const url = node.getChild('URL');
        const href = url && doc.sliceString(url.from, url.to);
        const attributes = href && /^https?:\/\//i.test(href) ? { 'data-note-link': href, title: 'Ctrl / ⌘ + ' + L(settings.locale, '单击打开链接', 'click to open link') } : undefined;
        ranges.push(Decoration.mark({ class: 'live-link', attributes }).range(from + 1, end));
        hide(from, from + 1);
        hide(end, to);
      }
      blocked.push([from, to]);
      return false;
    }
  }});
  const text = doc.toString();
  let i = 0;
  for (const m of text.matchAll(/^\$\$[\s\S]+?\$\$[ \t]*$|(?<![\\$])\$(?![\s$])(?:\\.|[^$\n\\])+?\$(?!\$)/gm)) {
    const a = m.index, b = a + m[0].length;
    while (i < blocked.length && blocked[i][1] <= a) i++;
    if (blocked[i]?.[0] < b) continue;
    if (!inside(a, b)) ranges.push(Decoration.replace({ widget: new Preview(m[0], m[0].startsWith('$$') ? 'block' : 'math', settings),
      block: m[0].startsWith('$$') }).range(a, b));
  }
  return Decoration.set(ranges, true);
}

function liveMarkdown(settings: Settings) {
  const field = StateField.define<{ focused: boolean; decorations: ReturnType<typeof layout> }>({
    create: state => ({ focused: false, decorations: layout(state, false, settings) }),
    update(value, tr) {
      const change = tr.effects.find(e => e.is(focus));
      if (!tr.docChanged && !tr.selection && !change && syntaxTree(tr.startState) === syntaxTree(tr.state)) return value;
      const focused = change?.value ?? value.focused;
      return { focused, decorations: layout(tr.state, focused, settings) };
    },
    provide: f => EditorView.decorations.from(f, value => value.decorations),
  });
  return [field, EditorView.focusChangeEffect.of((_state, on) => focus.of(on))];
}

function format(view: EditorView, prefix: string, suffix = '') {
  if (view.state.readOnly) return false;
  const { doc, selection: { main: { from, to } } } = view.state;
  const a = suffix ? from : doc.lineAt(from).from;
  const chunk = doc.sliceString(a, to);
  const rows = chunk.split('\n');
  const unwrap = suffix ? from >= prefix.length && doc.sliceString(from - prefix.length, from) === prefix
    && doc.sliceString(to, to + suffix.length) === suffix : rows.every(row => row.startsWith(prefix));
  const start = suffix && unwrap ? from - prefix.length : a;
  const end = suffix && unwrap ? to + suffix.length : to;
  const insert = suffix ? (unwrap ? chunk : prefix + chunk + suffix)
    : rows.map(row => unwrap ? row.slice(prefix.length) : prefix + row).join('\n');
  view.dispatch({ changes: { from: start, to: end, insert },
    selection: { anchor: Math.max(start, from + (unwrap ? -1 : 1) * prefix.length),
      head: start + insert.length - (unwrap ? 0 : suffix.length) },
    userEvent: 'input.format', scrollIntoView: true });
  view.focus();
  return true;
}

export default function LiveNoteEditor(props: Props) {
  const { host, locale, token, hint, disabled, autoFocus, value } = props;
  const current = useRef(props);
  const editor = useRef<EditorView | null>(null);
  useLayoutEffect(() => { current.current = props; });
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!, doc: current.current.value,
      extensions: [
        markdown({ extensions: GFM }), liveMarkdown({ token, locale, openLink: url => current.current.openLink(url) }),
        EditorView.lineWrapping, history(), editable.of(writable(!current.current.disabled)),
        EditorView.contentAttributes.of({ 'aria-label': L(locale, '编辑笔记', 'Edit note'), 'aria-multiline': 'true' }),
        placeholder(hint),
        EditorView.domEventHandlers({
          mousedown(e) {
            if (!(e.ctrlKey || e.metaKey) || e.button !== 0 || !(e.target instanceof Element)) return false;
            const url = e.target.closest<HTMLElement>('[data-note-link]')?.dataset.noteLink;
            if (!url || !/^https?:\/\//i.test(url)) return false;
            e.preventDefault();
            current.current.openLink(url);
            return true;
          },
        }),
        EditorState.changeFilter.of(tr => {
          if (tr.newDoc.length <= MAX_NOTE_CHARS) return true;
          queueMicrotask(() => current.current.onError(L(locale, '笔记已超过字数上限', 'Note length limit exceeded')));
          return false;
        }),
        keymap.of([
          { key: 'Mod-b', run: v => format(v, '**', '**'), stopPropagation: true },
          { key: 'Mod-i', run: v => format(v, '*', '*'), stopPropagation: true },
          { key: 'Mod-s', run: () => { current.current.onSave(); return true; }, stopPropagation: true },
          ...historyKeymap, ...defaultKeymap,
        ]),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.some(t => t.effects.some(e => e.is(external)))) {
            current.current.onChange(update.state.doc.toString());
          }
        }),
      ],
    });
    editor.current = view;
    return () => { editor.current = null; view.destroy(); };
  }, [host, locale, token, hint]);
  useLayoutEffect(() => {
    const view = editor.current!;
    if (view.state.readOnly !== disabled) view.dispatch({ effects: editable.reconfigure(writable(!disabled)) });
    const old = view.state.doc.toString();
    if (value === old) return;
    const append = value.startsWith(old);
    view.dispatch({ changes: { from: append ? old.length : 0, to: old.length, insert: append ? value.slice(old.length) : value },
      annotations: Transaction.addToHistory.of(false), effects: external.of(null) });
  }, [value, disabled]);
  useLayoutEffect(() => {
    if (autoFocus && !disabled && !current.current.value) editor.current?.focus();
  }, [autoFocus, disabled]);

  async function addImage(file: File, at?: number) {
    const view = editor.current;
    if (!view || view.state.readOnly) return;
    const doc = view.state.doc, pos = at ?? view.state.selection.main.from;
    try {
      const image = await props.upload(file);
      if (view !== editor.current || view.state.doc !== doc || view.state.readOnly) {
        throw Error(L(locale, '笔记已变化，请重新插入图片', 'Note changed. Insert the image again.'));
      }
      const insert = '\n![' + L(locale, '图片', 'Image') + '](assets/' + image + ')\n';
      view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length }, userEvent: 'input.paste', scrollIntoView: true });
      view.focus();
    } catch (error) { current.current.onError(error instanceof Error ? error.message : String(error)); }
  }
  return <>
    <div role="group" className="note-tools" aria-label={L(locale, '格式', 'Formatting')}>
      {([
        [Heading2,'## ','',L(locale,'小标题','Heading')], [Bold,'**','**',L(locale,'加粗','Bold')],
        [Italic,'*','*',L(locale,'斜体','Italic')], [List,'- ','',L(locale,'列表','List')],
        [Quote,'> ','',L(locale,'引用','Quote')], [Code2,'`','`',L(locale,'代码','Code')],
      ] as const).map(([Icon, prefix, suffix, label]) => <button type="button" key={prefix} className="icon-btn sm"
        title={label} aria-label={label} disabled={disabled} onMouseDown={event => event.preventDefault()}
        onClick={() => { if (editor.current) format(editor.current, prefix, suffix); }}><Icon size={15}/></button>)}
    </div>
    <div ref={host} className="live-note"
      onPasteCapture={e => {
        const file = Array.from(e.clipboardData.files).find(f => f.type.startsWith('image/'));
        if (file) { e.preventDefault(); e.stopPropagation(); void addImage(file); }
      }}
      onDragOver={e => {
        if (Array.from(e.dataTransfer.items).some(item => item.type.startsWith('image/'))) e.preventDefault();
      }}
      onDropCapture={e => {
        const file = Array.from(e.dataTransfer.files).find(f => f.type.startsWith('image/'));
        if (!file) return;
        e.preventDefault();
        e.stopPropagation();
        void addImage(file, editor.current?.posAtCoords({ x: e.clientX, y: e.clientY }) ?? undefined);
      }} />
  </>;
}
