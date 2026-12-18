import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bump, releaseCommitArgs, releaseNotes } from '../../../scripts/release.mjs';

test('single-commit releases only amend one unpushed child of remote main', () => {
  const files = ['apps/desktop/package.json', 'apps/extension/package.json'];
  const args = (parents, refs = '') => releaseCommitArgs('v1.0.0', true, 'base', parents, refs);
  assert.deepEqual(args('base'), ['commit', '--amend', '--no-edit', '--', ...files]);
  assert.throws(() => args('older'));
  assert.throws(() => args('base other'));
  assert.throws(() => args('base', 'refs/remotes/origin/other'));
  assert.throws(() => args('base', 'refs/tags/v0.9.9'));
  assert.deepEqual(releaseCommitArgs('v1.0.0', false), ['commit', '-m', 'chore: release v1.0.0', '--', ...files]);
});

test('release version increments one segment and stays compatible with Chrome', () => {
  assert.equal(bump('0.1.7', 'patch'), '0.1.8');
  assert.equal(bump('0.1.7', 'minor'), '0.2.0');
  assert.equal(bump('0.1.7', 'major'), '1.0.0');
  assert.throws(() => bump('1.0.65535', 'patch'));
  assert.throws(() => bump('1.0.0', 'preview'));
});

test('release notes prefer user-facing lines, deduplicate and omit maintenance changes', () => {
  assert.equal(releaseNotes(['feat(pdf): 调整字号', 'ci: test', 'fix: internal\n\nRelease-note: 改善更新体验\nRelease-note: 调整字号', 'fix: hidden\nRelease-note: -']),
    "## What's new\n\n- 调整字号\n- 改善更新体验");
  assert.throws(() => releaseNotes(['docs: example']));
});

test('bilingual release notes preserve their order and reject missing translations', () => {
  const notes = '## English\n\n- Compare two papers.\n\n## 简体中文\n\n- 对照阅读两篇论文。';
  assert.equal(releaseNotes([], notes), notes);
  assert.throws(() => releaseNotes([], notes.split('## 简体中文')[0]));
  assert.throws(() => releaseNotes([], notes + '\n- 多余的条目'));
});
