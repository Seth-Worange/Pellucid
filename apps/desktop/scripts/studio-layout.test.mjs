import assert from 'node:assert/strict';
import test from 'node:test';
import { sections, splitSection, studioWidths, visibleSections } from '../src/studio-layout.ts';

test('dragging a note lets the reader use chat without replacing the source', () => {
  for (const current of sections) {
    const split = splitSection(current, 'note');
    assert.deepEqual(visibleSections(split, false, true), {
      section: 'questions', tabs: ['annotations', 'questions'], detached: 'note',
    });
    assert.deepEqual(visibleSections(split, true, true), {
      section: 'questions', tabs: ['annotations', 'questions'], detached: undefined,
    });
  }
});

test('dragging the other visible tab to the middle swaps the same two panes', () => {
  assert.deepEqual(splitSection('questions', 'questions', 'note'), { primary: 'note', pinned: 'questions' });
  assert.deepEqual(splitSection('note', 'note', 'annotations'), { primary: 'annotations', pinned: 'note' });
});

test('switching panes or temporarily narrowing never duplicates a tab or editor', () => {
  for (const primary of sections) for (const pinned of [undefined, ...sections]) {
    for (const center of [true, false]) for (const allow of [true, false]) {
      const { tabs, section, detached } = visibleSections({ primary, pinned }, center, allow);
      const expected = center ? ['annotations', 'questions'] : [...sections];
      assert.ok(tabs.includes(section));
      if (!allow) assert.equal(detached, undefined);
      assert.deepEqual([...tabs, ...(detached ? [detached] : [])].sort(), expected.sort());
    }
  }
});

test('split widths keep the reader and both workspaces usable after a resize', () => {
  for (const space of [700, 787, 788, 954, 1300, 2200]) {
    for (const total of [undefined, 370, 810, 2500]) for (const primary of [undefined, 60, 2000]) {
      const w = studioWidths(space, 420, 224, total, primary);
      assert.equal(w.canSplit, space >= 788);
      if (!w.canSplit) continue;
      assert.ok(space - w.total >= 340);
      assert.ok(w.main >= 224 && w.total - w.main >= 224);
      assert.ok(w.defaultPrimary >= 224 && w.total - w.defaultPrimary >= 224);
    }
  }
});
