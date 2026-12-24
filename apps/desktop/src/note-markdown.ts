import { GFM, Table, type MarkdownConfig } from '@lezer/markdown';
import { markdown } from '@codemirror/lang-markdown';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { isolateHistory } from '@codemirror/commands';
import type { EditorState, StateCommand, Text, TransactionSpec } from '@codemirror/state';
import { hasTablePipe } from '../../../shared/markdown-utils.ts';

// Keep Lezer's header, delimiter, inline and row handling. End a recognized
// table *before* the first ordinary line, leaving it for the next block.
// Never round-trip that line through the editable table serializer.
const table = Table.parseBlock![0]!;
const noteTable: MarkdownConfig = {
  ...Table,
  parseBlock: [{
    ...table,
    leaf(cx, leaf) {
      const parser = table.leaf!(cx, leaf);
      if (!parser) return null;
      return {
        nextLine(cx, line, block) {
          if (!hasTablePipe(line.text, line.pos) && parser.finish(cx, block)) return true;
          return parser.nextLine(cx, line, block);
        },
        finish: (cx, block) => parser.finish(cx, block),
      };
    },
  }, {
    name: 'ExplicitQuote',
    endLeaf(cx, line) {
      // An unmarked paragraph after a quote must not inherit its Enter key behavior.
      return cx.parentType().name === 'Blockquote' && !line.text.slice(0, line.basePos).includes('>');
    },
  }],
};

export const noteMarkdown = markdown({extensions: GFM.map(ext => ext === Table ? noteTable : ext)});

export const exitEmptyQuote: StateCommand = ({state, dispatch}) => {
  const {main, ranges} = state.selection;
  if (state.readOnly || !main.empty || ranges.length !== 1) return false;
  const line = state.doc.lineAt(main.head);
  if (!/^ {0,3}(?:>[ \t]*)+$/.test(line.text)) return false;
  const from = line.from + line.text.lastIndexOf('>');
  if (main.head <= from || syntaxTree(state).resolveInner(from, 1).name !== 'QuoteMark') return false;
  dispatch(state.update({changes: {from, to: line.to}, selection: {anchor: from},
    userEvent: 'delete.quote', scrollIntoView: true}));
  return true;
};

// Reuse existing separators. Keep Markdown portable while the live view
// renders structural whitespace at paragraph spacing.
export function insertNoteBlock(doc: Text, from: number, value: string, separate = true, follow = true): TransactionSpec {
  const before = doc.sliceString(Math.max(0, from - 2), from);
  const after = doc.sliceString(from, from + 2);
  const gap = separate ? 2 : 1;
  const left = from ? '\n'.repeat(Math.max(0, gap - before.match(/\n*$/)![0].length)) : '';
  const right = separate ? '\n'.repeat(2 - after.match(/^\n*/)![0].length) : '';
  const start = from + left.length;
  const anchor = value.startsWith('\x60\x60\x60\n') ? start + 4 : start + value.length + (separate ? 2 : 0);
  return {changes: {from, insert: left + value + right}, selection: follow ? {anchor} : undefined,
    annotations: isolateHistory.of('full'), userEvent: 'input.block', scrollIntoView: follow};
}

export const mathPattern = /^\$\$[\s\S]+?\$\$[ \t]*$|(?<![\\$])\$(?![\s$])(?:\\.|[^$\n\\])+?\$(?!\$)/gm;
const blocks = new Set(['FencedCode','CodeBlock','Table','HorizontalRule','HTMLBlock','CommentBlock','LinkReference']);
const syntax = new Set(['ListMark','TaskMarker','QuoteMark','HeaderMark','Image','Autolink','LinkMark','URL',
  'LinkTitle','HTMLTag','EmphasisMark','StrikethroughMark','InlineCode']);

export function insideLiteral(state:EditorState, pos:number) {
  let node=syntaxTree(state).resolveInner(pos,-1);
  while (node.parent) {
    if (blocks.has(node.name) || node.name==='InlineCode') return true;
    node=node.parent;
  }
  return false;
}

type Span = {from:number; to:number};
type Marked = Span & {start:number; end:number};

// Modify delimiters only. Wrapping an entire selection can turn a closing
// fence into code, swallow table delimiters or leave literal stars on blank lines.
export function inlineStyle(state:EditorState, mark:string):TransactionSpec|undefined {
  const {doc,selection:{main:{from,to,anchor,head}}}=state;
  if (state.readOnly || from===to) return;
  const tree=ensureSyntaxTree(state,to,40);
  if (!tree) return;
  const kind=mark==='**'?'StrongEmphasis':mark==='*'?'Emphasis':'InlineCode';
  const excluded:Span[]=[], marked:Marked[]=[];
  tree.iterate({from,to,enter(n) {
    if (n.to<=from || n.from>=to) return false;
    if (n.name===kind) {
      const {firstChild,lastChild}=n.node;
      if (firstChild && lastChild && firstChild.to<to && lastChild.from>from)
        marked.push({from:n.from,to:n.to,start:firstChild.to,end:lastChild.from});
    } else if (!blocks.has(n.name) && !syntax.has(n.name)) return;
    excluded.push({from:n.from,to:n.to});
    return false;
  }});
  if (doc.sliceString(from,to).includes('$')) {
    for (const m of doc.toString().matchAll(mathPattern)) excluded.push({from:m.index,to:m.index+m[0].length});
    excluded.sort((a,b)=>a.from-b.from);
  }

  const plain:Span[]=[];
  function collect(a:number,b:number) {
    while (a<b) {
      const limit=Math.min(b,doc.lineAt(a).to);
      const line=doc.sliceString(a,limit);
      if (line.trim()) plain.push({from:limit-line.trimStart().length,to:a+line.trimEnd().length});
      a=limit+1;
    }
  }
  let pos=from;
  for (const span of excluded) {
    collect(pos,Math.min(span.from,to));
    pos=Math.max(pos,span.to);
  }
  collect(pos,to);
  const edits:{from:number;to?:number;insert?:string}[]=[];
  if (plain.length) {
    // Extend adjacent runs instead of emitting four contiguous asterisks.
    const starts=new Map(marked.map(m=>[m.from,m])), ends=new Map(marked.map(m=>[m.to,m]));
    for (const span of plain) {
      const left=ends.get(span.from), right=starts.get(span.to);
      edits.push(left && doc.sliceString(left.end,left.to)===mark
        ? {from:left.end,to:left.to} : {from:span.from,insert:mark});
      edits.push(right && doc.sliceString(right.from,right.start)===mark
        ? {from:right.from,to:right.start} : {from:span.to,insert:mark});
    }
  } else {
    for (const m of marked) {
      const a=Math.max(from,m.start), b=Math.min(to,m.end);
      if (a>=b) continue;
      const left=doc.sliceString(m.start,a).trimEnd(), right=doc.sliceString(b,m.end).trimStart();
      const token=doc.sliceString(m.from,m.start);
      if (left) edits.push({from:m.start+left.length,insert:token});
      else edits.push({from:m.from,to:m.start});
      if (right) edits.push({from:m.end-right.length,insert:token});
      else edits.push({from:m.end,to:m.to});
    }
  }
  if (!edits.length) return;
  const changes=state.changes(edits);
  const first=changes.mapPos(from,1), last=changes.mapPos(to,-1);
  return {changes,selection:anchor<head ? {anchor:first,head:last} : {anchor:last,head:first},
    annotations:isolateHistory.of('full'), userEvent:'input.format',scrollIntoView:true};
}
