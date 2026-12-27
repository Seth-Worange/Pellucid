import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { insertNewlineContinueMarkup } from '@codemirror/lang-markdown';
import { history, undo, redo } from '@codemirror/commands';
import { noteMarkdown, inlineStyle, exitEmptyQuote, insertNoteBlock } from '../src/note-markdown.ts';
import { emptyTable, parseTable, serializeTable, withTableSize, hasTableLayout } from '../../../shared/note-table.ts';
import { hasTablePipe, isTableSeparator } from '../../../shared/markdown-utils.ts';

const table = `| 实验组 | 监控状态 | 观察目标 |
|---|---|---|
| A | 未启动监控工具 | 被监控程序原始性能 |
| B | 开启监控，关闭自监控记录 | 基础采集和分析成本 |
| C | 开启监控及自监控记录 | 自身资源采样的额外成本 |
| D | 开启监控并持续查询 | IPC 查询带来的额外成本 |`;
// A headless EditorState has no view to resume parsing after its initial
// time slice. Check the complete document, including text after a table.
function parsedTree(state) {
  const tree = ensureSyntaxTree(state, state.doc.length, 500);
  assert.ok(tree, 'Markdown parsing did not reach the end of the document');
  return tree;
}

function editor(doc) {
  const instance = {
    state:EditorState.create({doc, selection:{anchor:doc.length}, extensions:[noteMarkdown,history()]}),
    dispatch: tr => {instance.state=tr.state;},
  };
  return instance;
}

test('the first unmarked line ends a table even without a blank line', () => {
  for (const text of ['a', '这是正常的吗', '    indented', 'a\\|b', '下一段\n还有一段', '> 引用', '---', '## 下一节']) {
    const {state}=editor(table+'\n'+text);
    const node=parsedTree(state).topNode.firstChild;
    assert.equal(node.name,'Table');
    assert.equal(node.getChildren('TableRow').length,4);
    assert.equal(node.to,table.length);
    assert.ok(node.nextSibling);
  }
  assert.ok(!hasTablePipe('a\\|b'));
  assert.ok(hasTablePipe('a\\|b | c'));
});

test('incremental typing, editing a cell and undo preserve the first paragraph and layout', () => {
  const sized=withTableSize(table,{widths:[120,200,300], heights:[0,0,0,0,0]});
  const v=editor(sized+'\n');
  v.dispatch(v.state.update(v.state.replaceSelection('a')));
  const node=parsedTree(v.state).topNode.firstChild;
  assert.equal(node.to,table.length);
  assert.ok(hasTableLayout(v.state.doc.lineAt(node.to+1).text));
  const grid=parseTable(sized);
  grid.rows[4][1]='new | value';
  v.dispatch(v.state.update({changes:{from:0,to:sized.length,insert:serializeTable(grid)}}));
  assert.ok(v.state.doc.toString().endsWith('\na'));
  assert.equal(parseTable(v.state.doc.toString().slice(0,-2)).rows[4][1],'new | value');
  assert.ok(undo(v));
  assert.equal(v.state.doc.toString(),sized+'\na');
  assert.ok(redo(v));
  assert.equal(parsedTree(v.state).topNode.firstChild.getChildren('TableRow').length,4);
});

test('single-column and unframed tables work, ordinary pipes and fenced examples stay text', () => {
  for (const md of [emptyTable(2,1), 'A | B\n:- | -:\nx | y']) {
    assert.ok(isTableSeparator(md.split('\n')[1]));
    const {state}=editor(md+'\n正文');
    assert.equal(parsedTree(state).topNode.firstChild.to,md.length);
    assert.equal(parsedTree(state).topNode.firstChild.name,'Table');
  }
  assert.equal(parsedTree(editor('x | y\nz').state).topNode.firstChild.name,'Paragraph');
  assert.equal(parsedTree(editor('~~~\n'+table+'\n~~~').state).topNode.firstChild.name,'FencedCode');
});

test('Enter exits an empty quote, and does not resurrect a cancelled quote or remove code', () => {
  const v=editor('> 引用');
  assert.ok(insertNewlineContinueMarkup(v));
  assert.ok(exitEmptyQuote(v));
  assert.equal(v.state.doc.toString(),'> 引用\n');
  v.dispatch(v.state.update(v.state.replaceSelection('正文')));
  assert.equal(insertNewlineContinueMarkup(v),false);
  assert.equal(parsedTree(v.state).topNode.lastChild.name,'Paragraph');
  assert.equal(exitEmptyQuote(editor('~~~\n> ')),false);
  assert.equal(exitEmptyQuote(editor('> 还有文字')),false);
  const nested=editor('> > ');
  assert.ok(exitEmptyQuote(nested));
  assert.equal(nested.state.doc.toString(),'> ');
  assert.ok(insertNewlineContinueMarkup(editor('- 列表')));
});

test('block inserts share one separator with existing paragraphs and form one undo step', () => {
  for (const block of ['---',table,'![图](assets/test.png)','~~~mermaid\nflowchart LR\nA-->B\n~~~','$$x$$']) {
    const v=editor('前文\n\n后文');
    v.dispatch(v.state.update(insertNoteBlock(v.state.doc,3,block)));
    const expected='前文\n\n'+block+'\n\n后文';
    assert.equal(v.state.doc.toString(),expected);
    assert.ok(undo(v));
    assert.equal(v.state.doc.toString(),'前文\n\n后文');
    assert.ok(redo(v));
    assert.equal(v.state.doc.toString(),expected);
  }
  const v=editor('标题');
  v.dispatch(v.state.update(insertNoteBlock(v.state.doc,2,'---')));
  assert.equal(parsedTree(v.state).topNode.lastChild.name,'HorizontalRule');
});

function format(state,from,to,token='**') {
  const selected=state.update({selection:{anchor:from,head:to}}).state;
  const spec=inlineStyle(selected,token);
  return spec ? selected.update(spec).state : selected;
}

test('Ctrl+B ending at a closing code fence cannot turn subsequent paragraphs into code',()=>{
  const fence='\x60\x60\x60js\nconst n = 1;\n\x60\x60\x60';
  const original='第一段\n\n> 引用\n\n'+fence+'\n\n第二段';
  const v=editor(original);
  v.state=format(v.state,0,original.indexOf('\n\n第二段'));
  assert.equal(v.state.doc.toString(),'**第一段**\n\n> **引用**\n\n'+fence+'\n\n第二段');
  assert.equal(parsedTree(v.state).topNode.lastChild.name,'Paragraph');
  assert.ok(undo(v));
  assert.equal(v.state.doc.toString(),original);
  assert.ok(redo(v));
  const toggle=inlineStyle(v.state,'**');
  assert.ok(toggle);
  assert.equal(v.state.update(toggle).newDoc.toString(),original);
});

test('mixed selections keep layout, lists, links, blank lines and math intact',()=>{
  const protectedBlocks=[table, '~~~mermaid\nflowchart LR\nA-->B\n~~~', '![图](assets/example.png)', '$$\nx+y\n$$','---'].join('\n\n');
  const before='# 标题\n\n- [ ] 项目\n\n'+protectedBlocks+'\n\n[文字](https://example.org)  \n';
  const after='# **标题**\n\n- [ ] **项目**\n\n'+protectedBlocks+'\n\n[**文字**](https://example.org)  \n';
  const state=format(editor(before).state,before.length,0);
  assert.equal(state.doc.toString(),after);
  assert.ok(state.selection.main.head<state.selection.main.anchor);
  assert.equal(state.update(inlineStyle(state,'**')).newDoc.toString(),before);
  for (const token of ['*','**','\x60']) {
    const s=format(editor(protectedBlocks).state,0,protectedBlocks.length,token);
    assert.equal(s.doc.toString(),protectedBlocks);
  }
});

test('formatting touches only the selection, including inside an existing bold run',()=>{
  for (const [text,from,to,expected] of [
    ['  正文   ',0,7,'  **正文**   '],
    ['**甲乙丙**',3,4,'**甲**乙**丙**'],
    ['**内容**',2,4,'内容'],
    ['**甲**乙',0,6,'**甲乙**'],
    ['\x60a()\x60',0,5,'\x60a()\x60'],
    ['首段\n下一段',0,3,'**首段**\n下一段'],
    ['> 引用\n正文',0,7,'> **引用**\n**正文**'],
  ]) assert.equal(format(editor(text).state,from,to).doc.toString(),expected);
});
