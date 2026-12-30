// QASPER v0.3 (Dasigi et al., NAACL 2021), CC BY 4.0.
// https://huggingface.co/datasets/allenai/qasper
// node scripts/agent-eval/qasper.mjs --qasper path/to/qasper-dev-v0.3.json [--root .] [--details]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const K = 5;
const normalize = text => (text ?? '').trim().replace(/\s+/gu, ' ');
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function readQasper(path) {
  return prepareQasper(JSON.parse(readFileSync(path, 'utf8')));
}

export function prepareQasper(raw) {
  const annotations = {mapped: 0, unanswerable: 0, missing: 0, visual: 0, unmapped: 0};
  const coverage = {papers: 0, scoredPapers: 0, scoredUnits: 0, questions: 0, scored: 0, annotations, excluded: {},
    alternatives: 0, mixedAnswerability: 0, overK: 0, emptyUnits: 0, duplicateUnits: 0};
  const ids = new Set();
  const papers = Object.entries(raw).map(([id, paper]) => {
    // The source has no PDF page breaks. Evidence is identified by text, including section names.
    // Build the complete candidate pool before reading any annotations.
    const units = [paper.title, paper.abstract, ...paper.full_text.flatMap(s => [s.section_name, ...s.paragraphs])];
    const texts = units.map(normalize).filter(Boolean);
    const pages = [...new Set(texts)];
    const index = new Map(pages.map((text, i) => [text, i + 1]));
    coverage.papers++;
    coverage.emptyUnits += units.length - texts.length;
    coverage.duplicateUnits += texts.length - pages.length;
    const queries = [];
    for (const {question_id, question, answers} of paper.qas) {
      assert.ok(question_id && !ids.has(question_id) && question.trim(), id);
      ids.add(question_id);
      coverage.questions++;
      const sets = new Map();
      const reasons = new Set();
      for (const {answer} of answers) {
        const evidence = answer.evidence.map(normalize);
        const refs = [...new Set(evidence.map(text => index.get(text)))].sort((a,b) => a-b);
        // Dropping only the visual or unmatched part would make an incomplete set count as complete.
        const reason = answer.unanswerable ? 'unanswerable' : !refs.length ? 'missing'
          : evidence.some(s => s.startsWith('FLOAT SELECTED')) ? 'visual'
          : refs.includes(undefined) ? 'unmapped' : 'mapped';
        annotations[reason]++;
        if (reason === 'mapped') sets.set(refs.join(','), refs);
        else reasons.add(reason);
      }
      if (!sets.size) {
        const key = [...reasons].sort().join('+') || 'noAnnotations';
        coverage.excluded[key] = (coverage.excluded[key] ?? 0) + 1;
        continue;
      }
      const relevant = [...sets.values()];
      const minimum = Math.min(...relevant.map(set => set.length));
      coverage.scored++;
      if (sets.size > 1) coverage.alternatives++;
      if (reasons.has('unanswerable')) coverage.mixedAnswerability++;
      if (minimum > K) coverage.overK++;
      queries.push({id: question_id, text: question.trim(), group: minimum > 1 ? 'multi' : 'single', relevant});
    }
    if (queries.length) {
      coverage.scoredPapers++;
      coverage.scoredUnits += pages.length;
    }
    return {id, pages, queries};
  });
  return {papers, coverage, fingerprint: hash(papers)};
}

// Match a reference as a whole. Each metric takes its own best reference, never the union.
// Multiple retrieved chunks of one paragraph spend rank slots but earn credit only once.
export function scoreQasper(result, relevant, k = K) {
  assert.ok(Number.isSafeInteger(k) && k > 0 && relevant.length && relevant.every(set => set.length));
  const ranked = result.slice(0, k);
  const best = {hit: 0, rr: 0, ndcg: 0, recall: 0, complete: 0};
  const discount = index => 1 / Math.log2(index + 2);
  for (const refs of relevant) {
    const ranks = refs.map(page => ranked.indexOf(page)).filter(index => index >= 0).sort((a,b) => a-b);
    if (!ranks.length) continue;
    const ideal = refs.slice(0, k).reduce((sum, _, i) => sum + discount(i), 0);
    best.hit = 1;
    best.rr = Math.max(best.rr, 1 / (1 + ranks[0]));
    best.ndcg = Math.max(best.ndcg, ranks.reduce((sum, i) => sum + discount(i), 0) / ideal);
    best.recall = Math.max(best.recall, ranks.length / refs.length);
    if (ranks.length === refs.length) best.complete = 1;
  }
  return best;
}

export function summarizeQasper(rows) {
  const stats = {n: rows.length};
  for (const key of ['hit', 'rr', 'ndcg', 'recall', 'complete']) {
    stats[key] = rows.length ? Number((rows.reduce((sum, row) => sum + row[key], 0) / rows.length).toFixed(5)) : null;
  }
  return stats;
}

export async function benchmarkQasper(path, root = '.', details = false, replay) {
  const load = file => import(pathToFileURL(resolve(root, file)).href);
  const {openStore} = await load('apps/hub/store.ts');
  const {searchDocumentPassages} = await load('apps/hub/ai.ts');
  const {PDF_INDEX_BATCH, MAX_PDF_INDEX_PAGES} = await load('shared/protocol.ts');
  const {papers, coverage, fingerprint} = readQasper(path);
  assert.ok(coverage.scored, 'No mapped text evidence');
  const rows = [];
  for (const paper of papers) {
    if (!paper.queries.length) continue;
    // Isolate FTS term statistics per paper so results cannot depend on paper processing order.
    const dir = mkdtempSync(join(tmpdir(), 'pellucid-qasper-'));
    let store;
    try {
      store = openStore(dir);
      const {pages} = paper;
      assert.ok(pages.length <= MAX_PDF_INDEX_PAGES && PDF_INDEX_BATCH > 0, paper.id);
      const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64'), title: 'QASPER'});
      const digest = hash(pages);
      for (let i = 0; i < pages.length; i += PDF_INDEX_BATCH) {
        store.savePdfPages(source.id, {versionId: source.versionId, digest, previousDigest: null,
          totalPages: pages.length, startPage: i + 1, pages: pages.slice(i, i + PDF_INDEX_BATCH)});
      }
      for (const {id, text, group, relevant} of paper.queries) {
        const start = performance.now();
        const hits = searchDocumentPassages(store, source, undefined, undefined, text);
        const ms = performance.now() - start;
        const result = hits.slice(0, K).map(({page, anchor}) => {
          assert.ok(pages[page - 1] && anchor?.exact && anchor.page === page, id);
          return page;
        });
        const chars = hits.slice(0,K).reduce((sum, hit) => sum + hit.text.length, 0);
        const row = {id, paper: paper.id, group, relevant, result, chars, ms, ...scoreQasper(result, relevant)};
        rows.push(row);
        if (replay) await replay(store, source, text, row);
      }
    } finally {
      store?.db.close();
      rmSync(dir, {recursive: true, force: true});
    }
  }
  const times = rows.map(row => row.ms).sort((a,b) => a-b);
  const percentile = p => Number(times[Math.ceil(p * times.length) - 1].toFixed(3));
  return {node: process.version, dataset: basename(path), fingerprint, k: K, coverage,
    passages: papers.reduce((sum, p) => sum + p.pages.length, 0), questions: rows.length,
    meanReturnedChars: Math.round(rows.reduce((sum,row) => sum + row.chars, 0) / rows.length),
    latencyMs: {p50: percentile(.5), p95: percentile(.95)}, ...paperScores(rows),
    ...(details ? {rows} : {})};
}

export function paperScores(rows) {
  const groups = Object.fromEntries(['single','multi'].map(group => [group, summarizeQasper(rows.filter(row => row.group === group))]));
  return {positive: summarizeQasper(rows), groups};
}

if (import.meta.main) {
  const {values} = parseArgs({options: {qasper: {type: 'string'}, root: {type: 'string'}, details: {type: 'boolean'}}});
  assert.ok(values.qasper, 'Specify --qasper path/to/qasper-dev-v0.3.json');
  console.log(JSON.stringify(await benchmarkQasper(values.qasper, values.root, values.details), null, 2));
}
