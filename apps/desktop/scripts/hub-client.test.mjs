import assert from 'node:assert/strict';
import test from 'node:test';
import { api, hubUnavailable, readHub } from '../src/hub-client.ts';

const unavailable = () => Response.json({ message: 'busy', hubUnavailable: true }, { status: 502 });

test('startup snapshots recover from a transient local timeout', async t => {
  for (const path of ['/v1/status','/v1/settings','/v1/cloud/status','/v1/cloud/status?startup=local']) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? unavailable() : Response.json({ok:true}));
    assert.deepEqual(await api(path, 'test'), {ok:true});
    assert.equal(calls, 2);
    t.mock.restoreAll();
  }
});

test('a persistent timeout is bounded and never replays a write or login attempt', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => unavailable());
  await assert.rejects(api('/v1/settings', 'test'), hubUnavailable);
  assert.equal(request.mock.callCount(), 2);
  await assert.rejects(api('/v1/settings', 'test', {}, 'PUT'), hubUnavailable);
  await assert.rejects(api('/v1/cloud/action', 'test', {op:'login'}), hubUnavailable);
  await assert.rejects(readHub('/v1/cloud/status?startup=login', 'test'), hubUnavailable);
  assert.equal(request.mock.callCount(), 5);
});

test('access denials and caller cancellation never cause another snapshot request', async t => {
  const controller = new AbortController();
  const request = t.mock.method(globalThis, 'fetch', async () => {
    if (!request.mock.callCount()) return Response.json({message:'denied'}, {status:403});
    controller.abort();
    return unavailable();
  });
  await assert.rejects(readHub('/v1/cloud/status','test'), /denied/);
  await assert.rejects(readHub('/v1/settings','test',controller.signal));
  assert.equal(request.mock.callCount(), 2);
});
