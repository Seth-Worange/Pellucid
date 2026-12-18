import assert from 'node:assert/strict';
import {test} from 'node:test';
import {changeGrid, emptyTable, parseTable, preserveTableLayouts, scaleTableAxis, serializeTable, stripTableLayouts, withTableSize} from '../../shared/note-table.ts';
import {noteChanges} from '../../shared/note-sections.ts';
import {parseMarkdownBlocks} from '../../shared/rendered-note-diff.ts';

test('whole-table resizing preserves proportions, bounds and the original data', () => {
  const widths = [100,200,300];
  assert.deepEqual(scaleTableAxis('widths',widths,120),[120,240,360]);
  assert.deepEqual(scaleTableAxis('widths',widths,-900),[64,64,64]);
  assert.deepEqual(scaleTableAxis('heights',[40,50],-500),[32,32]);
  assert.deepEqual(scaleTableAxis('heights',[40,50],2000),[680,680]);
  assert.deepEqual(scaleTableAxis('widths',[64,136],-60),[64,76]);
  assert.deepEqual(scaleTableAxis('widths',[880,200],40),[880,240]);
  assert.deepEqual(widths,[100,200,300]);
  const grid=parseTable(emptyTable(4,6));
  grid.rows[2]![3]='a | b';
  const plain=serializeTable(grid);
  grid.size.widths=scaleTableAxis('widths',[104,115,203,110,110,114],-213);
  grid.size.heights=scaleTableAxis('heights',[41,42,43,44],36);
  assert.equal(grid.size.widths.reduce((a,b)=>a+b),543);
  assert.equal(grid.size.heights.reduce((a,b)=>a+b),206);
  assert.deepEqual(parseTable(serializeTable(grid)),grid);
  assert.equal(stripTableLayouts(serializeTable(grid)),plain);
});

test('resizing changes only the layout hint and reset recovers exact Markdown', () => {
  const source='|first|  second  |\n|---|:---:|\n|a \\| b|   test |';
  const sized=withTableSize(source,{widths:[80,240],heights:[44,44]});
  const twice=withTableSize(sized,{widths:[120,360],heights:[64,64]});
  assert.equal(twice,source+'\n<!--pellucid-table:120,360/64,64-->');
  assert.equal(withTableSize(twice,{widths:[],heights:[]}),source);
});

test('a table keeps escaped pipes, alignment, and matching sizes as rows and columns move',()=>{
  const grid=parseTable(emptyTable(3,4));
  assert.deepEqual(grid.rows.map(row=>row.length),[4,4,4]);
  grid.rows[1]![1]='p | q';
  grid.align[1]=':---:';
  grid.size.widths=[92,130,180,122];
  grid.size.heights=[42,60,0];
  assert.deepEqual(parseTable(serializeTable(grid)), grid);
  const added=changeGrid(changeGrid(grid,'widths',0,false),'heights',1,false);
  assert.equal(added.rows[2]?.[2],'p | q');
  assert.equal(added.size.widths[2],130);
  assert.equal(added.size.heights[2],60);
  assert.equal(added.align[2],':---:');
  assert.deepEqual(changeGrid(changeGrid(added,'heights',1,true),'widths',0,true),grid);
  const one=parseTable(emptyTable(1,1));
  assert.equal(changeGrid(one,'widths',0,true),one);
  assert.equal(changeGrid(one,'heights',0,true),one);
});

test('display and AI prompts hide size hints, preserve code and protect manual sections',()=>{
  const table=parseTable(emptyTable(2,2));
  table.rows[0]=['Name','Value'];
  table.rows[1]=['a','$x^2$'];
  const base=serializeTable(table);
  table.size.widths=[85,130];
  const sized=serializeTable(table);
  const original='## Results\n\n#### Measurements\n\n'+sized;
  const plain=original.replace(sized,base);
  assert.equal(stripTableLayouts(original),plain);
  assert.equal(preserveTableLayouts(original,plain),original);
  assert.deepEqual(parseMarkdownBlocks(original),parseMarkdownBlocks(plain));
  assert.equal(stripTableLayouts('~~~\n'+original+'\n~~~'),'~~~\n'+original+'\n~~~');
  const changed=plain.replace('$x^2$','12');
  assert.equal(preserveTableLayouts(original,changed),changed);
  assert.equal(noteChanges(original,changed,[plain],true)[0]?.protected,true);
});
