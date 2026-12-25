import {test} from 'node:test';
import assert from 'node:assert/strict';
import {restoreTabs, tabKey, tabSessionKey, workspaceTabs} from '../src/workspace-tabs.ts';

const note = tabKey('article', true);
const session = (values = {}) => restoreTabs({getItem: key => values[key] ?? null});
const open = (state, key) => workspaceTabs(state, {type:'open', key});
const close = (state, key, whole = false) => workspaceTabs(state, {type:'close', key, whole});

test('linked note and source open independently in either order and reuse one workspace', () => {
  for (const [first, second] of [['article',note],[note,'article']]) {
    const state = open(open(session(), first), second);
    assert.deepEqual(state.keys, [first, second]);
    assert.equal(state.selected, second);
    assert.deepEqual([...state.visited], [first,second]);
    assert.deepEqual(open(state, first).keys, state.keys);
    for (const key of state.keys) {
      const next = close(state, key);
      const keep = key === first ? second : first;
      assert.deepEqual(next.keys, [keep]);
      assert.equal(next.selected, keep);
      assert.deepEqual([...next.visited], [keep]);
      assert.deepEqual(close(next, keep), session());
    }
  }
});

test('deleting a note leaves its source, trashing the source closes both views', () => {
  const state = open(open(open(session(), note), 'other'), 'article');
  assert.deepEqual(close(state, 'article', true), open(session(), 'other'));
  assert.deepEqual(close(open(state, note), 'article', true), open(session(), 'other'));
  const removed = workspaceTabs(open(state, note), {type:'removeNote', id:'article'});
  assert.deepEqual(removed.keys, ['other','article']);
  assert.equal(removed.selected, 'article');
  const away = workspaceTabs(open(state, 'other'), {type:'removeNote', id:'article'});
  assert.equal(away.selected, 'other');
});

test('restore migrates note views, prunes missing sources, and keeps untouched tabs lazy', () => {
  const legacy = session({'pellucid-open-tabs':'["other","article","article"]',
    'pellucid-note-tabs':'["article"]','pellucid-last-source':'article'});
  assert.deepEqual(legacy.keys, ['other',note]);
  assert.deepEqual([...legacy.visited], [note]);
  const saved = open(legacy, 'article');
  const restored = session({[tabSessionKey]:JSON.stringify(saved)});
  assert.deepEqual(restored.keys, saved.keys);
  assert.equal(restored.selected, saved.selected);
  assert.deepEqual([...restored.visited], ['article']);
  const pruned = workspaceTabs(restored, {type:'restore',available:new Map([['other',{}]])});
  assert.deepEqual(pruned.keys, ['other']);
  assert.equal(pruned.selected, null);
  assert.equal(pruned.visited.size, 0);
  assert.deepEqual(session({[tabSessionKey]:'{'}), session());
});
