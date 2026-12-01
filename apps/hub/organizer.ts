import { MAX_NOTE_CHARS } from '../../shared/protocol.ts';
import type { Anchor, Citation, ContextPreview, Question, Reading, ReadingMaterial, ReadingOrganizer } from '../../shared/protocol.ts';
import { hash, HttpError, type Store } from './store.ts';

export type MaterialInput =
  | { kind: 'selection'; anchor: Anchor }
  | { kind: 'annotation'; annotationId: string }
  | { kind: 'answer'; turnId: string; createdAt?: string; excerpt?: string }
  | { kind: 'thought'; text: string };

export function readOrganizer(store: Store, sourceId: string): ReadingOrganizer {
  store.source(sourceId);
  const row = store.db.prepare('SELECT purpose, proposal FROM reading_organizers WHERE source_id = ?').get(sourceId);
  const materials = store.db.prepare('SELECT snapshot FROM reading_materials WHERE source_id = ? ORDER BY rowid')
    .all(sourceId).map(item => JSON.parse(String(item.snapshot)) as ReadingMaterial);
  return { purpose: String(row?.purpose ?? ''), materials, ...(row?.proposal ? { proposal: JSON.parse(String(row.proposal)) } : {}) };
}

export function addReadingMaterial(store: Store, reading: Reading, input: MaterialInput): ReadingOrganizer {
  const sourceId = reading.source.id;
  const versionId = reading.source.versionId;
  let snapshot: Omit<ReadingMaterial, 'id'>;
  let upstreamId: string | undefined;
  if (input.kind === 'thought') {
    snapshot = { kind: 'thought', text: input.text };
  } else if (input.kind === 'answer') {
    const turn = reading.turns.find(item => item.id === input.turnId);
    if (!turn || (input.createdAt && turn.createdAt !== input.createdAt)) throw new HttpError(409, '回答版本已改变，请刷新后重试');
    if (input.excerpt && !turn.answer.includes(input.excerpt)) throw new HttpError(400, '选中的文字不在当前回答中');
    upstreamId = turn.id;
    snapshot = {
      kind: 'answer', text: input.excerpt ?? turn.answer, comment: turn.question, references: turn.citations,
      answerVersion: { turnId: turn.id, createdAt: turn.createdAt },
    };
  } else {
    const annotation = input.kind === 'annotation' ? reading.annotations.find(item => item.id === input.annotationId) : undefined;
    if (input.kind === 'annotation' && !annotation) throw new HttpError(404, '找不到这条批注');
    const anchor = input.kind === 'selection' ? input.anchor : annotation!.anchor;
    if (anchor.imageAsset && !store.hasAsset(anchor.imageAsset)) throw new HttpError(404, '找不到图片附件');
    upstreamId = annotation?.id;
    snapshot = {
      kind: anchor.imageAsset ? 'image' : annotation ? 'annotation' : 'excerpt',
      text: anchor.exact,
      ...(annotation?.comment ? { comment: annotation.comment } : {}),
      citation: { id: 'E1', kind: annotation ? 'annotation' : 'selection', versionId: annotation?.versionId ?? versionId,
        text: anchor.exact, title: reading.source.title, anchor },
    };
  }
  const id = hash(JSON.stringify([upstreamId, snapshot]));
  const current = readOrganizer(store, sourceId);
  if (current.materials.some(item => item.id === id)) return current;
  if (current.materials.length >= 100) throw new HttpError(400, '每份资料最多收录 100 项素材');
  store.db.prepare('INSERT INTO reading_materials (source_id, id, snapshot) VALUES (?, ?, ?)')
    .run(sourceId, id, JSON.stringify({ id, ...snapshot }));
  return readOrganizer(store, sourceId);
}

export function organizerContext(store: Store, reading: Reading, input: Question, maxChars: number) {
  const selection = input.organizer!;
  const organizer = readOrganizer(store, reading.source.id);
  const materials = selection.materialIds.map(id => organizer.materials.find(item => item.id === id));
  if (materials.some(item => !item)) throw new HttpError(409, '素材已改变，请重新选择');
  const chosen = materials.filter((item): item is ReadingMaterial => !!item);
  const citations: Citation[] = chosen.map((item, index) => ({
    ...(item.citation ?? { kind: 'insight', versionId: reading.source.versionId }),
    id: `E${index + 1}`,
    text: (item.kind === 'thought' ? '用户原话\n' : item.kind === 'answer' ? '已收录的 AI 回答\n' : '阅读素材\n')
      + item.text + (item.comment ? '\n' + (item.kind === 'answer' ? '提问：' : '用户原话：') + item.comment : ''),
  }));
  if (citations.reduce((length, item) => length + item.text.length, 0) > maxChars) {
    throw new HttpError(400, '所选素材超过模型上下文设置，请减少素材或调大上下文上限');
  }
  const imageAssets = [...new Set(chosen.flatMap(item => item.citation?.anchor?.imageAsset ?? []))];
  if (imageAssets.length > 4) throw new HttpError(400, '一次最多整理 4 张图片');
  const preview = { sourceId: reading.source.id, versionId: reading.source.versionId, title: reading.source.title,
    citations, history: [], imageAssets };
  const context: ContextPreview & { sourceId: string; versionId: string } = {
    ...preview, hash: hash(JSON.stringify([preview, input.question, selection, chosen])),
  };
  return { materials: chosen, context };
}

function quote(text: string) {
  return text.split(/\r?\n/).map(line => '> ' + line).join('\n');
}

function sourceLink(url: string, label: string) {
  try {
    const href = new URL(url);
    if (href.protocol === 'https:' || href.protocol === 'http:') return `[${label}](${href.href.replace(/[()]/g, ch => ch === '(' ? '%28' : '%29')})`;
  } catch { /* Local documents keep their title and page number. */ }
  return '';
}

export function saveOrganizerProposal(store: Store, reading: Reading, input: Question, materials: ReadingMaterial[], generated: string) {
  const label = (zh: string, en: string) => input.organizer?.locale === 'en' ? en : zh;
  const pageLabel = (page?: number) => page ? label(` · 第 ${page} 页`, ` · p. ${page}`) : '';
  const originLabel = label('打开原文', 'Open source');
  const sections = materials.map((item, index) => {
    const page = item.citation?.anchor?.page;
    const asset = item.citation?.anchor?.imageAsset;
    const link = item.citation && sourceLink(item.citation.anchor?.pageUrl || reading.source.url, originLabel);
    const refs = item.references?.map(citation => {
      const refLink = citation.url && sourceLink(citation.url, originLabel);
      return `- [${citation.id}] ${citation.title ?? reading.source.title}${pageLabel(citation.anchor?.page)}${refLink ? ` · ${refLink}` : ''}\n${quote(citation.text)}`;
    }) ?? [];
    const heading = item.kind === 'thought' ? label('我的想法', 'My thought')
      : item.kind === 'answer' ? label('已收录的 AI 回答', 'Collected AI reply') : reading.source.title.replace(/\r?\n/g, ' ');
    return [
      `### [E${index + 1}] ${heading}${pageLabel(page)}`,
      ...(link ? [link] : []),
      quote(item.text),
      ...(item.comment ? [`${item.kind === 'answer' ? label('提问', 'Question') : label('我的批注', 'My annotation')}\n\n${quote(item.comment)}`] : []),
      ...(asset ? [`![${label('阅读截图', 'Reading snapshot')}](assets/${asset})`] : []),
      ...refs,
    ].join('\n\n');
  });
  const body = [label('## AI 整理', '## AI analysis'), generated, label('## 素材与原话', '## Sources and original notes'), ...sections].join('\n\n');
  if (body.length > MAX_NOTE_CHARS) throw new HttpError(400, '候选稿超过整理稿长度上限');
  const proposal = { id: input.id, baseRevision: input.organizer!.baseRevision, body };
  store.db.prepare(`INSERT INTO reading_organizers (source_id, proposal) VALUES (?, ?)
    ON CONFLICT(source_id) DO UPDATE SET proposal = excluded.proposal`).run(reading.source.id, JSON.stringify(proposal));
  return proposal;
}
