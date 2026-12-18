import assert from 'node:assert/strict';
import {test} from 'node:test';
import {changeGrid, emptyTable, parseTable, preserveTableLayouts, serializeTable, stripTableLayouts} from '../../shared/note-table.ts';
import {noteChanges} from '../../shared/note-sections.ts';
import {parseMarkdownBlocks} from '../../shared/rendered-note-diff.ts';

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
