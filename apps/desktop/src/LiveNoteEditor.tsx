import type { NoteSuggestion } from '../../../shared/note-assist.ts';
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { hasTableLayout } from '../../../shared/note-table.ts';
import { NoteTools, lineHandle } from './NoteTools.tsx';
import { NoteOutline, type NoteHeading } from './NoteOutline.tsx';
import { codeTagEdit, styleCode } from './code-style.ts';
import { CodeBlockTools } from './CodeBlockTools.tsx';
import { useUpdateGuard } from './Updates.tsx';
import { Compartment, EditorState, StateEffect, StateField, Transaction, findClusterBreak, type Range } from '@codemirror/state';
import { BlockType, Decoration, EditorView, WidgetType, keymap, placeholder, runScopeHandlers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import { AiDraft, type DraftOptions } from './AiDraft.tsx';
import type { FloatingToolbarState } from './FloatingToolbar.tsx';
import { locateNoteMark, noteAnchor } from '../../../shared/note-anchor.ts';
import { MAX_NOTE_CHARS, MAX_QUOTE_CHARS, anchorPageHash, type Anchor, type Annotation } from '../../../shared/protocol.ts';
import { DocumentMarkdown } from './MarkdownView.tsx';
import { NoteMermaid } from './NoteMermaid.tsx';
import { NoteImage, NoteMath, NoteTable, localImage } from './note-blocks.tsx';
import { L, type Locale } from './i18n.ts';
import './live-note.css';

type Props = {
  hideTools?:boolean;
  aiOptions?: DraftOptions;
  generateImage?: (description:string)=>void;
  applySuggestion?: RefObject<((item:NoteSuggestion)=>boolean) | null>;
  askImage: (asset:string,alt:string)=>void;
  annotations: Annotation[];
  target?: Anchor;
  onTargetHandled: () => void;
  onToolbar: (state: FloatingToolbarState | null) => void;
  sourceMode: boolean;
  toggleSource: () => void;
  begin?: () => void;
  starting: boolean;
  value: string; locale: Locale; token: string; disabled: boolean; autoFocus: boolean;
  hint: string; host: RefObject<HTMLDivElement | null>;
  onChange: (value: string) => void; onSave: () => void; onError: (error: string) => void;
  upload: (file: File) => Promise<string>; openLink: (url: string) => void;
};
type Settings = Pick<Props, 'token' | 'locale' | 'openLink' | 'askImage'> & {heights: Map<string,number>};
const external = StateEffect.define<null>();
const editable = new Compartment();
type NoteTask = { from: number; to: number; doc: EditorState['doc']; text: string };
const replaceMarks = StateEffect.define<typeof Decoration.none>();
const noteMarks = StateField.define<typeof Decoration.none>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(replaceMarks)) return effect.value;
    return value.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

function noteDecorations(body: string, annotations: Annotation[]) {
  if (!annotations.length) return Decoration.none;
  const hash = anchorPageHash(body);
  return Decoration.set(annotations.flatMap(a => {
    const range = locateNoteMark(body, a.anchor, hash);
    return range ? [Decoration.mark({ class: 'cm-note-mark', attributes: {
      'data-tone': a.color, 'data-note-mark': a.id,
    }}).range(range.from, range.to)] : [];
  }), true);
}
const presentation = new Compartment();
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

// Select a rendered object without moving the cursor into its Markdown delimiters.
function objectKeys(el: HTMLElement, view: EditorView, text: string) {
  el.onkeydown = e => {
    if (e.isComposing || view.state.readOnly || !(e.target as HTMLElement).hasAttribute('data-note-object')) return;
    if (!['Backspace','Delete','Escape'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const from = view.posAtDOM(el), to = from + text.length;
    if (view.state.sliceDoc(from, to) !== text) return;
    if (e.key === 'Escape') view.dispatch({selection:{anchor:to}});
    else view.dispatch({changes:{from,to},selection:{anchor:from},userEvent:'delete.object'});
    view.focus();
  };
}

class Divider extends WidgetType {
  constructor(readonly text: string, readonly label: string, readonly disabled: boolean) { super(); }
  eq(other: Divider) { return this.text === other.text && this.label === other.label && this.disabled === other.disabled; }
  toDOM(view: EditorView) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'live-rule';
    button.dataset.noteObject = '';
    button.title = this.label;
    button.setAttribute('aria-label', this.label);
    button.disabled = this.disabled;
    button.onclick = () => button.focus({preventScroll:true});
    objectKeys(button, view, this.text);
    return button;
  }
}

// Focusable widgets normally swallow editor shortcuts. Leave the independent
// editor in an active cell in charge of its own typing history.
function bindEditorShortcuts(el: HTMLElement, view: EditorView) {
  el.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || !/^[syz]$/i.test(event.key)
      || (event.target as Element).closest('.cell-editor')) return;
    if (runScopeHandlers(view,event,'editor')) {
      event.preventDefault();
      event.stopPropagation();
      view.focus();
    }
  });
}

// Keep the header mounted while typing. Resolve positions on demand, as edits
// elsewhere in the note can move this block without rebuilding its widget.
const codeRoots = new WeakMap<HTMLElement, ReturnType<typeof createRoot>>();
class CodeHeader extends WidgetType {
  constructor(readonly text: string, readonly code: string, readonly tag: string, readonly language: string | undefined,
    readonly locale: Locale, readonly disabled: boolean) { super(); }
  eq(other: CodeHeader) {
    return this.text === other.text && this.disabled === other.disabled && this.locale === other.locale;
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span');
    el.className = 'live-code-header';
    bindEditorShortcuts(el,view);
    codeRoots.set(el, createRoot(el));
    this.updateDOM(el, view);
    return el;
  }
  updateDOM(el: HTMLElement, view: EditorView) {
    const root = codeRoots.get(el);
    if (!root) return false;
    const apply = (value?: string) => {
      if (view.state.readOnly || !view.dom.contains(el)) return;
      const from = view.posAtDOM(el), to = from + this.text.length;
      if (view.state.sliceDoc(from,to) !== this.text) return;
      if (value === undefined) view.dispatch({selection:{anchor:from, head:to}});
      else {
        const change = codeTagEdit(this.text, value);
        if (change) view.dispatch({changes:{from:from+change.from, to:from+change.to, insert:change.insert},
          userEvent:'input.language', annotations:isolateHistory.of('full')});
      }
      view.focus();
    };
    root.render(<CodeBlockTools code={this.code} tag={this.tag} language={this.language} locale={this.locale}
      disabled={this.disabled} onLanguage={apply} onSelect={() => apply()}/>);
    return true;
  }
  destroy(el: HTMLElement) {
    const root = codeRoots.get(el);
    codeRoots.delete(el);
    if (root) queueMicrotask(() => root.unmount());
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
        const next = editorText(update.state);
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
  constructor(readonly text: string, readonly kind: 'mermaid' | 'table' | 'math' | 'image' | 'remote', readonly settings: Settings, readonly disabled: boolean,
    readonly block = kind==='table' || (kind==='math' && text.startsWith('$$'))) { super(); }
  get estimatedHeight() {
    if (!this.block) return -1;
    const measured=this.settings.heights.get(this.text);
    if (measured) return measured;
    // A one-line estimate for a whole figure/table makes the scrollbar
    // jump whenever the virtual viewport first encounters the block.
    if (this.kind==='mermaid') return 200;
    if (this.kind==='image') return 3.2*Number(this.text.match(localImage)?.[3] || 100);
    if (this.kind==='table') return (this.disabled?10:46)+40*Math.min(80,this.text.split('\n',82).length-1);
    return 48;
  }
  eq(other: Preview) { return this.text === other.text && this.kind === other.kind && this.block === other.block && this.settings === other.settings && this.disabled === other.disabled; }
  toDOM(view: EditorView) {
    const { token, locale, openLink } = this.settings;
    const {block,kind,settings}=this;
    const el = document.createElement(block ? 'div' : 'span');
    el.className = block ? 'live-block' : 'live-inline';
    // Offscreen widgets are recycled. Reserve the last measured block while
    // React mounts and (for images) while the new object URL is decoding.
    if (block) {
      el.style.setProperty('--previous-height',this.estimatedHeight+'px');
      if (kind==='image') {
        el.dataset.loading='';
        const loaded=()=>{delete el.dataset.loading;};
        el.addEventListener('load',loaded,true);
        el.addEventListener('error',loaded,true);
      }
    }
    if (this.kind === 'table') bindEditorShortcuts(el,view);
    const root = createRoot(el);
    let expected = this.text, revision = 0;
    const mount = (parent: HTMLElement, text: string, label: string, change: (next: string) => boolean) =>
      mountCell(parent, text, label, change, this.settings);
    function render(widget: Preview) {
      const { text, kind, disabled } = widget;
      // A replaced block must not inherit a cell editor or a pending delete from the old one.
      if (text !== expected) revision++;
      expected = text;
      if (kind === 'remote') {
        el.tabIndex = disabled ? -1 : 0;
        el.dataset.noteObject = '';
        el.onclick = () => { if (!disabled) el.focus({preventScroll:true}); };
      }
      if (kind !== 'table') objectKeys(el, view, text);
      function replace(next: string) {
        if (view.state.readOnly || !view.dom.contains(el)) return false;
        const from = view.posAtDOM(el);
        const to = from + text.length;
        if (view.state.doc.sliceString(from, to) !== text) return false;
        if (text === next) return true;
        const tr = view.state.update({ changes: { from, to, insert: next },
          ...(next ? {} : {selection:{anchor:from}}), userEvent: next ? 'input.' + kind : 'delete.object' });
        if (!tr.docChanged) return false;
        expected = next;
        view.dispatch(tr);
        if (!next) view.focus();
        return true;
      }
      const props = { text, token, locale, disabled, replace };
      const key = disabled ? -1 : revision;
      root.render(kind === 'table' ? <NoteTable key={key} {...props} mount={mount} focusEditor={() => view.focus()} />
        : kind === 'mermaid' ? <NoteMermaid key={key} {...props} />
        : kind === 'image' ? <NoteImage key={revision} {...props} askImage={widget.settings.askImage} />
        : kind === 'math' ? <NoteMath key={key} {...props} />
        : <DocumentMarkdown markdown={text} token={token} locale={locale} allowRemoteImages={false} onOpenExternal={openLink} />);
    }
    render(this);
    const observer = new ResizeObserver(([entry]) => {
      const height=entry.borderBoxSize[0]?.blockSize;
      if (!height || !el.isConnected) return;
      if (block && el.firstChild && expected.length<=8192 &&
          (kind!=='image' || el.querySelector('img')?.naturalWidth)) {
        if (settings.heights.size>=128) settings.heights.delete(settings.heights.keys().next().value!);
        settings.heights.set(expected,height);
      }
      view.requestMeasure();
    });
    observer.observe(el);
    previews.set(el, { render, destroy: () => { observer.disconnect(); queueMicrotask(() => root.unmount()); } });
    return el;
  }
  updateDOM(el: HTMLElement, _view: EditorView, old: this) {
    if (old.block !== this.block || old.kind !== this.kind || old.settings !== this.settings || !previews.has(el)) return false;
    previews.get(el)!.render(this);
    return true;
  }
  destroy(dom: HTMLElement) { previews.get(dom)?.destroy(); previews.delete(dom); }
}

type CodeCache = Map<string, ReturnType<typeof styleCode>>;
// A layout pass and the change listener share the same immutable state.
// Cache by state, not by document (undo history can retain old documents).
const fullText=new WeakMap<EditorState,string>();
function editorText(state:EditorState) {
  let text=fullText.get(state);
  if (text===undefined) { text=state.doc.toString(); fullText.set(state,text); }
  return text;
}

function layout(state: EditorState, settings: Settings, inline: boolean, previous?: CodeCache, mayHaveMath=true) {
  const { doc } = state;
  const ranges: Range<Decoration>[] = [];
  const atoms: Range<Decoration>[] = [];
  const headings: NoteHeading[] = [];
  const snippets: CodeCache = new Map();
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
    const block=kind==='mermaid' || kind==='table' || (kind==='math' && text.startsWith('$$')) ||
      (kind==='image' && !inline && doc.lineAt(a).from===a && doc.lineAt(b).to===b);
    atoms.push(Decoration.replace({widget:new Preview(text,kind,settings,state.readOnly,block),block}).range(a,b));
  }
  syntaxTree(state).iterate({ enter({ name, from, to, node }) {
    if (!inline && name === 'Table') {
      const last=doc.lineAt(to);
      const next=last.number < doc.lines ? doc.line(last.number+1) : null;
      render(from, next && hasTableLayout(next.text) ? next.to : to, 'table');
      return false;
    }
    if (name === 'FencedCode' || name === 'CodeBlock') {
      const info = node.getChild('CodeInfo'), parts = node.getChildren('CodeText');
      const raw = doc.sliceString(from,to);
      const tag = info ? doc.sliceString(info.from,info.to) : '';
      if (!inline && name==='FencedCode' && tag.trim().toLowerCase()==='mermaid' &&
          doc.lineAt(from).from===from && node.getChildren('CodeMark').length===2) {
        render(from,to,'mermaid');
        return false;
      }
      blocked.push([from,to]);
      const code = parts.map(part => doc.sliceString(part.from,part.to)).join('');
      const snippet = previous?.get(raw) ?? styleCode(code, tag);
      snippets.set(raw, snippet);
      const attrs = snippet.lang?.hue ? {style:'--code-hue:'+snippet.lang.hue} : undefined;
      const codeLine = Decoration.line({class:'live-pre',attributes:attrs});
      const end = doc.lineAt(to).number;
      for (let n=doc.lineAt(from).number;n<=end;n++) ranges.push(codeLine.range(doc.line(n).from));
      let offset = 0, tokenIndex = 0;
      for (const part of parts) {
        const endOffset = offset + part.to - part.from;
        while (tokenIndex < snippet.spans.length) {
          const token = snippet.spans[tokenIndex];
          if (token.from >= endOffset) break;
          style(part.from+Math.max(0,token.from-offset), Math.min(part.to,part.from+token.to-offset), 'syntax-'+token.kind);
          if (token.to > endOffset) break;
          tokenIndex++;
        }
        offset = endOffset;
      }
      if (!inline && name === 'FencedCode') {
        const widget = new CodeHeader(raw, code, tag, snippet.lang?.name, settings.locale, state.readOnly);
        ranges.push(Decoration.widget({widget,side:-1}).range(from));
        line(from, 'live-code-top');
        line(to, 'live-code-bottom');
      }
    }
    if (name === 'CodeMark' && node.parent?.name === 'FencedCode' && from === node.parent.from) {
      hide(from, doc.lineAt(from).to);
      return false;
    }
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
      const widget = new Divider(doc.sliceString(from,to), L(settings.locale,'选中分割线','Select divider'), state.readOnly);
      atoms.push(Decoration.replace({widget}).range(from,to));
    } else if (!inline && /^ATXHeading[1-6]$/.test(name)) {
      line(from, 'live-heading live-h' + name.at(-1));
      const title = doc.sliceString(from,to).replace(/^#{1,6}\s*|\s+#+\s*$/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|__|\x60/g, '').trim();
      if (title) headings.push({at:from, level:Number(name.at(-1)), title});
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
  const text = mayHaveMath ? editorText(state) : '';
  const hasDollar=text.includes('$');
  let i = 0;
  for (const m of text.matchAll(/^\$\$[\s\S]+?\$\$[ \t]*$|(?<![\\$])\$(?![\s$])(?:\\.|[^$\n\\])+?\$(?!\$)/gm)) {
    const a = m.index, b = a + m[0].length;
    while (i < blocked.length && blocked[i][1] <= a) i++;
    if (blocked[i]?.[0] < b || (inline && m[0].startsWith('$$'))) continue;
    atoms.push(Decoration.replace({ widget: new Preview(m[0], 'math', settings, state.readOnly),
      block: m[0].startsWith('$$') }).range(a, b));
  }
  const hasWidgets = atoms.some(r => r.value.spec.widget) || ranges.some(r => r.value.spec.widget);
  return { decorations: Decoration.set([...ranges, ...atoms], true), atoms: Decoration.set(atoms, true), headings, snippets, hasDollar, hasWidgets };
}

function liveMarkdown(settings: Settings, inline = false) {
  const field = StateField.define<ReturnType<typeof layout>>({
    create: state => layout(state, settings, inline),
    update(value, tr) {
      // Switching edit permissions only affects interactive widgets.
      if (!tr.docChanged && (!value.hasWidgets || tr.startState.readOnly === tr.state.readOnly)
        && syntaxTree(tr.startState) === syntaxTree(tr.state)) return value;
      // In prose-only notes just inspect the inserted ranges. As soon as
      // math is possible scan the full text, including multiline delimiters.
      let math=value.hasDollar;
      if (!math && tr.docChanged) tr.changes.iterChanges((_a,_b,_c,_d,insert)=>{
        if (!math) math=insert.toString().includes('$');
      });
      const next = layout(tr.state, settings, inline, value.snippets,math);
      if (next.headings.length === value.headings.length && next.headings.every((h,i) =>
        h.at === value.headings[i].at && h.title === value.headings[i].title && h.level === value.headings[i].level)) {
        next.headings = value.headings;
      }
      return next;
    },
    provide: f => EditorView.decorations.from(f, value => value.decorations),
  });
  return [field, EditorView.atomicRanges.of(view => view.state.field(field).atoms), keymap.of([
    { key: 'Backspace', run: v => eraseInline(v, false) },
    { key: 'Delete', run: v => eraseInline(v, true) },
  ])] as const;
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
  if (!suffix) {
    const start = doc.lineAt(from).number;
    const last = doc.lineAt(to);
    const endLine = last.from === to && to > from ? last.number - 1 : last.number;
    const edits = [];
    for(let n=start;n<=endLine;n++){
      const row=doc.line(n);
      const node=syntaxTree(view.state).resolveInner(row.from,1);
      if (node.resolve(row.from,1).name==='TableDelimiter' || view.lineBlockAt(row.from).type!==BlockType.Text)continue;
      const old=/^(?:#{1,6}[ \t]+|[-+*] \[[ xX]\] |[-+*] |> )/.exec(row.text)?.[0] ?? '';
      const insert=old===prefix?'':prefix;
      if(old||insert)edits.push({from:row.from,to:row.from+old.length,insert});
    }
    if(!edits.length)return true;
    const changes=view.state.changes(edits);
    view.dispatch({changes,selection:{anchor:changes.mapPos(from,1),head:changes.mapPos(to,1)},
      userEvent:'input.format',scrollIntoView:true});
    view.focus();
    return true;
  }
  const a = from;
  const chunk = doc.sliceString(a, to);
  const unwrap = from >= prefix.length && doc.sliceString(from - prefix.length, from) === prefix
    && doc.sliceString(to, to + suffix.length) === suffix;
  if (suffix && from === to && !unwrap) {
    if (doc.sliceString(from, from + suffix.length) === suffix) view.dispatch({ selection: { anchor: from + suffix.length } });
    else view.dispatch({ effects: arm.of(view.state.field(pendingMark) === prefix ? '' : prefix) });
    view.focus();
    return true;
  }
  const start = suffix && unwrap ? from - prefix.length : a;
  const end = suffix && unwrap ? to + suffix.length : to;
  const insert = unwrap ? chunk : prefix + chunk + suffix;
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
  { key: 'Mod-b', run: (v: EditorView) => format(v, '**', '**'), stopPropagation: true },
  { key: 'Mod-i', run: (v: EditorView) => format(v, '*', '*'), stopPropagation: true },
];

export default function LiveNoteEditor(props: Props) {
  const { host, locale, token, hint, disabled, autoFocus, value, sourceMode } = props;
  const current = useRef(props);
  const starting = useRef(false);
  const editor = useRef<EditorView | null>(null);
  const renderedBody = useRef(value);
  const picker = useRef<HTMLInputElement>(null);
  const imageAt = useRef<number|undefined>(undefined);
  const [task, setTask] = useState<NoteTask>();
  const [uploading, setUploading] = useState(false);
  const [headings, setHeadings] = useState<NoteHeading[]>([]);
  useUpdateGuard(() => uploading);
  useLayoutEffect(() => { current.current = props; });
  function showSelection(view: EditorView, target?: EventTarget | null) {
    requestAnimationFrame(() => {
      if (editor.current !== view || view.composing) return;
      const { from, to, head, empty } = view.state.selection.main;
      const { onToolbar, annotations, onError, locale, aiOptions } = current.current;
      if (empty) {
        const mark = target instanceof Element && target.closest<HTMLElement>('[data-note-mark]');
        const annotation = mark && annotations.find(a => a.id === mark.dataset.noteMark);
        if (mark && annotation) onToolbar({ mode: 'edit', rect: mark.getBoundingClientRect(), annotation });
        else onToolbar(null);
        return;
      }
      const rect = view.coordsAtPos(head);
      const doc = view.state.doc;
      const anchor = rect && noteAnchor(editorText(view.state), from, to);
      if (!anchor || !rect) {
        if (to-from > MAX_QUOTE_CHARS) onError(L(locale,'选文过长，请缩短到 3000 字内','Select up to 3,000 characters'));
        onToolbar(null);
        return;
      }
      onToolbar({ mode: 'create', rect, anchor, rewrite: !aiOptions || view.state.readOnly ? undefined : () => {
        onToolbar(null);
        setTask({ doc, from: anchor.start, to: anchor.start + anchor.exact.length, text: anchor.exact });
      }});
    });
  }
  function generateImage() {
    const view = editor.current;
    if (!view || view.state.readOnly) return;
    const { from, to } = view.state.selection.main;
    props.generateImage?.(to - from <= 4000 ? view.state.sliceDoc(from, to) : '');
  }
  function applyEdit(view:EditorView, from:number, to:number, insert:string) {
    if (view.composing || view.state.readOnly || view.state.doc.length + insert.length - (to-from) > MAX_NOTE_CHARS)
      return false;
    view.dispatch({ changes: { from, to, insert }, annotations: isolateHistory.of('full'), userEvent: 'input.ai',
      selection: { anchor: from + insert.length }, scrollIntoView: true });
    requestAnimationFrame(() => { if (view === editor.current) view.focus(); });
    return true;
  }
  function accept(result: string) {
    const view = editor.current;
    if (!task || !view || disabled || view.composing || view.state.readOnly || view.state.doc !== task.doc)
      throw Error(L(locale,'笔记已变更或暂不可编辑，请重新选择。','Note changed or locked. Select the passage again.'));
    if (!applyEdit(view,task.from,task.to,result.replace(/\r\n?/g,'\n')))
      throw Error(L(locale,'笔记已超过字数上限','Note length limit exceeded'));
  }
  useLayoutEffect(()=>{
    const apply=props.applySuggestion;
    if (!apply) return;
    apply.current=({before,from,to,insert})=>{
      const view=editor.current;
      return !!view && editorText(view.state)===before && applyEdit(view,from,to,insert);
    };
    return ()=>{apply.current=null;};
  },[props.applySuggestion]);
  const display = useMemo(() => {
    const label = sourceMode ? L(locale, 'Markdown 源码', 'Markdown source') : L(locale, '编辑笔记', 'Edit note');
    const base = [placeholder(hint), EditorView.contentAttributes.of({ 'aria-label': label, 'aria-multiline': 'true' })];
    if (sourceMode) return { extensions: [base, EditorView.editorAttributes.of({ class: 'is-source' })] };
    const live = liveMarkdown({ token, locale, heights:new Map(), askImage:(asset,alt)=>current.current.askImage(asset,alt), openLink: url => current.current.openLink(url) });
    return { field: live[0], extensions: [
      base, live,
      EditorView.updateListener.of(update => {
        const next = update.state.field(live[0]).headings;
        if (next !== update.startState.field(live[0], false)?.headings) setHeadings(next);
      }),
    ] };
  }, [locale, token, hint, sourceMode]);
  useLayoutEffect(() => {
    renderedBody.current = current.current.value;
    const view = new EditorView({
      parent: host.current!, doc: renderedBody.current,
      extensions: [
        markdown({ extensions: GFM }), presentation.of(display.extensions),
        EditorView.lineWrapping, history(), noteMarks, pendingImage, pendingMark, applyMark, editable.of(writable(!current.current.disabled)),
        EditorView.domEventHandlers({
          mouseup(e, view) { if (e.button === 0) showSelection(view, e.target); },
          keyup(e, view) { if (e.shiftKey || e.key === 'Shift') showSelection(view); },
          click(e, view) {
            if (e.target instanceof Element && e.target.closest('[data-note-mark]')) return false;
            const { begin } = current.current;
            if (!begin || !view.state.readOnly || e.button || e.detail > 1 || e.ctrlKey || e.metaKey ||
                e.altKey || e.shiftKey || !window.getSelection()?.isCollapsed ||
                !(e.target instanceof Element) || !e.target.closest('.cm-content') ||
                e.target.closest('button, input, textarea, a, [data-note-object], .live-block')) return false;
            const anchor = view.posAtCoords(e, false);
            view.dispatch({ selection: { anchor } });
            begin();
            return true;
          },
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
          if (tr.docChanged && tr.startState.readOnly && !tr.effects.some(effect => effect.is(external))) return false;
          if (tr.newDoc.length <= MAX_NOTE_CHARS) return true;
          queueMicrotask(() => current.current.onError(L(current.current.locale, '笔记已超过字数上限', 'Note length limit exceeded')));
          return false;
        }),
        keymap.of([
          ...inlineKeys,
          { key: 'Mod-/', run: view => {
            if (view.state.readOnly || view.composing) return false;
            current.current.toggleSource();
            return true;
          } },
          { key: 'Mod-s', run: () => { current.current.onSave(); return true; }, stopPropagation: true },
          ...historyKeymap, ...defaultKeymap,
        ]),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.startState.selection.main.empty) current.current.onToolbar(null);
          if (update.docChanged && !update.transactions.some(t => t.effects.some(e => e.is(external)))) {
            renderedBody.current = editorText(update.state);
            current.current.onChange(renderedBody.current);
          }
        }),
      ],
    });
    editor.current = view;
    if (display.field) setHeadings(view.state.field(display.field).headings);
    const unbind=lineHandle(view);
    const measure = () => view.requestMeasure();
    window.addEventListener('pellucid-typography', measure);
    return () => {
      window.removeEventListener('pellucid-typography', measure);
      unbind(); editor.current = null; view.destroy();
    };
  }, [host]);
  // Keep selection, scroll position and undo history when display settings change.
  useLayoutEffect(() => {
    const view = editor.current!;
    const old = renderedBody.current;
    const effects: StateEffect<unknown>[] = [];
    if (view.state.readOnly !== disabled) effects.push(editable.reconfigure(writable(!disabled)));
    if (presentation.get(view.state) !== display.extensions) {
      // Wrapping and block heights change. Anchor a visible caret, or keep the
      // reading position if the user has scrolled away from their selection.
      const { head } = view.state.selection.main;
      const caret = view.coordsAtPos(head);
      const box = view.scrollDOM.getBoundingClientRect();
      const scroll = caret && caret.bottom > box.top && caret.top < box.bottom
        ? EditorView.scrollIntoView(head, {
          y: 'start', yMargin: Math.max(0, Math.min(caret.top - box.top, box.height - 1.5 * view.defaultLineHeight)),
        })
        : view.scrollSnapshot();
      effects.push(presentation.reconfigure(display.extensions), arm.of(''));
      if (value === old) effects.push(scroll);
      if (!display.field) setHeadings([]);
    }
    if (value !== old) {
      effects.push(replaceMarks.of(noteDecorations(value, current.current.annotations)));
      // A sync update often changes only one paragraph. Preserve the position
      // of unchanged lines instead of mapping the whole viewport to the end.
      let from=0, to=old.length, end=value.length;
      while (from<to && from<end && old[from]===value[from]) from++;
      while (to>from && end>from && old[to-1]===value[end-1]) {to--;end--;}
      const changes=view.state.changes({from,to,insert:value.slice(from,end)});
      const snapshot=old && view.scrollDOM.clientHeight && view.scrollSnapshot().map(changes);
      if (snapshot) effects.push(snapshot);
      view.dispatch({ changes, annotations: Transaction.addToHistory.of(false), effects: [...effects, external.of(null)] });
      renderedBody.current = editorText(view.state);
    } else if (effects.length) view.dispatch({ effects });
    if (starting.current && !disabled && view.dom.getClientRects().length) {
      const focus = document.activeElement;
      if (focus === document.body || focus === view.dom.closest('.organizer-draft')?.querySelector('.note-access')) view.focus();
    }
    starting.current = props.starting;
  }, [display, value, disabled, props.starting]);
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
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || (!props.annotations.length && !view.state.field(noteMarks).size)) return;
    view.dispatch({ effects: replaceMarks.of(noteDecorations(editorText(view.state), props.annotations)) });
  }, [props.annotations, host]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !props.target) return;
    current.current.onTargetHandled();
    const range = locateNoteMark(editorText(view.state), props.target);
    if (!range) return current.current.onError(L(locale, '原文已变更，选文仍保留在批注中', 'Text changed. The excerpt is saved in annotations.'));
    view.dispatch({ selection: { anchor: range.from, head: range.to }, effects: EditorView.scrollIntoView(range.from, { y: 'center' }) });
    view.focus();
  }, [props.target, host]);
  return <>
    {task && props.aiOptions && <AiDraft {...props.aiOptions} text={task.text} accept={accept} onClose={() => setTask(undefined)} />}
    {!props.hideTools && <NoteTools editor={editor} disabled={disabled} locale={locale} uploading={uploading} format={format}
      generateImage={props.generateImage ? generateImage : undefined} chooseImages={at=>{ imageAt.current=at;picker.current?.click(); }} />}
    <input hidden ref={picker} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={e => {
      if (e.target.files) void addImages(e.target.files,imageAt.current);
      e.target.value = '';
    }}/>
    <div className="live-note-stage">
      <div ref={host} className="live-note" aria-busy={props.starting}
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
      {headings.length > 0 && <NoteOutline editor={editor} items={headings} locale={locale}/>}
    </div>
  </>;
}
