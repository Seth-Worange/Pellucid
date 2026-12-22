import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnnotationEdits } from '../../../shared/annotation-edits.ts';
import { findReaderMatches } from '../../../shared/text-anchor.ts';
import { reconcileChatProjects } from '../src/catalog.ts';

function textIndex(parts) {
  let text = '';
  const segments = parts.map(data => {
    const start = text.length;
    text += data;
    return { node: { data }, start, end: text.length };
  });
  return { text, segments };
}

function mockRanges(t) {
  const original = globalThis.document;
  globalThis.document = {
    createRange: () => ({
      setStart(node, offset) { this.start = [node.data, offset]; },
      setEnd(node, offset) { this.end = [node.data, offset]; },
    }),
  };
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
}

test('reader find keeps UTF-16 offsets, treats punctuation literally and crosses inline nodes', t => {
  mockRanges(t);
  const index = textIndex(['İ📚a[', 'B].', 'ABc', 'a[b].']);
  const matches = findReaderMatches(index, ' A[b]. ');
  assert.equal(matches.length, 2);
  assert.deepEqual(matches[0].start, ['İ📚a[', 3]);
  assert.deepEqual(matches[0].end, ['B].', 3]);
  assert.deepEqual(matches[1].start, ['a[b].', 0]);
  assert.deepEqual(findReaderMatches(index, '  '), []);
  assert.deepEqual(findReaderMatches(index, '.*'), []);
});

test('reader find caps results and avoids scanning from the first node per match', t => {
  mockRanges(t);
  const index = textIndex([...Array(10000).fill('x'), ...Array(250).fill('y')]);
  let lookups = 0;
  index.segments = new Proxy(index.segments, {
    get(target, key) {
      if (/^\d+$/.test(key)) lookups++;
      return target[key];
    },
  });
  assert.equal(findReaderMatches(index, 'Y').length, 200);
  assert.ok(lookups < 6400, String(lookups));
});

test('annotation refresh gate waits for all queued saves and retains failed drafts', async () => {
  const edits = createAnnotationEdits();
  const transitions = [];
  const unsubscribe = edits.subscribePending(() => transitions.push(edits.hasPending()));
  edits.edit('a', 'first');
  const first = edits.save('a', { comment: 'first' }, async () => {});
  edits.edit('a', 'second');
  const second = edits.save('a', { comment: 'second' }, async () => {});
  await Promise.all([first, second]);
  assert.deepEqual(transitions, [true, false]);
  edits.edit('b', 'unsaved');
  await assert.rejects(edits.save('b', { comment: 'unsaved' }, async () => { throw Error('offline'); }), /offline/);
  assert.equal(edits.draft('b'), 'unsaved');
  assert.deepEqual(transitions, [true, false, true]);
  edits.discard('b');
  assert.deepEqual(transitions, [true, false, true, false]);
  unsubscribe();
  edits.edit('c', 'new');
  assert.equal(transitions.length, 4);
});

test('chat catalog keeps stable documents while reflecting order, renames and removal', () => {
  const old = ['a', 'b'].map(sourceId => ({ sourceId, title: sourceId, conversations: [{ id: '1', title: 'old' }] }));
  assert.equal(reconcileChatProjects(old, structuredClone(old)), old);
  const next = structuredClone(old).reverse();
  next[0].conversations[0].title = 'new';
  const refreshed = reconcileChatProjects(old, next);
  assert.deepEqual(refreshed, next);
  assert.equal(refreshed[1], old[0]);
  assert.notEqual(refreshed[0], old[1]);
  assert.deepEqual(reconcileChatProjects(old, []), []);
});
