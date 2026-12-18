import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { Bold, Code2, Heading2, ImagePlus, Italic, List, ListChecks, LoaderCircle, Quote, Table2 } from 'lucide-react';
import { useUpdateGuard } from './Updates.tsx';
import { Compartment, EditorState, StateEffect, StateField, Transaction, findClusterBreak, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import { MAX_NOTE_CHARS } from '../../../shared/protocol.ts';
import { DocumentMarkdown } from './MarkdownView.tsx';
import { NoteImage, NoteMath, NoteTable, localImage } from './note-blocks.tsx';
import { L, type Locale } from './i18n.ts';
import './live-note.css';

type Props = {
  value: string; locale: Locale; token: string; disabled: boolean; autoFocus: boolean;
  hint: string; host: RefObject<HTMLDivElement | null>;
  onChange: (value: string) => void; onSave: () => void; onError: (error: string) => void;
  upload: (file: File) => Promise<string>; openLink: (url: string) => void;
};
type Settings = Pick<Props, 'token' | 'locale' | 'openLink'>;
const external = StateEffect.define<null>();
const editable = new Compartment();
const writable = (enabled: boolean) => [EditorState.readOnly.of(!enabled), EditorView.editable.of(enabled)];
const previews = new WeakMap<HTMLElement, { render: (widget: Preview) => void; destroy: () => void }>();
const markInsert = StateEffect.define<number | null>();
const pendingImage = StateField.define<number | null>({
  create: () => null,
  update(pos, tr) {
    for (const effect of tr.effects) {
      if (effect.is(markInsert)) return effect.value;
      if (effect.is(external)) return null;
    }
    return pos === null ? null : tr.changes.mapPos(pos, -1);
  },
});

class TaskBox extends WidgetType {
  constructor(readonly checked: boolean, readonly locale: Locale, readonly disabled: boolean) { super(); }
  eq(other: TaskBox) { return this.checked === other.checked && this.disabled === other.disabled && this.locale === other.locale; }
  toDOM(view: EditorView) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'live-check';
    box.checked = this.checked;
    box.disabled = this.disabled;
    box.setAttribute('aria-label', L(this.locale, '完成任务', 'Complete task'));
    box.onchange = () => {
      const pos = view.posAtDOM(box);
      if (view.state.readOnly || !/^\[[ xX]\]$/.test(view.state.doc.sliceString(pos, pos + 3))) return;
      view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: box.checked ? 'x' : ' ' }, userEvent: 'input.task' });
    };
    return box;
  }
}

// Keep a single editing surface for the active cell. Other cells are static text.
function mountCell(parent: HTMLElement, text: string, label: string, change: (next: string) => boolean, settings: Settings) {
  const cell = new EditorView({
    parent, doc: text,
    extensions: [
      markdown(), liveMarkdown(settings, true), history(), pendingMark, applyMark, EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': label }),
      EditorView.clipboardInputFilter.of(value => value.replace(/[\r\n\t]+/g, ' ')),
      keymap.of([...inlineKeys, ...historyKeymap, ...defaultKeymap.filter(k => k.key !== 'Enter')]),
      EditorView.updateListener.of(update => {
        if (!update.docChanged || update.transactions.some(t => t.effects.some(e => e.is(external)))) return;
        const next = update.state.doc.toString();
        if (next.includes('\n') || !change(next)) queueMicrotask(() => {
          if (cell.dom.isConnected && cell.state === update.state) cell.dispatch({
            changes: { from: 0, to: next.length, insert: update.startState.doc.toString() }, effects: external.of(null),
          });
        });
      }),
    ],
  });
  cell.dispatch({ selection: { anchor: text.length } });
  cell.focus();
  return () => cell.destroy();
}

// Keep widgets mounted across edits, including IME composition inside a table.
class Preview extends WidgetType {
  constructor(readonly text: string, readonly kind: 'table' | 'math' | 'image' | 'remote', readonly settings: Settings, readonly disabled: boolean) { super(); }
  eq(other: Preview) { return this.text === other.text && this.kind === other.kind && this.settings === other.settings && this.disabled === other.disabled; }
  toDOM(view: EditorView) {
    const { token, locale, openLink } = this.settings;
    const block = this.kind === 'table' || (this.kind === 'math' && this.text.startsWith('$$'));
    const el = document.createElement(block ? 'div' : 'span');
    el.className = block ? 'live-block' : 'live-inline';
    const root = createRoot(el);
    const mount = (parent: HTMLElement, text: string, label: string, change: (next: string) => boolean) =>
      mountCell(parent, text, label, change, this.settings);
    function render(widget: Preview) {
      const { text, kind, disabled } = widget;
      function replace(next: string) {
        if (view.state.readOnly || !view.dom.contains(el)) return false;
        const from = view.posAtDOM(el);
        const to = from + text.length;
        if (view.state.doc.sliceString(from, to) !== text) return false;
        if (text === next) return true;
        const tr = view.state.update({ changes: { from, to, insert: next }, userEvent: 'input.' + kind });
        if (!tr.docChanged) return false;
        view.dispatch(tr);
        return true;
      }
      const props = { text, token, locale, disabled, replace };
      root.render(kind === 'table' ? <NoteTable {...props} mount={mount} />
        : kind === 'image' ? <NoteImage {...props} />
        : kind === 'math' ? <NoteMath {...props} />
        : <DocumentMarkdown markdown={text} token={token} locale={locale} allowRemoteImages={false} onOpenExternal={openLink} />);
    }
    render(this);
    const observer = new ResizeObserver(() => view.requestMeasure());
    observer.observe(el);
    previews.set(el, { render, destroy: () => { observer.disconnect(); queueMicrotask(() => root.unmount()); } });
    return el;
  }
  updateDOM(el: HTMLElement, _view: EditorView, old: this) {
    if (old.kind !== this.kind || old.settings !== this.settings || !previews.has(el)) return false;
    previews.get(el)!.render(this);
    return true;
  }
  destroy(dom: HTMLElement) { previews.get(dom)?.destroy(); previews.delete(dom); }
}

function layout(state: EditorState, settings: Settings, inline: boolean) {
  const { doc } = state;
  const ranges: Range<Decoration>[] = [];
  const atoms: Range<Decoration>[] = [];
  const line = (pos: number, name: string) => ranges.push(Decoration.line({ class: name }).range(doc.lineAt(pos).from));
  const style = (a: number, b: number, name: string) => {
    if (b > a) ranges.push(Decoration.mark({ class: name }).range(a, b));
  };
  function hide(a: number, b: number) {
    if (b > a) atoms.push(Decoration.replace({}).range(a, b));
  }
  const blocked: [number, number][] = [];
  function render(a: number, b: number, kind: Preview['kind']) {
    blocked.push([a, b]);
    const text = doc.sliceString(a, b);
    atoms.push(Decoration.replace({
      widget: new Preview(text, kind, settings, state.readOnly), block: kind === 'table' || (kind === 'math' && text.startsWith('$$')),
    }).range(a, b));
  }
  syntaxTree(state).iterate({ enter({ name, from, to, node }) {
    if (!inline && name === 'Table') {
      render(from, to, 'table');
      return false;
    }
    if (name === 'FencedCode' || name === 'CodeBlock') {
      blocked.push([from, to]);
      for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) line(doc.line(n).from, 'live-pre');
    }
    if (name === 'CodeInfo') hide(from, to);
    if (name === 'Image') {
      render(from, to, localImage.test(doc.sliceString(from, to)) ? 'image' : 'remote');
      return false;
    }
    if (name === 'TaskMarker') {
      atoms.push(Decoration.replace({
        widget: new TaskBox(doc.sliceString(from + 1, from + 2) !== ' ', settings.locale, state.readOnly),
      }).range(from, to));
    } else if (name === 'HorizontalRule' && !inline) {
      line(from, 'live-divider');
      hide(from, to);
    } else if (!inline && /^ATXHeading[1-6]$/.test(name)) {
      line(from, 'live-heading live-h' + name.at(-1));
    } else if (!inline && (name === 'HeaderMark' || name === 'QuoteMark' || name === 'ListMark')) {
      if (name === 'ListMark' && node.parent?.parent?.name !== 'BulletList') return;
      if (name === 'QuoteMark') line(from, 'live-quote');
      if (name === 'ListMark' && !node.parent?.getChild('Task')) line(from, 'live-bullet');
      const end = doc.sliceString(to, to + 1) === ' ' ? to + 1 : to;
      hide(from, end);
    } else if (name === 'StrongEmphasis' || name === 'Emphasis' || name === 'Strikethrough' || name === 'InlineCode') {
      style(from, to, 'live-' + name);
      if (name === 'InlineCode') blocked.push([from, to]);
    } else if (name === 'EmphasisMark' || name === 'StrikethroughMark' || name === 'CodeMark') {
      hide(from, to);
    } else if (name === 'Link') {
      const end = node.getChildren('LinkMark')[1]?.from;
      if (end && end > from + 1) {
        const url = node.getChild('URL');
        const href = url && doc.sliceString(url.from, url.to);
        const attributes = href && /^https?:\/\//i.test(href) ? { 'data-note-link': href, title: 'Ctrl / ⌘ + ' + L(settings.locale, '单击打开链接', 'click to open link') } : undefined;
        ranges.push(Decoration.mark({ class: 'live-link', attributes }).range(from + 1, end));
        hide(from, from + 1);
        hide(end, to);
      }
    }
  }});
  const text = doc.toString();
  let i = 0;
  for (const m of text.matchAll(/^\$\$[\s\S]+?\$\$[ \t]*$|(?<![\\$])\$(?![\s$])(?:\\.|[^$\n\\])+?\$(?!\$)/gm)) {
    const a = m.index, b = a + m[0].length;
    while (i < blocked.length && blocked[i][1] <= a) i++;
    if (blocked[i]?.[0] < b || (inline && m[0].startsWith('$$'))) continue;
    atoms.push(Decoration.replace({ widget: new Preview(m[0], 'math', settings, state.readOnly),
      block: m[0].startsWith('$$') }).range(a, b));
  }
  return { decorations: Decoration.set([...ranges, ...atoms], true), atoms: Decoration.set(atoms, true) };
}

function liveMarkdown(settings: Settings, inline = false) {
  const field = StateField.define<ReturnType<typeof layout>>({
    create: state => layout(state, settings, inline),
    update(value, tr) {
      if (!tr.docChanged && !tr.reconfigured && syntaxTree(tr.startState) === syntaxTree(tr.state)) return value;
      return layout(tr.state, settings, inline);
    },
    provide: f => EditorView.decorations.from(f, value => value.decorations),
  });
  return [field, EditorView.atomicRanges.of(view => view.state.field(field).atoms)];
}

// With no selection arm the next input instead of inserting empty delimiter pairs.
const arm = StateEffect.define<string>();
const pendingMark = StateField.define<string>({
  create: () => '',
  update: (mark, tr) => tr.effects.find(e => e.is(arm))?.value ?? (tr.selection || tr.docChanged ? '' : mark),
});
const applyMark = EditorState.transactionFilter.of(tr => {
  const mark = tr.startState.field(pendingMark);
  if (!mark || !tr.isUserEvent('input.type') || !tr.docChanged) return tr;
  const pos = tr.startState.selection.main.head;
  const end = tr.changes.mapPos(pos, 1);
  if (end <= pos || !tr.newDoc.sliceString(pos, end).trim()) return tr;
  return [tr, { sequential: true, changes: [{from: pos, insert: mark}, {from: end, insert: mark}],
    selection: {anchor: end + mark.length} }];
});

function format(view: EditorView, prefix: string, suffix = '') {
  if (view.state.readOnly) return false;
  const { doc, selection: { main: { from, to } } } = view.state;
  const a = suffix ? from : doc.lineAt(from).from;
  const chunk = doc.sliceString(a, to);
  const rows = chunk.split('\n');
  const unwrap = suffix ? from >= prefix.length && doc.sliceString(from - prefix.length, from) === prefix
    && doc.sliceString(to, to + suffix.length) === suffix : rows.every(row => row.startsWith(prefix));
  if (suffix && from === to && !unwrap) {
    if (doc.sliceString(from, from + suffix.length) === suffix) view.dispatch({ selection: { anchor: from + suffix.length } });
    else view.dispatch({ effects: arm.of(view.state.field(pendingMark) === prefix ? '' : prefix) });
    view.focus();
    return true;
  }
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

// A default deletion at a hidden closing mark would expose the opening mark.
// Delete one visible grapheme, or remove the pair when its content is gone.
function eraseInline(view: EditorView, forward: boolean) {
  const { state } = view;
  if (state.readOnly || view.composing) return false;
  const { from, to } = state.selection.main;
  let node = syntaxTree(state).resolveInner(forward ? to : from, forward ? 1 : -1);
  while (!['StrongEmphasis','Emphasis','Strikethrough','InlineCode','Link'].includes(node.name)) {
    if (!node.parent) return false;
    node = node.parent;
  }
  const start = node.firstChild?.to;
  const end = node.name === 'Link' ? node.getChildren('LinkMark')[1]?.from : node.lastChild?.from;
  if (start === undefined || end === undefined || start >= end) return false;
  const content = state.doc.sliceString(start, end);
  let a = from, b = to;
  if (a === b) {
    if (forward ? a === end : a === start) {
      view.dispatch({ changes: [{from:node.from, to:start}, {from:end, to:node.to}], userEvent:'delete' });
      return true;
    }
    if (forward ? a !== node.from && a !== start : b !== node.to && b !== end) return false;
    a = forward ? start : start + findClusterBreak(content, content.length, false);
    b = forward ? start + findClusterBreak(content, 0, true) : end;
    // At a nested style boundary, unwrap the outer style without splitting an inner mark.
    if (forward ? node.childAfter(start)?.from === start : node.childBefore(end)?.to === end) {
      view.dispatch({ changes: [{from:node.from, to:start}, {from:end, to:node.to}], userEvent:'delete' });
      return true;
    }
  } else if (a > start || b < end || a < node.from || b > node.to) return false;
  if (a <= start && b >= end) { a = node.from; b = node.to; }
  else if (node.name !== 'Link' && node.name !== 'InlineCode') {
    // Whitespace cannot sit against the inside of an emphasis delimiter.
    const rest = state.sliceDoc(start, a) + state.sliceDoc(b, end);
    if (rest.trim() !== rest) {
      const insert = rest.trim() ? rest.slice(0, rest.length - rest.trimStart().length)
        + state.doc.sliceString(node.from, start) + rest.trim() + state.doc.sliceString(end, node.to)
        + rest.slice(rest.trimEnd().length) : rest;
      view.dispatch({changes:{from:node.from, to:node.to, insert}, selection:{anchor:node.from + (forward ? 0 : insert.length)}, userEvent:'delete'});
      return true;
    }
  }
  view.dispatch({ changes: {from: a, to: b}, selection: {anchor:a}, userEvent: forward ? 'delete.forward' : 'delete.backward' });
  return true;
}

const inlineKeys = [
  { key: 'Backspace', run: (v: EditorView) => eraseInline(v, false) },
  { key: 'Delete', run: (v: EditorView) => eraseInline(v, true) },
  { key: 'Mod-b', run: (v: EditorView) => format(v, '**', '**'), stopPropagation: true },
  { key: 'Mod-i', run: (v: EditorView) => format(v, '*', '*'), stopPropagation: true },
];

export default function LiveNoteEditor(props: Props) {
  const { host, locale, token, hint, disabled, autoFocus, value } = props;
  const current = useRef(props);
  const editor = useRef<EditorView | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  useUpdateGuard(() => uploading);
  useLayoutEffect(() => { current.current = props; });
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!, doc: current.current.value,
      extensions: [
        markdown({ extensions: GFM }), liveMarkdown({ token, locale, openLink: url => current.current.openLink(url) }),
        EditorView.lineWrapping, history(), pendingImage, pendingMark, applyMark, editable.of(writable(!current.current.disabled)),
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
          ...inlineKeys,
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

  async function addImages(input: FileList | File[], at?: number) {
    const view = editor.current;
    const files = Array.from(input).filter(f => f.type.startsWith('image/'));
    if (!files.length || !view || view.state.readOnly || view.state.field(pendingImage) !== null) return;
    setUploading(true);
    view.dispatch({ effects: markInsert.of(at ?? view.state.selection.main.from) });
    try {
      const blocks: string[] = [];
      for (const file of files) {
        if (view !== editor.current) return;
        const asset = await props.upload(file);
        blocks.push('![' + L(locale, '图片', 'Image') + '](assets/' + asset + ')');
      }
      const pos = view.state.field(pendingImage);
      if (view !== editor.current || pos === null || view.state.readOnly) {
        throw Error(L(locale, '笔记已变化，请重新插入图片', 'Note changed. Insert the image again.'));
      }
      const insert = (pos ? '\n\n' : '') + blocks.join('\n\n') + '\n\n';
      const same = pos === view.state.selection.main.from;
      view.dispatch({ changes: { from: pos, insert }, selection: same ? { anchor: pos + insert.length } : undefined,
        userEvent: 'input.paste', scrollIntoView: same });
      if (same && current.current.host.current?.parentElement?.contains(document.activeElement)) view.focus();
    } catch (error) { current.current.onError(error instanceof Error ? error.message : String(error)); }
    finally {
      if (view === editor.current) view.dispatch({ effects: markInsert.of(null) });
      setUploading(false);
    }
  }
  return <>
    <div role="group" className="note-tools" aria-label={L(locale, '格式', 'Formatting')}>
      {([
        [Heading2,'## ','',L(locale,'小标题','Heading')], [Bold,'**','**',L(locale,'加粗','Bold')],
        [Italic,'*','*',L(locale,'斜体','Italic')], [List,'- ','',L(locale,'列表','List')],
        [ListChecks,'- [ ] ','',L(locale,'待办清单','Checklist')],
        [Quote,'> ','',L(locale,'引用','Quote')], [Code2,'`','`',L(locale,'代码','Code')],
      ] as const).map(([Icon, prefix, suffix, label]) => <button type="button" key={prefix} className="icon-btn sm"
        title={label} aria-label={label} disabled={disabled} onMouseDown={event => event.preventDefault()}
        onClick={() => {
          const target = document.activeElement;
          const cell = target instanceof HTMLElement && host.current?.contains(target) && target.closest('.cell-editor')
            ? EditorView.findFromDOM(target) : null;
          const view = cell || editor.current;
          if (view && (!cell || suffix)) format(view, prefix, suffix);
        }}><Icon size={15}/></button>)}
      <button type="button" className="icon-btn sm" disabled={disabled || uploading}
        aria-label={L(locale,'插入图片','Insert images')} title={L(locale,'插入图片','Insert images')}
        onMouseDown={e => e.preventDefault()} onClick={() => picker.current?.click()}>
        {uploading ? <LoaderCircle size={15} className="spin"/> : <ImagePlus size={15}/>}
      </button>
      <button type="button" className="icon-btn sm" disabled={disabled}
        aria-label={L(locale,'插入表格','Insert table')} title={L(locale,'插入表格','Insert table')}
        onMouseDown={e => e.preventDefault()} onClick={() => {
          const view = editor.current;
          if (!view || view.state.readOnly) return;
          const from = view.state.selection.main.from;
          const table = '|   |   |   |\n| --- | --- | --- |\n|   |   |   |\n|   |   |   |';
          const insert = (from ? '\n\n' : '') + table + '\n\n';
          view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length },
            scrollIntoView: true, userEvent: 'input.table' });
          view.focus();
        }}><Table2 size={15}/></button>
      <input hidden ref={picker} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={e => {
        if (e.target.files) void addImages(e.target.files);
        e.target.value = '';
      }}/>
    </div>
    <div ref={host} className="live-note"
      onPasteCapture={e => {
        const file = Array.from(e.clipboardData.files).find(f => f.type.startsWith('image/'));
        if (file) { e.preventDefault(); e.stopPropagation(); void addImages(e.clipboardData.files); }
      }}
      onDragOver={e => {
        if (Array.from(e.dataTransfer.items).some(item => item.type.startsWith('image/'))) e.preventDefault();
      }}
      onDropCapture={e => {
        const file = Array.from(e.dataTransfer.files).find(f => f.type.startsWith('image/'));
        if (!file) return;
        e.preventDefault();
        e.stopPropagation();
        void addImages(e.dataTransfer.files, editor.current?.posAtCoords({ x: e.clientX, y: e.clientY }) ?? undefined);
      }} />
  </>;
}
