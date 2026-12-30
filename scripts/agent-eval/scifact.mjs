import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function readSciFact(folder) {
  const lines = name => readFileSync(join(folder, name),'utf8').trim().split(/\r?\n/);
  const passages = lines('corpus.jsonl').map(line => {
    const {_id, title, text} = JSON.parse(line);
    return {id:String(_id),title,text};
  });
  const topics = new Map(lines('queries.jsonl').map(line => {
    const {_id,text} = JSON.parse(line);
    return [String(_id),text];
  }));
  const labels = new Map();
  for (const line of lines('qrels/test.tsv').slice(1)) {
    const [id, target, relevance] = line.split('\t');
    if (Number(relevance) <= 0) continue;
    if (!labels.has(id)) labels.set(id,[]);
    labels.get(id).push(target);
  }
  const queries = [...labels].map(([id,relevant]) => ({id, text:topics.get(id), relevant, group:'test'}));
  if (queries.length !== 300 || passages.length !== 5183) throw Error('Expected the BEIR SciFact test split');
  return { passages, queries };
}
