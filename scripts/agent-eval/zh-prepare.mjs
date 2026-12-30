// Public MTEB T2Retrieval dev, Apache-2.0 in the pinned dataset card.
// https://huggingface.co/datasets/mteb/T2Retrieval/tree/921dd3af6e78d1ae7ee0368aa8d7eaee02c8f08e
// Offline after the first download. Requires Python with pyarrow (tested on 16.1).
// node scripts/agent-eval/zh-prepare.mjs --download
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const {values} = parseArgs({options:{
  dir: {type:'string', default:'out/agent-eval/zh'},
  python: {type:'string', default:process.platform === 'win32' ? 'python' : 'python3'},
  download: {type:'boolean'}, help:{type:'boolean'},
}});
if (values.help) {
  console.log('node scripts/agent-eval/zh-prepare.mjs [--download] [--dir out/agent-eval/zh] [--python PATH]\n' +
    'Requires Python with pyarrow. --download fetches missing public T2Retrieval files (~159 MB).\n' +
    'Writes dev.json and test.json under --dir. Without --download all three files must exist under --dir/t2.');
  process.exit(0);
}

// Hash-sort queries once, independently of performance. The two subsets do
// not share a query or document ID. Each query sees its entire split pool.
execFileSync(values.python, ['-c', String.raw`
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen
import json
import os
import shutil
import subprocess
import sys
import pyarrow.parquet as pq

root = Path(sys.argv[1])
raw = root / 't2'
raw.mkdir(parents=True, exist_ok=True)
revision = '921dd3af6e78d1ae7ee0368aa8d7eaee02c8f08e'
checksums = {
    'queries': '186b4d0a13cc4d8339eccfc6d465d1b2d4d1f6572defa8d39f3c8da3b66b0210',
    'data': 'c4c6ffd715faf151e0832a26dfcf2d7ec1edc17d9620a9aa99e721cc2436d7d2',
    'corpus': '8f0400530c6ba664e580e2ae7bb5ed41a908b8abc17c3b3934f42cc65992ac1e',
}
def digest(file):
    h = sha256()
    with file.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()

def download(url, dest):
    if os.name == 'nt':
        # Honor Windows proxy settings, including automatic proxy selection.
        subprocess.run([shutil.which('pwsh') or 'powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; "
            "Invoke-WebRequest -UseBasicParsing -Uri $env:T2_URL -OutFile $env:T2_FILE -TimeoutSec 300"],
            env=dict(os.environ, T2_URL=url, T2_FILE=str(dest)), check=True)
    else:
        with urlopen(url, timeout=300) as response, dest.open('wb') as stream:
            shutil.copyfileobj(response, stream)

for part, checksum in checksums.items():
    file = raw / (part + '.parquet')
    if not file.exists() and sys.argv[2] == 'download':
        tmp = file.with_suffix('.part')
        download(f'https://huggingface.co/datasets/mteb/T2Retrieval/resolve/{revision}/{part}/dev-00000-of-00001.parquet', tmp)
        if digest(tmp) != checksum:
            raise ValueError(f'Unexpected contents of {tmp}')
        tmp.replace(file)
    if not file.exists():
        raise FileNotFoundError(f'{file} missing. Run zh-prepare.mjs --download')
    if digest(file) != checksum:
        raise ValueError(f'Unexpected contents of {file}')

def key(value):
    return sha256(value.encode('utf-8')).digest()

labels = defaultdict(set)
for row in pq.read_table(raw / 'data.parquet').to_pylist():
    if row['score'] != 1:
        raise ValueError('Expected binary positives')
    labels[row['query-id']].add(row['corpus-id'])
topics = pq.read_table(raw / 'queries.parquet').to_pylist()
topics.sort(key=lambda row: key(row['text']))
splits, used, offset = {}, set(), 0
for name, count in [('dev', 256), ('test', 1024)]:
    questions, ids = [], set()
    while len(questions) < count:
        topic = topics[offset]
        offset += 1
        qid = topic['_id']
        if not labels[qid] or used.intersection(labels[qid]):
            continue
        questions.append(dict(id=qid, group=name, text=topic['text'], relevant=sorted(labels[qid])))
        ids.update(labels[qid])
    splits[name] = (questions, sorted(ids, key=key))
    used.update(ids)

docs = {}
for batch in pq.ParquetFile(raw / 'corpus.parquet').iter_batches(batch_size=2048):
    for row in batch.to_pylist():
        pid = row['_id']
        if pid in used:
            docs[pid] = dict(id=pid, title=row['title'] or '', text=row['text'])
for name, (questions, ids) in splits.items():
    contents = dict(passages=[docs[pid] for pid in ids], queries=questions)
    file = root / (name + '.json')
    file.write_bytes(json.dumps(contents, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    print(name, len(questions), 'questions,', len(ids), 'passages, sha256', digest(file))
`, resolve(values.dir), values.download ? 'download' : 'local'], {stdio:'inherit'});
