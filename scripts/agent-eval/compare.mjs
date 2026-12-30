import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const {positionals,values:{group}} = parseArgs({allowPositionals:true,options:{group:{type:'string'}}});
const reports = positionals.map(file => {
  const bytes = readFileSync(file);
  // Windows PowerShell 5 redirects native output as UTF-16LE.
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8';
  return JSON.parse(bytes.toString(encoding).replace(/^\uFEFF/,''));
});
assert.equal(reports.length, 2, 'Pass two reports generated with --details');
const [base, next] = reports;
assert.ok(base.fingerprint, 'Regenerate both reports using the same evaluation script');
for (const key of ['dataset','fingerprint','k','passages','questions']) assert.equal(next[key],base[key],key);
assert.ok(base.rows?.length && next.rows?.length,'Missing --details');
for (const report of reports) {
  assert.equal(report.rows.length, report.questions);
  assert.equal(new Set(report.rows.map(row => row.id)).size, report.questions);
}
const after = new Map(next.rows.map(r => [r.id,r]));
assert.equal(after.size,base.rows.length);
assert.ok(base.rows.every(r => after.has(r.id) && r.group === after.get(r.id).group && r.paper === after.get(r.id).paper &&
  ('empty' in r) === ('empty' in after.get(r.id))));

// Pair by question, resample entire papers on QASPER. Keep the same
// per-question weighting even when different papers have different sizes.
const paired = base.rows.filter(r => !('empty' in r) && (group === undefined || r.group === group));
assert.ok(paired.length, 'No scored pairs in the requested group');
const clusters = [...Map.groupBy(paired.keys(), i => paired[i].paper ?? paired[i].id).values()];
function summary(key) {
  const diff = paired.map(r => after.get(r.id)[key] - r[key]);
  const totals = clusters.map(ids => ids.reduce((sum,i) => sum + diff[i], 0));
  const round = x => Number(x.toFixed(5));
  let seed = 2026;
  const samples = Array.from({length:5000}, () => {
    let sum = 0, count = 0;
    for (let j = 0; j < clusters.length; j++) {
      seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
      const index = Math.floor(seed / 2**32 * clusters.length);
      sum += totals[index];
      count += clusters[index].length;
    }
    return sum / count;
  }).sort((a,b) => a-b);
  const mean = get => round(paired.reduce((sum,row)=>sum+get(row)[key],0)/paired.length);
  return {before:mean(row=>row), after:mean(row=>after.get(row.id)),
    delta:round(diff.reduce((a,b)=>a+b,0)/diff.length), interval95:[round(samples[125]), round(samples[4874])],
    improved:diff.filter(d=>d>0).length, regressed:diff.filter(d=>d<0).length};
}
console.log(JSON.stringify({dataset:base.dataset, group, k:base.k, n:paired.length, clusters:clusters.length,
  ndcg:summary('ndcg'), recall:summary('recall'), complete:summary('complete')},null,2));
