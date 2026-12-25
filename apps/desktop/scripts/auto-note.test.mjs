import test from 'node:test';
import assert from 'node:assert/strict';
import { canPrepare, NOTE_IDLE_MS, watchNoteIdle } from '../../../shared/use-auto-note.ts';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  return {
    async advance(ms) { t.mock.timers.tick(ms); await Promise.resolve(); },
    hide(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); },
  };
}

test('idle note eligibility requires current server consent and new materials', () => {
  const ready = { autoPrepare: true, autoAfter: 0, materials: [{}], preparedKey: 'old', basisKey: 'new' };
  assert.ok(canPrepare(ready));
  for (const patch of [{autoPrepare:false}, {autoAfter:undefined}, {materials:[]}, {proposal:{}}, {preparedKey:'new'}]) {
    assert.equal(canPrepare({ ...ready, ...patch }), false);
  }
});

test('idle note waits for actual inactivity, pauses while hidden and cancels queued work', async t => {
  const { advance, hide } = setup(t);
  let started = 0;
  const stop = watchNoteIdle(0, async () => true, () => { started++; });
  await advance(NOTE_IDLE_MS - 1);
  window.dispatchEvent(new Event('scroll'));
  await advance(10);
  assert.equal(started, 0);
  hide(true);
  await advance(NOTE_IDLE_MS * 3);
  hide(false);
  await advance(NOTE_IDLE_MS - 1);
  window.dispatchEvent(new Event('input'));
  await advance(NOTE_IDLE_MS - 1);
  assert.equal(started, 0);
  await advance(1);
  assert.equal(started, 1);
  stop();
  const cancel = watchNoteIdle(0, async () => true, () => { started++; });
  cancel();
  await advance(NOTE_IDLE_MS);
  assert.equal(started, 1);
});

test('idle note checks cooldown, retries local preflight only once and respects a closed panel', async t => {
  const { advance } = setup(t);
  let checks = 0, runs = 0;
  const stop = watchNoteIdle(Date.now() + 180000, async () => {
    if (++checks === 1) return false;
    throw Error('hub unavailable');
  }, () => { runs++; });
  await advance(179999);
  assert.equal(checks, 0);
  await advance(1);
  await advance(NOTE_IDLE_MS);
  await advance(90000);
  await advance(180000);
  assert.equal(checks, 3);
  assert.equal(runs, 0);
  stop();
});

test('idle note discards preflight if the reader resumes typing or switches away', async t => {
  const { advance } = setup(t);
  let finish, runs = 0;
  const stop = watchNoteIdle(0, () => new Promise(resolve => { finish = resolve; }), () => { runs++; });
  await advance(NOTE_IDLE_MS);
  await advance(10);
  window.dispatchEvent(new Event('keydown'));
  finish(true);
  await advance(1);
  assert.equal(runs, 0);
  await advance(NOTE_IDLE_MS);
  stop();
  finish(true);
  await advance(1);
  assert.equal(runs, 0);
});
