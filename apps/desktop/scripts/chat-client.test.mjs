import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverSelection } from '../../extension/lib/selection-delivery.ts';
import { chatModelOptions } from '../../../shared/chat-model.ts';
import { CLI_DEFAULT_MODEL_LABELS } from '../../../shared/protocol.ts';

test('a selection can wake a sleeping worker, but explicit errors are never resubmitted', async () => {
  let count = 0;
  await deliverSelection(async () => {
    if (++count === 1) throw Error('Could not establish connection. Receiving end does not exist.');
    return {ok:true, data:{}};
  });
  assert.equal(count, 2);
  count = 0;
  await assert.rejects(deliverSelection(async () => {
    count++;
    return {ok:false, message:'网页地址已变化'};
  }), /网页地址已变化/);
  assert.equal(count, 1);
  await assert.rejects(deliverSelection(async () => { throw Error('Extension context invalidated.'); }), /刷新网页/);
});

test('desktop and panel use model-specific reasoning levels without sending a CLI placeholder', () => {
  const model = CLI_DEFAULT_MODEL_LABELS['codex-cli'];
  const status = { aiProtocol:'codex-cli', aiModel:model, aiModelCapabilities:{reasoningEfforts:['high']},
    aiFavoriteModels:[{id:'other',capabilities:{reasoningEfforts:['low']}}] };
  assert.deepEqual(chatModelOptions(status, model, 'high'), {requestModel:'',requestEffort:'high',effortLevels:['high']});
  assert.deepEqual(chatModelOptions(status, 'other', 'high'), {requestModel:'other',requestEffort:'auto',effortLevels:['low']});
  assert.equal(chatModelOptions({aiProtocol:'openai'}, 'text-only', 'high').effortLevels, undefined);
});
