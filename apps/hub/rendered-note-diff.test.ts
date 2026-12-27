import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNoteDocumentSlots,
  diffFormattedInline,
  diffMarkdownBlocks,
  parseMarkdownBlocks,
  summarizeNoteChanges,
} from '../../shared/rendered-note-diff.ts';
import type { NoteChange } from '../../shared/protocol.ts';

test('parseMarkdownBlocks recognizes headings, quotes, lists, tables, math, images and flow fences', () => {
  const md = [
    '# 缓存预热笔记',
    '',
    '核心结论：**预热缓存**可将延迟降至 80 ms。',
    '',
    '> 缓存命中率决定长尾延迟。',
    '',
    '- 第一条要点',
    '- [x] 已验证项',
    '',
    '| 阶段 | 延迟 |',
    '| --- | --- |',
    '| 冷启动 | 200 ms |',
    '| 预热后 | 80 ms |',
    '',
    '```reading-flow',
    '加载热点键',
    '填充内存池',
    '放开流量',
    '```',
    '',
    '$$T = T_0 \\cdot (1 - r)$$',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.deepEqual(
    blocks.map(b => b.kind),
    ['heading', 'paragraph', 'blockquote', 'list', 'table', 'code', 'math'],
  );
  assert.equal(blocks[3]!.kind === 'list' && blocks[3]!.items[1]!.checked, true);
  assert.equal(blocks[4]!.kind === 'table' && blocks[4]!.rows.length, 2);
  assert.equal(blocks[5]!.kind === 'code' && blocks[5]!.lang, 'reading-flow');
});

test('diffFormattedInline preserves bold, inline code, math and links without splitting markdown tokens', () => {
  const before = '预热缓存后，`p99` 延迟从 200 ms 降到 80 ms，公式 $T = 80$。';
  const after = '**预热缓存**后，平均 `p99` 延迟从 200 ms 降到 65 ms，公式 $T = 65$。';
  const { ops, similarity } = diffFormattedInline(before, after);

  assert.ok(similarity > 0.5);
  assert.ok(ops.some(op => op.kind === 'added' && op.tokens.some(t => t.kind === 'text' && t.text.includes('平均'))));
  assert.ok(ops.some(op => op.kind === 'removed' && op.tokens.some(t => t.kind === 'text' && t.text === '80')));
  assert.ok(ops.some(op => op.kind === 'added' && op.tokens.some(t => t.kind === 'text' && t.text === '65')));
  assert.ok(ops.some(op => op.kind === 'same' && op.tokens.some(t => t.kind === 'code' && t.text === 'p99')));
  assert.ok(ops.some(op => op.kind === 'removed' && op.tokens.some(t => t.kind === 'math' && t.expr === 'T = 80')));
  assert.ok(ops.some(op => op.kind === 'added' && op.tokens.some(t => t.kind === 'math' && t.expr === 'T = 65')));
  // Bold styling is preserved on the matching token instead of exposing raw "**"
  const boldToken = ops.flatMap(op => op.tokens).find(t => t.kind === 'text' && t.text.includes('预热缓存'));
  assert.equal(boldToken?.style?.bold, true);
  assert.ok(!ops.flatMap(op => op.tokens).some(t => t.kind === 'text' && t.text.includes('**')));
});

test('diffMarkdownBlocks aligns list items and table rows granularly and falls back on full rewrites', () => {
  const before = [
    '## 关键发现',
    '',
    '- 保留项一',
    '- 延迟从 200 ms 降到 80 ms',
    '- 待删条目',
    '',
    '| 方案 | 耗时 |',
    '| --- | --- |',
    '| A | 200 ms |',
    '| B | 80 ms |',
  ].join('\n');
  const after = [
    '## 关键发现',
    '',
    '- 保留项一',
    '- 延迟从 200 ms 降到 65 ms',
    '- 新增批注项',
    '',
    '| 方案 | 耗时 |',
    '| --- | --- |',
    '| A | 200 ms |',
    '| B | 65 ms |',
    '| C | 50 ms |',
  ].join('\n');

  const diffs = diffMarkdownBlocks(before, after);
  assert.equal(diffs[0]!.kind, 'same');
  assert.equal(diffs[1]!.kind, 'modified-list');
  if (diffs[1]!.kind === 'modified-list') {
    assert.deepEqual(
      diffs[1]!.items.map(item => item.kind),
      ['same', 'modified', 'removed', 'added'],
    );
  }
  assert.equal(diffs[2]!.kind, 'modified-table');
  if (diffs[2]!.kind === 'modified-table') {
    assert.deepEqual(diffs[2]!.rows.map(row => row.kind), ['same', 'modified', 'added']);
  }

  // Heavily rewritten paragraphs should render as clean removed + added blocks instead of noisy fragments
  const rewrite = diffMarkdownBlocks(
    '最初我们以为问题主要来自磁盘随机读取造成的 IO 阻塞与排队等待。',
    '重新采样后发现真正的瓶颈在反序列化阶段反复分配临时缓冲区触发 GC。',
  );
  assert.deepEqual(rewrite.map(d => d.kind), ['removed', 'added']);
});

test('a renamed title remains above removed sections in a full note comparison', () => {
  const before = '# 原始标题\n\n## 第一章\n\n这一段已过时。\n\n## 第二章';
  const after = '# CS336 Learning\n\n## 第二章';
  const changes = diffMarkdownBlocks(before, after);
  assert.deepEqual(changes.map(entry => 'block' in entry ? entry.block.raw : entry.kind),
    ['# 原始标题', '# CS336 Learning', '## 第一章', '这一段已过时。', '## 第二章']);
});

test('buildNoteDocumentSlots assembles full finished article order with untouched, inserted, revised and removed sections', () => {
  const current = [
    '# 检索优化笔记',
    '',
    '开篇核心判断。',
    '',
    '## 一、背景',
    '保留这段原文。',
    '',
    '## 二、旧方法',
    '旧方法说明。',
    '',
    '## 三、结论',
    '原结论。',
  ].join('\n');

  const changes: NoteChange[] = [
    { heading: '一、新插入', before: '', after: '## 一、新插入\n补充批注内容。', insertBefore: '二、旧方法' },
    { heading: '二、旧方法', before: '## 二、旧方法\n旧方法说明。', after: '' },
    { heading: '三、结论', before: '## 三、结论\n原结论。', after: '## 三、结论\n结合新批注修订后的结论。' },
    { heading: '四、待验证问题', before: '', after: '## 四、待验证问题\n还有两个边界待测试。' },
  ];

  const slots = buildNoteDocumentSlots(current, changes);
  assert.deepEqual(
    slots.map(s => s.kind === 'unchanged' ? `keep:${s.heading}` : `change:${s.change.heading}`),
    [
      'keep:# 检索优化笔记',
      'keep:',
      'keep:一、背景',
      'change:一、新插入',
      'change:二、旧方法',
      'change:三、结论',
      'change:四、待验证问题',
    ],
  );
  assert.deepEqual(summarizeNoteChanges(changes), { added: 2, revised: 1, removed: 1, total: 4 });
});

test('parseMarkdownBlocks preserves escaped pipes in table cells and supports H5/H6 headings', () => {
  const md = [
    '##### 五级标题',
    '',
    '###### 六级标题',
    '',
    '| 表达式 | 说明 |',
    '| --- | --- |',
    '| a \\| b | 按位或 |',
  ].join('\n');
  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0]?.kind, 'heading');
  assert.equal(blocks[0]?.kind === 'heading' && blocks[0].level, 5);
  assert.equal(blocks[1]?.kind, 'heading');
  assert.equal(blocks[1]?.kind === 'heading' && blocks[1].level, 6);
  assert.equal(blocks[2]?.kind, 'table');
  if (blocks[2]?.kind === 'table') {
    assert.deepEqual(blocks[2].rows, [['a | b', '按位或']]);
  }
});
