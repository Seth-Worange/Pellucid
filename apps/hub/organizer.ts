import { citationChars, metadataChars } from './context-budget.ts';
import { MAX_CHAT_IMAGES } from '../../shared/chat-attachments.ts';
import { mapOutsideFences } from '../../shared/markdown-utils.ts';
import { preserveTableLayouts } from '../../shared/note-table.ts';
import { cleanGeneratedNote, mergeNoteChanges, noteChanges, noteSectionHeadings, noteSections, splitNoteTitle } from '../../shared/note-sections.ts';
import type { AnswerChunk } from './agent-loop.ts';
import { prepareContext } from './answer-context.ts';
import { readDocumentPageRange } from './document-search.ts';
import { trimToSentenceEnd } from './evidence-text.ts';
import { noteDialogue } from './note-dialogue.ts';
import { isStandaloneNote, MAX_NOTE_CHARS, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE } from '../../shared/protocol.ts';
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

function excerptMatchesAnswer(answer: string, excerpt: string): boolean {
  if (!excerpt.trim()) return false;
  if (answer.includes(excerpt)) return true;

  // A browser selection can omit Markdown syntax. Match one contiguous passage,
  // keeping words, case, signs, numbers and LaTeX commands in their original order.
  const stripMarkup = (text: string) => text
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^`{3,}[^\n]*$|^~{3,}[^\n]*$/gm, '')
    .replace(/\[[EW]\d+\]/g, '')
    .replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '$1$2')
    .replace(/(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, '$1');
  // Keep literal operators and signs inside math and code, including a*b*c.
  const plain = answer.split(/(```[^\n]*\n[\s\S]*?\n```|`[^`\n]+`|\$\$[^$]+\$\$|\$[^$\n]+\$)/g)
    .map((part, index) => {
      if (index % 2 === 0) return stripMarkup(part);
      if (part.startsWith('```')) return part.slice(part.indexOf('\n') + 1, -3);
      return part.startsWith('$$') ? part.slice(2, -2) : part.slice(1, -1);
    }).join('');
  const normalize = (value: string) => value.normalize('NFC')
    .replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const selected = normalize(excerpt);
  return !!selected && normalize(plain).includes(selected);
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
    if (input.excerpt && !excerptMatchesAnswer(turn.answer, input.excerpt)) throw new HttpError(400, '选中的文字不在当前回答中');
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
  if (citations.reduce((length, item) => length + citationChars(item), 0) > maxChars) {
    throw new HttpError(400, selection.locale === 'en'
      ? 'Select fewer materials or choose a model with a larger context window.'
      : '请减少所选素材，或换用上下文窗口更大的模型');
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

// Local scheduling metadata is deliberately separate from synchronized notes.
const AUTO_COOLDOWN = 3 * 60_000;
function inputFingerprints(reading: Reading, basis: ReadingOrganizer) {
  return [hash(JSON.stringify([reading.source.versionId, basis.purpose])),
    ...basis.materials.filter(item => !item.dialogue?.adjacent).map(item => item.dialogue ? item.id : hash(JSON.stringify(item)))];
}

export function readingNoteBasis(store: Store, reading: Reading): ReadingOrganizer {
  const organizer = readOrganizer(store, reading.source.id);
  const materials: ReadingMaterial[] = reading.annotations.map(a => ({
    id: hash(a.id), automatic: true, kind: a.anchor.imageAsset ? 'image' : 'annotation', text: a.anchor.exact,
    comment: a.comment, citation: { id: '', versionId: a.versionId, kind: 'annotation', title: reading.source.title, anchor: a.anchor, text: a.anchor.exact },
  }));
  for (const item of reading.insights) {
    materials.push({ id: hash(item.id), automatic: true, kind: 'answer', text: item.text,
      references: item.provenance?.citations ?? item.answerSnapshot?.citations, comment: item.answerSnapshot?.question });
  }
  for (const saved of organizer.materials) {
    const anchor = saved.citation?.anchor;
    if (materials.some(item => anchor
      ? item.citation?.versionId === saved.citation?.versionId && JSON.stringify(item.citation?.anchor) === JSON.stringify(anchor)
      : item.kind === saved.kind && item.text === saved.text)) continue;
    materials.push(saved);
  }
  if (!isStandaloneNote(reading.source)) materials.push(...noteDialogue(reading, organizer.purpose, materials));
  const row = store.db.prepare("SELECT note_citations, excluded, prepared_key, json_extract(last_apply, '$.revision') AS undo_revision FROM reading_organizers WHERE source_id = ?").get(reading.source.id);
  const excluded: string[] = JSON.parse(String(row?.excluded ?? '[]'));
  const basisKey = hash(JSON.stringify([reading.source.versionId, organizer.purpose, materials]));
  const preference = store.db.prepare('SELECT * FROM source_note_preferences WHERE source_id = ?').get(reading.source.id);
  const basis: ReadingOrganizer = { ...organizer, materials, undoRevision: row?.undo_revision === reading.noteRevision ? reading.noteRevision : undefined,
    excluded, basisKey, preparedKey: String(row?.prepared_key ?? ''), autoPrepare: !!preference?.auto_prepare && !isStandaloneNote(reading.source),
    citations: JSON.parse(String(row?.note_citations ?? '[]')) };
  if (basis.autoPrepare && !basis.proposal && materials.length && basisKey !== basis.preparedKey && basisKey !== preference?.attempt_key) {
    const prior = new Set<string>(JSON.parse(String(preference?.prepared_inputs ?? '[]')));
    // Deleting an excerpt alone should not trigger a rewrite.
    if (!prior.size || inputFingerprints(reading, basis).some(key => !prior.has(key))) {
      basis.autoAfter = Number(preference?.last_attempt ?? 0) + AUTO_COOLDOWN;
    }
  }
  return basis;
}

export function claimAutoNote(store: Store, reading: Reading, input: Question) {
  const basis = readingNoteBasis(store, reading);
  const options = input.organizer!;
  const now = Date.now();
  if (options.autoBasisKey !== basis.basisKey || options.baseRevision !== reading.noteRevision ||
      options.wholePdf || options.excludeMaterials?.length || basis.autoAfter === undefined || now < basis.autoAfter) {
    throw new HttpError(409, '整理条件已改变，已跳过本次自动整理');
  }
  // Claimed synchronously before starting the model. An interrupted stream may already have been billed.
  store.db.prepare('UPDATE source_note_preferences SET last_attempt = ?, attempt_key = ? WHERE source_id = ?')
    .run(now, basis.basisKey!, reading.source.id);
}

// A proposed change replaces a whole section. Never show the model half a
// section as though that were its entire prior contents.
function previousNoteForContext(note: string, limit: number) {
  if (note.length <= limit) return note;
  const { prefix, content } = splitNoteTitle(note);
  if (prefix.length > limit) return '';
  const firstOmitted = noteSections(content).find(section => prefix.length + section.start + section.text.length > limit);
  return note.slice(0, Math.min(limit, prefix.length + (firstOmitted?.start ?? content.length))).replace(/[\r\n]+$/, '');
}

export function readingNoteContext(store: Store, reading: Reading, input: Question, maxChars: number, modelAcceptsImages = true) {
  const basis = readingNoteBasis(store, reading);
  const excluded = new Set(input.organizer?.excludeMaterials);
  const chosen = basis.materials.filter(item => !excluded.has(item.id));
  const previousNote = previousNoteForContext(reading.note ?? '', Math.floor(maxChars / 4));
  const budget = maxChars - previousNote.length;
  const explicit = chosen.filter(item => !item.dialogue);
  const dialogue = chosen.filter(item => item.dialogue);
  // The question itself may only say "this chart". Search with the cited
  // caption or passage, never with claims inferred by a previous model.
  const topics = dialogue.filter(item => !item.dialogue?.adjacent).slice(-3).reverse()
    .flatMap(item => [item.comment, ...(item.references ?? []).map(ref => ref.text.slice(0, 80))]);
  const goal = [basis.purpose, input.question, ...explicit.slice(-4).map(item => item.text.slice(0, 120)), ...topics].filter(Boolean).join(' ');
  const document = prepareContext(store, { ...reading, annotations: [], insights: [], turns: [] }, { ...input, question: goal }, budget);
  const citations: Citation[] = [];
  const prior = basis.citations ?? [];
  const key = ({ id: _id, ...rest }: Citation) => JSON.stringify(rest);
  const known = new Map(prior.map(c => [key(c), c.id]));
  const included = new Set<string>();
  let next = Math.max(0, ...prior.map(c => Number(c.id.slice(1)) || 0));
  function add(c: Citation, related?: string[]) {
    const identity = key(c);
    const id = known.get(identity) ?? 'E' + (++next);
    known.set(identity, id);
    related?.push(id);
    if (included.has(id)) return 0;
    included.add(id);
    citations.push({ ...c, id });
    return citationChars(c);
  }
  const dialogueBudget = dialogue.length ? Math.min(3600, Math.floor(budget * (explicit.length ? 0.18 : 0.3))) : 0;
  let remaining = Math.floor(budget * 0.55) - dialogueBudget;
  const perItem = Math.max(90, Math.min(1800, Math.floor(remaining / Math.max(1, explicit.length))));
  for (const item of [...explicit].reverse()) {
    if (remaining <= 0) break;
    const available = remaining - metadataChars(item.citation);
    if (available <= 0) continue;
    const text = [item.comment && (item.kind === 'answer' ? '提问：' : '用户原话：') + item.comment,
      (item.citation?.anchor?.chat?.part === 'answer' ? '聊天中标注的 AI 回答：' : item.citation?.anchor?.chat?.part === 'question' ? '聊天中标注的用户提问：' : item.kind === 'thought' ? '用户原话：' : item.kind === 'answer' ? '已收录的回答：' : '') + item.text].filter(Boolean).join('\n').slice(0, Math.min(available, perItem));
    remaining -= add({ ...(item.citation ?? { kind: 'insight', versionId: reading.source.versionId }), id: '', text });
    if (item.kind === 'answer') {
      for (const ref of item.references?.slice(0, 3) ?? []) {
        if (remaining < 80) break;
        const available = remaining - metadataChars(ref);
        if (available <= 0) continue;
        remaining -= add({ ...ref, text: ref.text.slice(0, Math.min(available, 280)) });
      }
    }
  }
  const explicitImages = citations.flatMap(c => c.anchor?.imageAsset ?? []);
  const recentImages = [...dialogue].reverse().flatMap(item => item.references?.flatMap(c => c.anchor?.imageAsset ?? []) ?? []);
  const allowedImages = new Set(explicitImages);
  for (const asset of recentImages) {
    if (allowedImages.size >= MAX_CHAT_IMAGES) break;
    if (store.hasAsset(asset)) allowedImages.add(asset);
  }
  for (const item of dialogue) {
    const limit = Math.floor(dialogueBudget / dialogue.length);
    const refs = item.references?.filter(c => !c.anchor?.imageAsset || allowedImages.has(c.anchor.imageAsset)) ?? [];
    const related: string[] = [];
    let evidenceChars = 0;
    for (const [index, ref] of refs.entries()) {
      const share = Math.floor((limit * 0.5 - evidenceChars) / (refs.length - index));
      const available = share - metadataChars(ref);
      if (available <= 0) continue;
      const text = trimToSentenceEnd(ref.text, available);
      if (text) evidenceChars += add({ ...ref, text }, related);
    }
    if (item.references?.length && !related.length) continue;
    const prompt = trimToSentenceEnd(item.comment!, Math.floor(limit * 0.3));
    const origin = related.length ? '（原文 ' + related.join('、') + '）' : '';
    const lead = '候选对话 ' + item.dialogue!.group + (item.dialogue!.adjacent ? '（相邻上下文）' : '') + origin + ' · 提问 ' + prompt + '\nAI 解释（待核对）';
    const answerChars = limit - lead.length - evidenceChars;
    if (answerChars <= 0) continue;
    add({ id: '', kind: 'insight', versionId: reading.source.versionId,
      text: lead + trimToSentenceEnd(item.text, answerChars) });
  }
  remaining = budget - citations.reduce((sum, item) => sum + citationChars(item), 0);
  const pdf = reading.source.kind === 'pdf' ? store.pdfIndex(reading.source.versionId) : undefined;
  const documentCitations = [...document.citations];
  if (pdf && pdf.indexedPages > 60 && !input.organizer?.wholePdf) {
    const samples = [1, Math.ceil(pdf.totalPages / 3), Math.ceil(pdf.totalPages * 2 / 3), pdf.totalPages];
    const overview = samples.flatMap(page => readDocumentPageRange(store, reading.source, undefined, undefined, page).slice(0, 1))
      .map(({ text, anchor }): Citation => ({ id: '', text: trimToSentenceEnd(text, 440), anchor, kind: 'document', versionId: pdf.versionId }));
    documentCitations.unshift(...overview);
  }
  for (const c of documentCitations) {
    if (remaining <= 0) break;
    if (c.text.trim() === WEB_LIVE_ARCHIVE || c.text.trim() === PDF_PENDING_ARCHIVE) continue;
    const available = remaining - metadataChars(c);
    if (available <= 0) continue;
    const text = c.text.slice(0, available);
    const asset = /!\[[^\]\n]*\]\(assets\/([a-f0-9]{64}\.(?:png|jpg|webp))(?: "(?:width=\d{1,3}%)?(?: ?align=(?:left|center|right))?")?\)/.exec(text)?.[1];
    remaining -= add({ ...c, text, ...(asset && c.anchor && store.hasAsset(asset) ? { anchor: { ...c.anchor, imageAsset: asset } } : {}) });
  }
  const imageAssets = modelAcceptsImages && input.includeImages !== false
    ? [...new Set(citations.flatMap(c => c.anchor?.imageAsset ?? []))].slice(0, MAX_CHAT_IMAGES) : [];
  if (!citations.length) throw new HttpError(400, '还没有可整理的正文，请先保存网页正文或添加批注');
  const context = { ...document, previousNote, basisKey: basis.basisKey, citations, imageAssets };
  return { ...context, hash: hash(JSON.stringify([context, input.organizer])) };
}

function ownedSections(store: Store, sourceId: string): string[] {
  const row = store.db.prepare('SELECT owned_sections FROM reading_organizers WHERE source_id = ?').get(sourceId);
  return JSON.parse(String(row?.owned_sections ?? '[]'));
}

export function saveNoteUpdate(store: Store, reading: Reading, input: Question, context: ContextPreview, generated: string) {
  if (store.source(reading.source.id).versionId !== reading.source.versionId) throw new HttpError(409, '原文已更新，请重新生成笔记');
  const automatic = !!input.organizer?.autoBasisKey;
  const currentReading = store.reading(reading.source.id);
  const basis = readingNoteBasis(store, currentReading);
  if (automatic && (!basis.autoPrepare || basis.proposal || currentReading.noteRevision !== input.organizer!.baseRevision ||
    basis.basisKey !== context.basisKey)) throw new HttpError(409, '笔记或依据已改变，已放弃本次自动整理');
  const original = splitNoteTitle(generated.trim());
  const known = new Set(context.citations.map(c => c.id));
  function cleanSection(text: string, ids?: Set<string>) {
    const cleaned = cleanGeneratedNote(text, id => { if (known.has(id)) ids?.add(id); });
    if (!cleaned.includes('{{image:')) return cleaned;
    return mapOutsideFences(cleaned, prose => prose.replace(/^\{\{image:(E\d+)\}\}[ \t]*$/gm, (_, id: string) => {
      const asset = context.citations.find(c => c.id === id)?.anchor?.imageAsset;
      if (!asset || !context.imageAssets.includes(asset)) return '';
      ids?.add(id);
      return '![阅读配图](assets/' + asset + ')';
    }));
  }
  const evidenceByHeading = new Map(noteSections(noteSectionHeadings(original.content)).map(section => {
    const ids = new Set<string>();
    const heading = cleanGeneratedNote(section.heading);
    cleanSection(section.text, ids);
    return [heading, [...ids]];
  }));
  const draft = cleanSection(generated.trim());
  const current = splitNoteTitle(reading.note ?? '');
  const next = splitNoteTitle(draft);
  const pendingTitle = !current.title && basis.proposal?.noteTitle;
  const keepUntitled = automatic && !current.title && !!current.content.trim();
  const noteTitle = current.title || pendingTitle || next.title || reading.source.title.replace(/\s+/g, ' ').trim() || '阅读笔记';
  const content = preserveTableLayouts(current.content, noteSectionHeadings(next.content));
  let body = '# ' + noteTitle + '\n\n' + content;
  if (!next.content.trim() || body.length > MAX_NOTE_CHARS) throw new HttpError(400, '生成的笔记为空或超出长度限制');
  const owned = ownedSections(store, reading.source.id);
  const complete = context.previousNote === (reading.note ?? '');
  const visible = complete ? undefined : new Set(noteSections(splitNoteTitle(context.previousNote ?? '').content).map(section => section.text));
  const changes = noteChanges(current.content, content, owned, complete)
    .filter(change => !visible || !change.before || visible.has(change.before))
    .filter(change => !automatic || (!change.protected && !!change.after))
    .map(change => ({ ...change, evidenceIds: change.after ? evidenceByHeading.get(change.heading) ?? [] : [] }));
  if (automatic || !complete) {
    const preview = mergeNoteChanges(current.content, changes, owned);
    body = keepUntitled ? preview.body : (current.prefix || '# ' + noteTitle + '\n\n') + preview.body;
    if (body.length > MAX_NOTE_CHARS) throw new HttpError(400, '更新后笔记将超过长度限制');
  }
  if (!current.title && !keepUntitled && (!automatic || changes.length)) changes.unshift({ heading: '# ' + noteTitle, before: '', after: '# ' + noteTitle, isTitle: true, evidenceIds: [] });
  const used = new Set(changes.flatMap(change => change.evidenceIds ?? []));
  const proposal = { id: input.id, baseRevision: input.organizer!.baseRevision, body, noteTitle: keepUntitled ? undefined : noteTitle, changes,
    citations: context.citations.filter(c => used.has(c.id)) };
  store.db.prepare(`INSERT INTO reading_organizers (source_id, proposal, prepared_key) VALUES (?, ?, ?)
    ON CONFLICT(source_id) DO UPDATE SET proposal = excluded.proposal, prepared_key = excluded.prepared_key`)
    .run(reading.source.id, automatic && !changes.length ? null : JSON.stringify(proposal), context.basisKey ?? null);
  if (basis.autoPrepare && context.basisKey === basis.basisKey) {
    store.db.prepare('UPDATE source_note_preferences SET prepared_inputs = ?, last_attempt = ? WHERE source_id = ?')
      .run(JSON.stringify(inputFingerprints(currentReading, basis)), Date.now(), reading.source.id);
  }
  return proposal;
}

// Buffer only the bounded note draft. One retry can fix a structural failure without publishing a partial version.
export async function* draftReadingNote(run: (retry: boolean) => AsyncIterable<AnswerChunk>, signal: AbortSignal, allowRetry = true): AsyncIterable<AnswerChunk> {
  for (let attempt = 0; attempt < (allowRetry ? 2 : 1); attempt++) {
    let draft = '';
    for await (const chunk of run(attempt > 0)) {
      signal.throwIfAborted();
      if (typeof chunk !== 'string' && chunk.kind !== 'text') { yield chunk; continue; }
      draft += typeof chunk === 'string' ? chunk : chunk.text;
      if (draft.length > MAX_NOTE_CHARS) throw new HttpError(502, '笔记草稿超过长度限制，请缩小整理范围');
    }
    draft = draft.trim().replace(/^(`{3,}|~{3,})(?:markdown|md)[ \t]*\r?\n([\s\S]*?)\r?\n\1$/i, '$2').trim();
    const parts = noteSections(noteSectionHeadings(splitNoteTitle(draft).content));
    const headings = parts.map(part => part.heading);
    let fence = '';
    for (const match of draft.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/gm)) {
      const marker = match[1]!;
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !match[2]?.trim()) fence = '';
    }
    if (!fence && headings.length <= 40 && headings.length === new Set(headings).size
      && parts.some(part => part.text.split(/\r?\n/).some(line => line.trim() && !/^#{1,6}\s/.test(line.trim())))) {
      yield draft;
      return;
    }
    if (allowRetry && !attempt) yield { kind: 'status', text: '正在修复笔记草稿格式…' };
  }
  throw new HttpError(502, '模型未生成可用的笔记正文，请重试');
}
