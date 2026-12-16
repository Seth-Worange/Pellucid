import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bump, releaseNotes } from '../../../scripts/release.mjs';

test('release version increments one segment and stays compatible with Chrome', () => {
  assert.equal(bump('0.1.7', 'patch'), '0.1.8');
  assert.equal(bump('0.1.7', 'minor'), '0.2.0');
  assert.equal(bump('0.1.7', 'major'), '1.0.0');
  assert.throws(() => bump('1.0.65535', 'patch'));
  assert.throws(() => bump('1.0.0', 'preview'));
});

test('release notes prefer user-facing lines, deduplicate and omit maintenance changes', () => {
  assert.equal(releaseNotes(['feat(pdf): 调整字号', 'ci: test', 'fix: internal\n\nRelease-note: 改善更新体验\nRelease-note: 调整字号', 'fix: hidden\nRelease-note: -']),
    '## 更新内容\n\n- 调整字号\n- 改善更新体验');
  assert.throws(() => releaseNotes(['docs: example']));
});
