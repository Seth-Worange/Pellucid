import { stripTableLayouts } from '../../shared/note-table.ts';
import { reconcilePublishedNote, splitNoteTitle } from '../../shared/note-sections.ts';
import type { NoteVersion, NotionExportResult, NotionExportTarget, Source } from '../../shared/protocol.ts';
import { hash, HttpError, type Store } from './store.ts';
import { fetchWebImage } from './web-import.ts';

export interface NotionConfig {
  token: string;
  parentId: string;
  parentType?: 'page' | 'database';
  fetchImpl?: typeof fetch;
}

const NOTION_API = 'https://api.notion.com/v1';
const BLOCK_API_VERSION = '2022-06-28';
const MARKDOWN_API_VERSION = '2026-03-11';

interface ExportRecord {
  target_key: string;
  page_id: string;
  hash: string;
  remote_hash: string | null;
  pending_hash: string | null;
  pending_note: string | null;
  stage_hash: string | null;
  local_body: string | null;
  kept_edits: number;
}

interface NotionPage {
  id: string;
  url?: string;
  archived?: boolean;
  in_trash?: boolean;
  parent?: { page_id?: string; database_id?: string };
}

type NotionRichText = { plain_text?: string; text?: { content: string } };
type NotionDestination = NotionPage & {
  title?: NotionRichText[];
  properties?: Record<string, { type: string; title?: NotionRichText[] }>;
};
type ParentField = 'page_id' | 'database_id';

interface NotionMarkdown {
  markdown?: string;
  truncated?: boolean;
  warnings?: Array<{ message: string }>;
}

class NotionError extends HttpError {
  readonly upstreamStatus: number;
  readonly upstreamCode?: string;

  constructor(upstreamStatus: number, message: string, upstreamCode?: string) {
    super(upstreamStatus === 409 ? 409 : 502, message);
    this.upstreamStatus = upstreamStatus;
    this.upstreamCode = upstreamCode;
  }
}

function conflict(message: string): never {
  throw new HttpError(409, message + '，本地草稿已保留');
}

function closeMarkdownFence(markdown: string) {
  let fence = '';
  for (const line of markdown.split('\n')) {
    const match = /^ {0,3}(~{3,}|\x60{3,})(.*)$/.exec(line);
    if (!match) continue;
    const [, marker, rest] = match;
    if (!marker) continue;
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length && !rest?.trim()) fence = '';
  }
  return fence ? markdown + '\n' + fence : markdown;
}

function isDefiniteRejection(error: unknown) {
  return error instanceof NotionError && error.upstreamStatus >= 400 && error.upstreamStatus < 500;
}

function notionClient(config: NotionConfig) {
  return async function notion<T>(method: string, path: string, payload?: unknown, version = BLOCK_API_VERSION): Promise<T> {
    const res = await (config.fetchImpl ?? fetch)(NOTION_API + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: 'Bearer ' + config.token,
        'Notion-Version': version,
        ...(payload === undefined || payload instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      },
      body: payload instanceof FormData ? payload : payload === undefined ? undefined : JSON.stringify(payload),
    }).catch(() => { throw new HttpError(502, '无法确认 Notion 请求结果，请稍后重试'); });
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { message?: string; code?: string } | null;
      throw new NotionError(res.status, 'Notion 同步失败（HTTP ' + res.status + '）' + (err?.message ? '：' + err.message : ''), err?.code);
    }
    return res.json() as Promise<T>;
  };
}

const normalizeId = (id: string) => id.replaceAll('-', '').toLowerCase();
const trashed = (page: NotionPage) => page.in_trash || page.archived;

async function readDestination(notion: ReturnType<typeof notionClient>, parentField: ParentField, parentId: string) {
  const path = parentField === 'database_id' ? '/databases/' : '/pages/';
  const destination = await notion<NotionDestination>('GET', path + encodeURIComponent(parentId)).catch(error => {
    if (error instanceof NotionError && [403, 404].includes(error.upstreamStatus)) {
      throw new HttpError(502, '无法访问 Notion 保存位置，请检查该页面的连接权限');
    }
    throw error;
  });
  if (trashed(destination)) conflict('同步位置已移入 Notion 回收站');
  const property = Object.entries(destination.properties ?? {}).find(([, value]) => value.type === 'title');
  const title = (destination.title ?? property?.[1].title ?? [])
    .map(part => part.plain_text ?? part.text?.content ?? '').join('').trim();
  const titleProperty = parentField === 'database_id' ? property?.[0] : 'title';
  if (!titleProperty) throw new HttpError(502, '找不到 Notion 数据库的标题字段');
  return { title, titleProperty };
}

async function checkPublishedPage(notion: ReturnType<typeof notionClient>, pageId: string, parentField: ParentField, parentId: string) {
  const page = await notion<NotionPage>('GET', '/pages/' + encodeURIComponent(pageId)).catch(error => {
    if (error instanceof NotionError && error.upstreamStatus === 404 && error.upstreamCode === 'object_not_found') return null;
    throw error;
  });
  if (!page) return 'missing';
  if (normalizeId(page.parent?.[parentField] ?? '') !== parentId) return 'moved';
  return trashed(page) ? 'missing' : 'active';
}

async function resolveExportTarget(store: Store, source: Source, config: NotionConfig, verifyCurrentBinding: boolean) {
  const notion = notionClient(config);
  const parentType = config.parentType === 'database' ? 'database' : 'page';
  const parentField: ParentField = parentType === 'database' ? 'database_id' : 'page_id';
  const parentId = normalizeId(config.parentId);
  const targetKey = parentType + ':' + parentId;
  const record = store.db.prepare(`SELECT target_key, page_id, hash, remote_hash, pending_hash, pending_note, stage_hash, local_body, kept_edits
    FROM notion_exports WHERE source_id = ? AND target_key = ?`);
  let existing = (record.get(source.id, targetKey) ?? record.get(source.id, '')) as ExportRecord | undefined;
  let replacePage = false;
  // Legacy bindings lack a target key and still need a lookup to identify their destination.
  if (existing?.page_id && (verifyCurrentBinding || !existing.target_key)) {
    const status = await checkPublishedPage(notion, existing.page_id, parentField, parentId);
    if (status !== 'active') {
      if (!existing.target_key) existing = undefined;
      else if (status === 'moved') conflict('已同步的页面已移出原来的 Notion 位置');
      else replacePage = true;
    }
  }
  const target = {
    parentType, parentId: config.parentId, pageId: existing?.page_id || null,
    confirmation: hash(JSON.stringify([source.id, source.title, source.noteTitleOverride, targetKey, existing?.page_id ?? null, existing?.target_key ?? null])),
  } as const;
  return { notion, target, targetKey, parentField, parentId, existing, replacePage };
}

function notionNoteTitle(source: Source, body = '') { return (source.noteTitleOverride || splitNoteTitle(body).title || source.title).slice(0, 200); }

function reservePage(store: Store, sourceId: string, targetKey: string, digest: string, noteRevision: number | null, replacedPageId?: string) {
  const reservation = store.db.prepare(`INSERT INTO notion_exports (source_id, target_key, page_id, hash, pending_hash, note_revision)
    VALUES (?, ?, '', '', ?, ?)
    ON CONFLICT (source_id, target_key) DO UPDATE SET page_id = '', hash = '', remote_hash = NULL, stage_hash = NULL,
      pending_hash = excluded.pending_hash, pending_note = NULL, local_body = NULL, kept_edits = 0, note_revision = excluded.note_revision
    WHERE notion_exports.page_id = ?`).run(sourceId, targetKey, digest, noteRevision, replacedPageId ?? null);
  if (!reservation.changes) conflict('同步记录已改变，请重新确认');
}

export async function previewNotionTarget(store: Store, source: Source, config: NotionConfig, note?: NoteVersion): Promise<NotionExportTarget> {
  const { notion, target, parentField } = await resolveExportTarget(store, source, config, false);
  const destination = await readDestination(notion, parentField, config.parentId);
  return { ...target, destinationTitle: destination.title, noteTitle: notionNoteTitle(source, note?.body) };
}

const LOCAL_IMAGE = /^!\[([^\]\n]*)\]\(assets\/([a-f0-9]{64}\.(?:png|jpg|webp))(?: "(?:width=\d{1,3}%)?(?: ?align=(?:left|center|right))?")?\)$/;
const INLINE_LOCAL_IMAGE = /!\[[^\]\n]*\]\(assets\/[a-f0-9]{64}\.(?:png|jpg|webp)(?: "(?:width=\d{1,3}%)?(?: ?align=(?:left|center|right))?")?\)/;

function snapshotParts(markdown: string) {
  const parts: string[] = [];
  let paragraph: string[] = [];
  let fence = '';
  const flush = () => {
    if (paragraph.length) parts.push(paragraph.join('\n'));
    paragraph = [];
  };
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && !fence) {
      flush();
      fence = marker[1]!;
    }
    else if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) {
      fence = '';
      paragraph.push(line);
      flush();
      continue;
    }
    if (!fence && (!line.trim() || LOCAL_IMAGE.test(line.trim()))) {
      flush();
      if (line.trim()) parts.push(line.trim());
    } else paragraph.push(line);
  }
  flush();
  return parts;
}

type Figure = { marker: string; caption: string; name: string };
type MediaBlock = { id: string; type: string; has_children?: boolean; paragraph?: { rich_text: NotionRichText[] };
  image?: { type: string; file?: { url: string }; caption?: NotionRichText[] } };

const plain = (parts?: NotionRichText[]) => parts?.map(t => t.plain_text ?? t.text?.content ?? '').join('') ?? '';
function fileKey(raw: string) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || !/\.(?:amazonaws\.com|notion\.so)$/i.test(url.hostname) || !url.searchParams.has('X-Amz-Signature')) return raw;
  // Signatures expire. Keep the object path and any version or transformation parameters.
  for (const key of [...url.searchParams.keys()]) if (/^X-Amz-/i.test(key)) url.searchParams.delete(key);
  return url.href;
}
const stageHash = (section: string) => hash(section.replace(/(https:\/\/[^)\s"<>?]+)\?[^)\s"<>]+/g, (url, path: string) =>
  /[?&]X-Amz-Signature=/i.test(url) && /\.(?:amazonaws\.com|notion\.so)\//i.test(path) ? path : url));

async function fillFigures(store: Store, notion: ReturnType<typeof notionClient>, pageId: string, figures: Figure[], start: string, end: string, verifiedFiles: Map<string, string>) {
  const blocks: MediaBlock[] = [];
  for await (const batch of childBlocks(notion, pageId)) blocks.push(...batch);
  const first = blocks.findIndex(b => plain(b.paragraph?.rich_text) === start);
  const last = blocks.findIndex(b => plain(b.paragraph?.rich_text) === end);
  if (first < 0 || last <= first) conflict('无法定位 Notion 笔记中的图片');
  const managed = blocks.slice(first + 1, last);
  for (const figure of figures) {
    const index = managed.findIndex(b => plain(b.paragraph?.rich_text) === figure.marker);
    const isFigure = (b?: MediaBlock) => b?.type === 'image' && b.image?.type !== 'external' && plain(b.image?.caption) === figure.caption;
    if (index < 0) {
      if (managed.filter(isFigure).length !== 1) conflict('无法确认 Notion 配图');
      continue;
    }
    const slot = managed[index]!;
    if (slot.has_children) conflict('Notion 配图位置已被编辑');
    if (!isFigure(managed[index + 1])) {
      const asset = store.readAsset(figure.name);
      const upload = await notion<{ id: string }>('POST', '/file_uploads', { mode: 'single_part', filename: figure.name, content_type: asset.mime }, MARKDOWN_API_VERSION);
      const data = new FormData();
      data.append('file', new Blob([new Uint8Array(asset.buffer)], { type: asset.mime }), figure.name);
      const sent = await notion<{ status: string }>('POST', '/file_uploads/' + encodeURIComponent(upload.id) + '/send', data, MARKDOWN_API_VERSION);
      if (sent.status !== 'uploaded') throw new HttpError(502, 'Notion 尚未确认图片上传');
      const appended = await notion<{ results?: MediaBlock[] }>('PATCH', '/blocks/' + encodeURIComponent(pageId) + '/children', { after: slot.id, children: [{
        type: 'image', image: { type: 'file_upload', file_upload: { id: upload.id }, caption: [{ type: 'text', text: { content: figure.caption } }] },
      }] }, BLOCK_API_VERSION);
      const url = appended.results?.[0]?.image?.file?.url;
      if (url) verifiedFiles.set(fileKey(url), figure.name);
    }
    await notion('DELETE', '/blocks/' + encodeURIComponent(slot.id), undefined, MARKDOWN_API_VERSION);
  }
}

async function* childBlocks(notion: ReturnType<typeof notionClient>, pageId: string) {
  let cursor: string | undefined;
  do {
    const batch: { results: MediaBlock[]; next_cursor?: string | null } = await notion('GET', '/blocks/' + encodeURIComponent(pageId)
      + '/children?page_size=100' + (cursor ? '&start_cursor=' + encodeURIComponent(cursor) : ''), undefined, MARKDOWN_API_VERSION);
    yield batch.results;
    cursor = batch.next_cursor ?? undefined;
  } while (cursor);
}

export async function exportNotion(
  store: Store, source: Source, { body, revision: noteRevision }: NoteVersion, config: NotionConfig, confirmation: string,
): Promise<NotionExportResult> {
  const clean = stripTableLayouts(body.trim().replace(/\r\n?/g, '\n'));
  if (!clean) throw new HttpError(400, '笔记内容为空，无法同步到 Notion');
  const parts = snapshotParts(clean);
  if (parts.some(part => !/^ {0,3}(`{3,}|~{3,})/.test(part) && INLINE_LOCAL_IMAGE.test(part) && !LOCAL_IMAGE.test(part))) {
    throw new HttpError(400, '请把本地图片单独放在一行，再发布到 Notion');
  }
  const resolved = await resolveExportTarget(store, source, config, true);
  const { notion, target, targetKey, parentField, parentId, replacePage } = resolved;
  if (target.confirmation !== confirmation) conflict('Notion 同步位置已改变，请重新确认');

  const db = store.db;
  let existing = replacePage ? undefined : resolved.existing;
  if (existing?.page_id && !existing.target_key) {
    db.prepare("UPDATE notion_exports SET target_key = ? WHERE source_id = ? AND target_key = ''").run(targetKey, source.id);
  }
  const sourceKey = source.id.replaceAll('-', '');
  const start = 'PellucidStart' + sourceKey;
  const end = 'PellucidEnd' + sourceKey;
  const title = notionNoteTitle(source, body);
  const digest = hash(JSON.stringify([source.title, source.url, clean]));
  const revision = 'PellucidRevision' + digest;
  if (clean.includes(start) || clean.includes(end)) throw new HttpError(400, '笔记包含 Notion 同步标记');
  const sourceLabel = '来源：' + source.url.replace(/[\\\x60*_[\]<>]/g, '\\$&');
  const figures: Figure[] = [];
  const notionBody = closeMarkdownFence(parts.some(p => LOCAL_IMAGE.test(p)) ? parts.map(part => {
    const match = LOCAL_IMAGE.exec(part);
    if (!match) return part;
    const name = match[2]!;
    if (!store.hasAsset(name)) throw new HttpError(404, '找不到笔记中的图片');
    const marker = 'PellucidFigure' + digest + 'x' + figures.length;
    const caption = '图 ' + (figures.length + 1) + (match[1] ? ' · ' + match[1].slice(0, 800) : '');
    figures.push({ marker, caption, name });
    return marker;
  }).join('\n\n') : clean);
  let desired = [start, revision, sourceLabel, notionBody, end].join('\n\n');

  const markdownPath = (id: string) => '/pages/' + encodeURIComponent(id) + '/markdown';
  const read = (id: string) => notion<NotionMarkdown>('GET', markdownPath(id) + '?markdown_version=v2', undefined, MARKDOWN_API_VERSION);

  function extractSection(remote: NotionMarkdown) {
    if (remote.truncated || typeof remote.markdown !== 'string') conflict('无法完整读取 Notion 页面');
    const markdown = '\n' + remote.markdown.replace(/\r\n?/g, '\n').trimEnd() + '\n';
    const begin = markdown.indexOf('\n' + start + '\n');
    const finish = markdown.indexOf('\n' + end + '\n');
    if (begin === -1 && finish === -1) return null;
    if (begin === -1 || finish <= begin ||
        markdown.lastIndexOf('\n' + start + '\n') !== begin || markdown.lastIndexOf('\n' + end + '\n') !== finish) {
      conflict('Notion 管理区标记不完整或重复');
    }
    return markdown.slice(begin + 1, finish + 1 + end.length);
  }

  const isEmpty = (section: string) => section.slice(start.length, -end.length).trim() === '';
  let pageId = existing?.page_id;
  let pageUrl: string | undefined;
  if (!pageId && existing) {
    // Search is indexed asynchronously. Enumerate the actual destination on
    // recovery so a confirmed empty folder can retry a failed creation.
    let cursor: string | undefined;
    do {
      type Children = { results: (NotionPage & { type?: string })[]; next_cursor?: string | null };
      const result: Children = parentField === 'database_id'
        ? await notion('POST', '/databases/' + encodeURIComponent(parentId) + '/query', { page_size: 100, start_cursor: cursor })
        : await notion('GET', '/blocks/' + encodeURIComponent(parentId) + '/children?page_size=100' + (cursor ? '&start_cursor=' + encodeURIComponent(cursor) : ''));
      for (const candidate of result.results) {
        if (trashed(candidate) || (parentField === 'page_id' && candidate.type !== 'child_page')) continue;
        const remote = await read(candidate.id);
        if (remote.truncated) {
          // A large unrelated sibling cannot prevent retrying the reservation.
          for await (const blocks of childBlocks(notion, candidate.id)) {
            if (blocks.some(b => [start, end].includes(plain(b.paragraph?.rich_text)))) conflict('无法完整核对上次创建的 Notion 页面');
          }
          continue;
        }
        const section = extractSection(remote);
        if (!section) continue;
        if (!isEmpty(section)) conflict('找到上次创建的 Notion 页面，但其中的笔记已被编辑');
        if (pageId) conflict('发现多个尚未绑定的 Notion 页面，请检查同步目标');
        pageId = candidate.id;
        pageUrl = candidate.url;
      }
      cursor = result.next_cursor ?? undefined;
    } while (cursor);
    if (pageId) db.prepare('UPDATE notion_exports SET page_id = ?, target_key = ? WHERE source_id = ? AND target_key = ?')
      .run(pageId, targetKey, source.id, existing.target_key);
  }
  if (!pageId) {
    const destination = replacePage || parentField === 'database_id' ? await readDestination(notion, parentField, config.parentId) : undefined;
    const titleProperty = destination?.titleProperty ?? 'title';
    const text = (content: string) => ({ type: 'text', text: { content } });
    reservePage(store, source.id, targetKey, digest, null, replacePage ? resolved.existing?.page_id : existing?.page_id);
    try {
      const created = await notion<NotionPage>('POST', '/pages', {
        parent: { [parentField]: config.parentId },
        properties: { [titleProperty]: { type: 'title', title: [text(title)] } },
        children: [start, end].map(content => ({ type: 'paragraph', paragraph: { rich_text: [text(content)] } })),
      });
      if (!created.id) throw new HttpError(502, 'Notion 未返回新页面的标识');
      pageId = created.id;
      pageUrl = created.url;
      db.prepare('UPDATE notion_exports SET page_id = ? WHERE source_id = ? AND target_key = ?').run(pageId, source.id, targetKey);
    } catch (error) {
      if (isDefiniteRejection(error)) {
        db.prepare("DELETE FROM notion_exports WHERE source_id = ? AND target_key = ? AND page_id = ''").run(source.id, targetKey);
      }
      throw error;
    }
  }

  const url = pageUrl || 'https://www.notion.so/' + pageId.replaceAll('-', '');
  const section = extractSection(await read(pageId));
  const sectionHash = section === null ? null : stageHash(section);
  let keptEdits = existing?.kept_edits ?? 0;
  const finish = (remote: string) => {
    db.prepare('UPDATE notion_exports SET hash = ?, remote_hash = ?, pending_hash = NULL, pending_note = NULL, note_revision = ?, local_body = ?, kept_edits = ? WHERE source_id = ? AND target_key = ?')
      .run(digest, stageHash(remote), noteRevision, clean, keptEdits, source.id, targetKey);
    return { pageId, url, updated: true };
  };

  // After a dropped response the remote section may contain a slot, its uploaded
  // sibling, or just the native image. Fold those states back to the staged text.
  const verifiedFiles = new Map<string, string>();
  async function projected(text: string, forDigest: string, captions: string[], names: string[]) {
    if (!captions.length) return text;
    const parts = text.split('\n\n');
    const out: string[] = [];
    for (const [offset, part] of parts.entries()) {
      const md = /^!\[([^\]]*)\]\(([^\n]+)\)$/.exec(part);
      const xml = /^<image\b[^>]*\bsource="([^"]+)"[^>]*>([\s\S]*?)<\/image>$/.exec(part);
      if (!md && !xml) { out.push(part); continue; }
      const caption = md?.[1] ?? xml?.[2]?.trim();
      // Notion returns native captions as escaped Markdown on their own line.
      const unescaped = caption?.replace(/\\([!-/:-@\[-`{-~])/g, '$1');
      const index = captions.findIndex(c => c === caption || c === unescaped);
      if (index >= 0) {
        const url = md?.[2] ?? xml?.[1]?.replaceAll('&amp;', '&');
        const name = names[index];
        if (!url || !name) conflict('无法核对上次同步的 Notion 配图');
        const key = fileKey(url);
        if (verifiedFiles.get(key) !== name) {
          // A caption identifies the slot, not the uploaded bytes. A lost
          // receipt (including older installations) needs a content check.
          const { buffer } = await fetchWebImage(url, undefined, config.fetchImpl);
          if (hash(buffer) !== name.split('.')[0]) conflict('Notion 中的配图已被替换，请核对页面');
          verifiedFiles.set(key, name);
        }
        const marker = 'PellucidFigure' + forDigest + 'x' + index;
        if (parts[offset - 1] !== marker) out.push(marker);
      } else out.push(part);
    }
    return out.join('\n\n');
  }
  const captions = figures.map(f => f.caption);
  const names = figures.map(f => f.name);
  async function finishMedia(staged: string, expected: string) {
    if (stageHash(await projected(staged, digest, captions, names)) !== expected) conflict('Notion 图文内容已被修改');
    await fillFigures(store, notion, pageId!, figures, start, end, verifiedFiles);
    const remote = extractSection(await read(pageId!));
    if (!remote || figures.some(f => remote.includes(f.marker)) || stageHash(await projected(remote, digest, captions, names)) !== expected) conflict('Notion 尚未确认本次图文更新');
    return finish(remote);
  }
  const pending = existing?.pending_note ? JSON.parse(existing.pending_note) as {
    body: string; captions: string[]; keptEdits: number;
  } : undefined;
  const pendingHash = existing?.pending_hash;
  const hasPendingRevision = !!pendingHash && section?.split('\n').find((line, index) => index > 0 && line.trim()) === 'PellucidRevision' + pendingHash;
  if (existing && hasPendingRevision && section && pendingHash === digest) {
    keptEdits = pending?.keptEdits ?? keptEdits;
    if (figures.length) return finishMedia(section, existing.stage_hash || stageHash(desired));
    if (section === desired || existing.stage_hash === stageHash(section)) {
      keptEdits = pending?.keptEdits ?? Number(section !== desired);
      return finish(section);
    }
  }
  // A newer draft may supersede an interrupted publication. Check the page against
  // the staged version before changing the baseline or writing to Notion.
  if (existing && pendingHash && pendingHash !== digest && hasPendingRevision && section && existing.stage_hash &&
      (pending || !existing.remote_hash) &&
      stageHash(await projected(section, pendingHash, pending?.captions ?? captions,
        pending ? snapshotParts(pending.body).flatMap(part => LOCAL_IMAGE.exec(part)?.[2] ?? []) : names)) === existing.stage_hash) {
    const previousHash = section.includes('PellucidFigure' + pendingHash) ? '' : pendingHash;
    keptEdits = pending?.keptEdits ?? 0;
    db.prepare('UPDATE notion_exports SET hash = ?, remote_hash = ?, local_body = ?, kept_edits = ?, pending_hash = NULL, pending_note = NULL WHERE source_id = ? AND target_key = ?')
      .run(previousHash, sectionHash, pending?.body ?? null, keptEdits, source.id, targetKey);
    existing = { ...existing, hash: previousHash, remote_hash: sectionHash, local_body: pending?.body ?? null, kept_edits: keptEdits };
  }
  if (existing?.remote_hash) {
    const changedRemotely = sectionHash !== existing.remote_hash && (!section || hash(section) !== existing.remote_hash);
    if (changedRemotely || keptEdits) {
      if (!section || existing.local_body == null || figures.length || INLINE_LOCAL_IMAGE.test(existing.local_body)) {
        conflict('Notion 中的图文或旧版笔记已被编辑，请核对此页');
      }
      const prefix = [start, 'PellucidRevision' + existing.hash, sourceLabel, ''].join('\n\n');
      if (!section.startsWith(prefix) || !section.endsWith('\n\n' + end)) conflict('Notion 笔记的来源或同步标记已被编辑');
      const remoteBody = section.slice(prefix.length, -end.length - 2);
      const merged = reconcilePublishedNote(existing.local_body, clean, remoteBody);
      if (merged.conflict !== undefined) conflict('本地和 Notion 都修改了「' + merged.conflict + '」，请核对这一节');
      desired = [start, revision, sourceLabel, merged.body, end].join('\n\n');
      keptEdits = Number(merged.body !== clean);
    }
    if (existing.hash === digest) {
      db.prepare('UPDATE notion_exports SET note_revision = ? WHERE source_id = ? AND target_key = ?').run(noteRevision, source.id, targetKey);
      return { pageId, url, updated: false };
    }
  } else if (section !== null && !isEmpty(section)) {
    conflict('Notion 页面与上次同步记录不一致，请核对页面内容');
  } else if (section === null && (existing?.pending_hash || !existing)) {
    conflict('无法确认 Notion 管理区的位置，请检查上次同步结果');
  }

  db.prepare('UPDATE notion_exports SET pending_hash = ?, stage_hash = ?, pending_note = ? WHERE source_id = ? AND target_key = ?')
    .run(digest, stageHash(desired), JSON.stringify({ body: clean, captions, keptEdits }), source.id, targetKey);
  try {
    const patch = section === null
      ? { type: 'insert_content', insert_content: { content: desired } }
      : { type: 'update_content', update_content: { content_updates: [{ old_str: section, new_str: desired }] } };
    const result = await notion<NotionMarkdown>('PATCH', markdownPath(pageId), {
      ...patch, markdown_version: 'v2', allow_async: false,
    }, MARKDOWN_API_VERSION);
    const updated = extractSection(result);
    if (!updated || !updated.split('\n').includes(revision)) conflict('Notion 未确认本次管理区更新');
    if (figures.length) {
      const expected = stageHash(updated);
      db.prepare('UPDATE notion_exports SET stage_hash = ? WHERE source_id = ? AND target_key = ?').run(expected, source.id, targetKey);
      return await finishMedia(updated, expected);
    }
    return finish(updated);
  } catch (error) {
    if (!figures.length && isDefiniteRejection(error)) {
      db.prepare('UPDATE notion_exports SET pending_hash = NULL, pending_note = NULL WHERE source_id = ? AND target_key = ?').run(source.id, targetKey);
    }
    throw error;
  }
}

