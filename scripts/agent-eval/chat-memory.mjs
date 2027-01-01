// Offline replay. Uses the production SQLite read, prompt planner and history
// cursor. No model, network access, user database or cost/token estimation.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareContext } from '../../apps/hub/answer-context.ts';
import { openStore } from '../../apps/hub/store.ts';

const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-memory-replay-'));
const store = openStore(dir.path);
const chars = rows => rows.reduce((n,t) => n + t.question.length + t.answer.length, 0);
try {
  const { id } = store.capture({ url:'https://example.org',title:'Replay',markdown:'Local fixture' });
  const insert = store.db.prepare('INSERT INTO turns(id,source_id,session_id,question,answer,citations) VALUES (?,?,?,?,?,?)');
  for (const [count, length] of [[24,40], [80,1_800], [1_000,1_800]]) {
    const sessionId = store.createChatSession(id);
    const prior = Array.from({length:count}, (_, i) => ({
      question:'Discuss experiment ' + i,
      answer:'The measurement was taken in a controlled environment. '.repeat(40).slice(0,length),
    }));
    const back = Math.min(count, 47);
    prior[count - back] = {question:'Zephyr calibration interval',answer:'Every 23 ms'};
    store.db.exec('BEGIN');
    for (const t of prior) insert.run(randomUUID(),id,sessionId,t.question,t.answer,'[]');
    store.db.exec('COMMIT');
    const request = {id:randomUUID(),sessionId,includeDocument:false,question:'What was the Zephyr calibration interval?'};
    const totals = { load:0, plan:0, cursor:0 };
    const run = () => {
      const start = performance.now();
      const reading = store.readingForQuestion(id,request);
      const loaded = performance.now();
      const context = prepareContext(store,reading,request);
      const prepared = performance.now();
      store.conversationReader(id,sessionId,reading.turns);
      totals.load += loaded - start;
      totals.plan += prepared - loaded;
      totals.cursor += performance.now() - prepared;
      return context;
    };
    const {history,earlierExcerpts = []} = run();
    const visible = [...history,...earlierExcerpts];
    assert.ok(visible.some(t => t.answer === 'Every 23 ms'));
    const baseline = prior.slice(-6).map(t => ({question:t.question.slice(0,500),answer:t.answer.slice(0,1200)}));
    const times = [];
    for (let i = 0; i < 110; i++) {
      const start = performance.now();
      run();
      if (i >= 10) times.push(performance.now() - start);
    }
    times.sort((a,b) => a-b);
    console.log(JSON.stringify({count, length, back, recent:history.length, recalled:earlierExcerpts.length,
      baselineChars:chars(baseline), historyChars:chars(visible), p50ms:+times[49].toFixed(2),p95ms:+times[94].toFixed(2),
      averageMs:Object.fromEntries(Object.entries(totals).map(([k,v]) => [k,+(v/111).toFixed(2)]))}));
  }
} finally {
  store.db.close();
  dir.remove();
}
