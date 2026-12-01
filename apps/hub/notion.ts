import type { NoteVersion, NotionExportResult, NotionExportTarget, Source } from '../../shared/protocol.ts';
import { hash, HttpError, type Store } from './store.ts';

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
  const record = store.db.prepare(`SELECT target_key, page_id, hash, remote_hash, pending_hash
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
    confirmation: hash(JSON.stringify([source.id, source.title, targetKey, existing?.page_id ?? null, existing?.target_key ?? null])),
  } as const;
  return { notion, target, targetKey, parentField, parentId, existing, replacePage };
}

function notionNoteTitle(source: Source, imageRevision?: number) {
  return imageRevision === undefined ? source.title.slice(0, 200) : (source.title.slice(0, 175) + ` · v${imageRevision}`).trim();
}

function reservePage(store: Store, sourceId: string, targetKey: string, digest: string, noteRevision: number | null, replacedPageId?: string) {
  const reservation = store.db.prepare(`INSERT INTO notion_exports (source_id, target_key, page_id, hash, pending_hash, note_revision)
    VALUES (?, ?, '', '', ?, ?)
    ON CONFLICT (source_id, target_key) DO UPDATE SET page_id = '', hash = '', remote_hash = NULL,
      pending_hash = excluded.pending_hash, note_revision = excluded.note_revision
    WHERE notion_exports.page_id = ?`).run(sourceId, targetKey, digest, noteRevision, replacedPageId ?? null);
  if (!reservation.changes) conflict('同步记录已改变，请重新确认');
}

export async function previewNotionTarget(store: Store, source: Source, config: NotionConfig, note?: NoteVersion): Promise<NotionExportTarget> {
  const { notion, target, parentField } = await resolveExportTarget(store, source, config, false);
  const destination = await readDestination(notion, parentField, config.parentId);
  const imageSnapshot = note && snapshotParts(note.body).some(part => LOCAL_IMAGE.test(part));
  return {
    ...target, destinationTitle: destination.title, noteTitle: notionNoteTitle(source, imageSnapshot ? note?.revision : undefined),
    ...(imageSnapshot ? { imageSnapshot: true } : {}),
  };
}

const LOCAL_IMAGE = /^!\[([^\]\n]*)\]\(assets\/([a-f0-9]{64}\.(?:png|jpg|webp))\)$/;
const INLINE_LOCAL_IMAGE = /!\[[^\]\n]*\]\(assets\/[a-f0-9]{64}\.(?:png|jpg|webp)\)/;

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

async function publishImageSnapshot(
  store: Store, source: Source, config: NotionConfig, resolved: Awaited<ReturnType<typeof resolveExportTarget>>,
  parts: string[], noteRevision: number, digest: string,
): Promise<NotionExportResult> {
  const { notion, parentField, parentId } = resolved;
  const binding = resolved.targetKey + ':image-snapshot:' + digest;
  const marker = 'PellucidRevision' + digest;
  const title = notionNoteTitle(source, noteRevision);
  const db = store.db;
  const existing = db.prepare('SELECT page_id, hash FROM notion_exports WHERE source_id = ? AND target_key = ?')
    .get(source.id, binding) as Pick<ExportRecord, 'page_id' | 'hash'> | undefined;
  const result = (pageId: string, url?: string, updated = false) => ({
    pageId, url: url || 'https://www.notion.so/' + pageId.replaceAll('-', ''), updated,
  });
  const bind = (pageId: string) => db.prepare('UPDATE notion_exports SET page_id = ?, hash = ?, pending_hash = NULL WHERE source_id = ? AND target_key = ?')
    .run(pageId, digest, source.id, binding);
  const imageCount = parts.filter(part => LOCAL_IMAGE.test(part)).length;
  async function verify(pageId: string) {
    const children = await notion<{ results: { type: string; paragraph?: { rich_text: Array<{ plain_text?: string; text?: { content: string } }> } }[] }>(
      'GET', '/blocks/' + encodeURIComponent(pageId) + '/children?page_size=100', undefined, MARKDOWN_API_VERSION);
    if (children.results.filter(block => block.type === 'image').length < imageCount
      || !children.results.some(block => block.paragraph?.rich_text.map(text => text.plain_text ?? text.text?.content).join('') === marker)) {
      conflict('Notion 尚未确认此版本的全部图文内容');
    }
  }
  if (existing?.page_id) {
    const pageId = existing.page_id;
    const status = await checkPublishedPage(notion, pageId, parentField, parentId);
    if (status === 'moved') conflict('已同步的页面已移出原来的 Notion 位置');
    if (status === 'active') {
      if (existing.hash !== digest) {
        await verify(pageId);
        bind(pageId);
      }
      return result(pageId);
    }
  } else if (existing) {
    let cursor: string | undefined;
    let found: NotionPage | undefined;
    do {
      const search: { results: NotionPage[]; next_cursor?: string | null } = await notion('POST', '/search', {
        query: title, filter: { property: 'object', value: 'page' }, ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const page of search.results) {
        if (trashed(page) || normalizeId(page.parent?.[parentField] ?? '') !== parentId) continue;
        const remote = await notion<NotionMarkdown>('GET', '/pages/' + encodeURIComponent(page.id) + '/markdown?markdown_version=v2', undefined, MARKDOWN_API_VERSION);
        if (!remote.truncated && remote.markdown?.split('\n').includes(marker)) {
          if (found) conflict('找到多个匹配的 Notion 图文版本');
          found = page;
        }
      }
      cursor = search.next_cursor ?? undefined;
    } while (cursor);
    if (!found) conflict('上次发布 Notion 图文版本的结果尚未确认，请稍后重试');
    await verify(found.id);
    bind(found.id);
    return result(found.id, found.url);
  }
  const richText = (value: string) => Array.from(value).reduce<string[]>((chunks, char) => {
    const last = chunks.length - 1;
    if (last < 0 || chunks[last]!.length + char.length > 2_000) chunks.push(char);
    else chunks[last] += char;
    return chunks;
  }, []).map(content => ({ type: 'text', text: { content } }));
  const paragraph = (text: string) => ({ type: 'paragraph', paragraph: { rich_text: richText(text) } });
  if (parts.length > 98) throw new HttpError(400, 'Notion 图文版本最多支持 98 个内容块');
  const assets = new Map([...new Set(parts.flatMap(part => LOCAL_IMAGE.exec(part)?.[2] ?? []))]
    .map(name => [name, store.readAsset(name)]));
  const destination = existing || parentField === 'database_id' ? await readDestination(notion, parentField, config.parentId) : undefined;
  const titleProperty = destination?.titleProperty ?? 'title';
  const uploaded = new Map<string, string>();
  for (const [name, asset] of assets) {
    const created = await notion<{ id?: string }>('POST', '/file_uploads', {
      mode: 'single_part', filename: name, content_type: asset.mime,
    }, MARKDOWN_API_VERSION);
    if (!created.id) throw new HttpError(502, 'Notion 未返回图片上传 ID');
    const data = new FormData();
    data.append('file', new Blob([new Uint8Array(asset.buffer)], { type: asset.mime }), name);
    const sent = await notion<{ status?: string }>('POST', '/file_uploads/' + encodeURIComponent(created.id) + '/send', data, MARKDOWN_API_VERSION);
    if (sent.status !== 'uploaded') throw new HttpError(502, 'Notion 尚未确认图片上传');
    uploaded.set(name, created.id);
  }
  const children = [paragraph('来源：' + source.url), ...parts.map(part => {
    const image = LOCAL_IMAGE.exec(part);
    if (image?.[2]) return {
      type: 'image', image: { type: 'file_upload', file_upload: { id: uploaded.get(image[2]) }, caption: richText(image[1] ?? '') },
    };
    const heading = /^(#{1,6}) (.+)$/.exec(part);
    if (heading?.[1] && heading[2]) {
      const type = `heading_${Math.min(heading[1].length, 3)}`;
      return { type, [type]: { rich_text: richText(heading[2]) } };
    }
    const lines = part.split('\n');
    if (lines.every(line => line.startsWith('> '))) {
      return { type: 'quote', quote: { rich_text: richText(lines.map(line => line.slice(2)).join('\n')) } };
    }
    return paragraph(part);
  }), paragraph(marker)];
  reservePage(store, source.id, binding, digest, noteRevision, existing?.page_id);
  try {
    const page = await notion<NotionPage>('POST', '/pages', {
      parent: { [parentField]: config.parentId },
      properties: { [titleProperty]: { type: 'title', title: richText(title) } },
      children,
    });
    if (!page.id) throw new HttpError(502, 'Notion 未返回新页面的标识');
    db.prepare('UPDATE notion_exports SET page_id = ? WHERE source_id = ? AND target_key = ?').run(page.id, source.id, binding);
    await verify(page.id);
    bind(page.id);
    return result(page.id, page.url, true);
  } catch (error) {
    if (isDefiniteRejection(error)) db.prepare("DELETE FROM notion_exports WHERE source_id = ? AND target_key = ? AND page_id = ''").run(source.id, binding);
    throw error;
  }
}

export async function exportNotion(
  store: Store, source: Source, { body, revision: noteRevision }: NoteVersion, config: NotionConfig, confirmation: string,
): Promise<NotionExportResult> {
  const clean = body.trim().replace(/\r\n?/g, '\n');
  if (!clean) throw new HttpError(400, '笔记内容为空，无法同步到 Notion');
  const parts = snapshotParts(clean);
  if (parts.some(part => !/^ {0,3}(`{3,}|~{3,})/.test(part) && INLINE_LOCAL_IMAGE.test(part) && !LOCAL_IMAGE.test(part))) {
    throw new HttpError(400, '请把本地图片单独放在一行，再发布到 Notion');
  }
  const imageSnapshot = parts.some(part => LOCAL_IMAGE.test(part));
  const resolved = await resolveExportTarget(store, source, config, !imageSnapshot);
  const { notion, target, targetKey, parentField, parentId, replacePage } = resolved;
  if (target.confirmation !== confirmation) conflict('Notion 同步位置已改变，请重新确认');
  if (imageSnapshot) {
    const digest = hash(JSON.stringify([source.title, source.url, clean]));
    return publishImageSnapshot(store, source, config, resolved, parts, noteRevision, digest);
  }

  const db = store.db;
  const existing = replacePage ? undefined : resolved.existing;
  if (existing?.page_id && !existing.target_key) {
    db.prepare("UPDATE notion_exports SET target_key = ? WHERE source_id = ? AND target_key = ''").run(targetKey, source.id);
  }
  const sourceKey = source.id.replaceAll('-', '');
  const start = 'PellucidStart' + sourceKey;
  const end = 'PellucidEnd' + sourceKey;
  const title = notionNoteTitle(source);
  const digest = hash(JSON.stringify([source.title, source.url, clean]));
  const revision = 'PellucidRevision' + digest;
  if (clean.includes(start) || clean.includes(end)) throw new HttpError(400, '笔记包含 Notion 同步标记');
  const sourceLabel = '来源：' + source.url.replace(/[\\\x60*_[\]<>]/g, '\\$&');
  const notionBody = closeMarkdownFence(clean);
  const desired = [start, revision, sourceLabel, notionBody, end].join('\n\n');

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
    let cursor: string | undefined;
    do {
      const result: { results: NotionPage[]; next_cursor?: string | null } = await notion('POST', '/search', {
        query: title, filter: { property: 'object', value: 'page' }, ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const candidate of result.results) {
        if (trashed(candidate) || normalizeId(candidate.parent?.[parentField] ?? '') !== parentId) continue;
        const section = extractSection(await read(candidate.id));
        if (!section || !isEmpty(section)) continue;
        if (pageId) conflict('发现多个尚未绑定的 Notion 页面，请检查同步目标');
        pageId = candidate.id;
        pageUrl = candidate.url;
      }
      cursor = result.next_cursor ?? undefined;
    } while (cursor);
    if (!pageId) conflict('上次创建 Notion 页面的结果尚未确认，请稍后重试');
    db.prepare('UPDATE notion_exports SET page_id = ?, target_key = ? WHERE source_id = ? AND target_key = ?')
      .run(pageId, targetKey, source.id, existing.target_key);
  } else if (!pageId) {
    const destination = replacePage || parentField === 'database_id' ? await readDestination(notion, parentField, config.parentId) : undefined;
    const titleProperty = destination?.titleProperty ?? 'title';
    const text = (content: string) => ({ type: 'text', text: { content } });
    reservePage(store, source.id, targetKey, digest, null, replacePage ? resolved.existing?.page_id : undefined);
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
  const sectionHash = section === null ? null : hash(section);
  const finish = (remote: string) => {
    db.prepare('UPDATE notion_exports SET hash = ?, remote_hash = ?, pending_hash = NULL, note_revision = ? WHERE source_id = ? AND target_key = ?')
      .run(digest, hash(remote), noteRevision, source.id, targetKey);
    return { pageId, url, updated: true };
  };

  if (existing?.pending_hash === digest && section === desired) return finish(section);
  if (existing?.remote_hash) {
    if (sectionHash !== existing.remote_hash) conflict('Notion 管理区已被修改，请检查远端内容');
    if (existing.hash === digest) {
      db.prepare('UPDATE notion_exports SET note_revision = ? WHERE source_id = ? AND target_key = ?').run(noteRevision, source.id, targetKey);
      return { pageId, url, updated: false };
    }
  } else if (section !== null && !isEmpty(section)) {
    conflict('无法确认 Notion 管理区的内容，请检查上次同步结果');
  } else if (section === null && (existing?.pending_hash || !existing)) {
    conflict('无法确认 Notion 管理区的位置，请检查上次同步结果');
  }

  db.prepare('UPDATE notion_exports SET pending_hash = ? WHERE source_id = ? AND target_key = ?').run(digest, source.id, targetKey);
  try {
    const patch = section === null
      ? { type: 'insert_content', insert_content: { content: desired } }
      : { type: 'update_content', update_content: { content_updates: [{ old_str: section, new_str: desired }] } };
    const result = await notion<NotionMarkdown>('PATCH', markdownPath(pageId), {
      ...patch, markdown_version: 'v2', allow_async: false,
    }, MARKDOWN_API_VERSION);
    const updated = extractSection(result);
    if (!updated || !updated.split('\n').includes(revision)) conflict('Notion 未确认本次管理区更新');
    return finish(updated);
  } catch (error) {
    if (isDefiniteRejection(error)) {
      db.prepare('UPDATE notion_exports SET pending_hash = NULL WHERE source_id = ? AND target_key = ?').run(source.id, targetKey);
    }
    throw error;
  }
}

