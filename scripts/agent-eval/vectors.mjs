// Encode only public passages and queries. Gold evidence never enters the encoder.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { readSciFact } from './scifact.mjs';
import { readQasper } from './qasper.mjs';
import { render } from './fixture.mjs';
import { pdfSearchUnits } from '../../apps/hub/document-search.ts';
import { passageInput, queryInput } from '../../apps/hub/hybrid-retrieval.ts';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function vectorDataset(name, dir = 'out/agent-eval') {
  let data, groups;
  if (['qasper','qasper-test','pdf-dev','pdf-train','pdf-test'].includes(name)) {
    const split = name === 'qasper' ? 'dev' : name.split('-')[1];
    data = readQasper(join(dir, 'qasper/qasper-' + split + '-v0.3.json'));
    groups = data.papers.map(({pages, queries}) => ({
      docs: name.startsWith('pdf-') ? pdfSearchUnits(pages.map((text,i) => ({page:i+1, text}))).map(c=>c.text) : pages,
      queries,
    }));
  } else {
    if (name === 'scifact') data = readSciFact(join(dir, 'scifact'));
    else if (name === 'fixture') data = JSON.parse(readFileSync(new URL('corpus.json', import.meta.url)));
    else if (['zh-dev','zh-test'].includes(name)) data = JSON.parse(readFileSync(join(dir, 'zh', name.slice(3) + '.json')));
    else throw Error('Expected fixture, scifact, zh-dev, zh-test, qasper, qasper-test, pdf-dev, pdf-train or pdf-test');
    groups = [{docs: data.passages.map(render), queries: data.queries}];
  }
  const inputs = groups.flatMap(({docs, queries}) => [
    ...docs.map(passageInput), ...queries.map(q => queryInput(q.text)),
  ]);
  const base = join(dir, name);
  const serialize = () => JSON.stringify(inputs);
  function load() {
    const report = JSON.parse(readFileSync(base + '.meta.json'));
    assert.equal(report.inputHash, hash(serialize()), 'Re-encode inputs after changing queries or passages');
    const bytes = readFileSync(base + '.f32');
    assert.equal(report.vectorHash, hash(bytes));
    const width = report.dimensions;
    assert.equal(inputs.length * width * 4, bytes.length);
    const vectors = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    let i = 0;
    const take = () => vectors.subarray(i * width, ++i * width);
    return {report, batches: groups.map(({docs, queries}) => ({
      docs, queries, documents:docs.map(take), questions:queries.map(take),
    }))};
  }
  return {data, load, save() {
    mkdirSync(dir, {recursive:true});
    writeFileSync(base + '.json', serialize());
  }};
}

if (import.meta.main) {
  for (const name of process.argv.slice(2)) vectorDataset(name).save();
}
