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
  parent?: { page_id?: string; database_id?: string };
}

interface NotionMarkdown {
  markdown?: string;
  truncated?: boolean;
  warnings?: Array<{ message: string }>;
}

class NotionError extends HttpError {
  readonly upstreamStatus: number;

  constructor(upstreamStatus: number, message: string) {
    super(upstreamStatus === 409 ? 409 : 502, message);
    this.upstreamStatus = upstreamStatus;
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
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }).catch(() => { throw new HttpError(502, '无法确认 Notion 请求结果，请稍后重试'); });
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { message?: string } | null;
      throw new NotionError(res.status, 'Notion 同步失败（HTTP ' + res.status + '）' + (err?.message ? '：' + err.message : ''));
    }
    return res.json() as Promise<T>;
  };
}

const normalizeId = (id: string) => id.replaceAll('-', '').toLowerCase();

async function resolveExportTarget(store: Store, sourceId: string, config: NotionConfig) {
  const notion = notionClient(config);
  const parentType = config.parentType === 'database' ? 'database' : 'page';
  const parentField: 'database_id' | 'page_id' = parentType === 'database' ? 'database_id' : 'page_id';
  const parentId = normalizeId(config.parentId);
  const targetKey = parentType + ':' + parentId;
  const record = store.db.prepare(`SELECT target_key, page_id, hash, remote_hash, pending_hash
    FROM notion_exports WHERE source_id = ? AND target_key = ?`);
  let existing = (record.get(sourceId, targetKey) ?? record.get(sourceId, '')) as ExportRecord | undefined;
  if (existing?.page_id) {
    const page = await notion<NotionPage>('GET', '/pages/' + encodeURIComponent(existing.page_id))
      .catch(error => {
        if (!existing?.target_key && error instanceof NotionError && error.upstreamStatus === 404) return null;
        throw error;
      });
    if (normalizeId(page?.parent?.[parentField] ?? '') !== parentId) {
      if (existing.target_key) conflict('已绑定页面已移出当前 Notion 目标');
      existing = undefined;
    }
  }
  const target: NotionExportTarget = {
    parentType, parentId: config.parentId, pageId: existing?.page_id || null,
    confirmation: hash(JSON.stringify([sourceId, targetKey, existing?.page_id ?? null, existing?.target_key ?? null])),
  };
  return { notion, target, targetKey, parentField, parentId, existing };
}

export async function previewNotionTarget(store: Store, sourceId: string, config: NotionConfig) {
  return (await resolveExportTarget(store, sourceId, config)).target;
}

export async function exportNotion(
  store: Store, source: Source, { body, revision: noteRevision }: NoteVersion, config: NotionConfig, confirmation: string,
): Promise<NotionExportResult> {
  const { notion, target, targetKey, parentField, parentId, existing } = await resolveExportTarget(store, source.id, config);
  if (target.confirmation !== confirmation) conflict('Notion 目标已改变，请重新确认发布位置');
  const db = store.db;
  if (existing?.page_id && !existing.target_key) {
    db.prepare("UPDATE notion_exports SET target_key = ? WHERE source_id = ? AND target_key = ''").run(targetKey, source.id);
  }

  const clean = body.trim().replace(/\r\n?/g, '\n');
  if (!clean) throw new HttpError(400, '笔记内容为空，无法同步到 Notion');

  const sourceKey = source.id.replaceAll('-', '');
  const start = 'PellucidStart' + sourceKey;
  const end = 'PellucidEnd' + sourceKey;
  const title = source.title.slice(0, 200);
  const digest = hash(JSON.stringify([source.title, source.url, clean]));
  const revision = 'PellucidRevision' + digest;
  if (clean.includes(start) || clean.includes(end)) throw new HttpError(400, '笔记包含 Notion 同步标记');
  const sourceLabel = '来源：' + source.url.replace(/[\\\x60*_[\]<>]/g, '\\$&');
  const notionBody = closeMarkdownFence(clean.replace(/!\[([^\]\n]*)\]\((assets\/[a-f0-9]{64}\.(?:png|jpg|webp))\)/g,
    (_match, alt: string, path: string) => (alt || 'PDF 区域截图') + ' (`' + path + '`)'));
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
        if (normalizeId(candidate.parent?.[parentField] ?? '') !== parentId) continue;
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
    let titleProperty = 'title';
    if (parentField === 'database_id') {
      const database = await notion<{ properties: Record<string, { type: string }> }>('GET', '/databases/' + encodeURIComponent(config.parentId));
      const property = Object.entries(database.properties).find(([, value]) => value.type === 'title');
      if (!property) throw new HttpError(502, '找不到 Notion 数据库的标题属性');
      titleProperty = property[0];
    }
    const text = (content: string) => ({ type: 'text', text: { content } });
    db.prepare("INSERT INTO notion_exports (source_id, target_key, page_id, hash, pending_hash) VALUES (?, ?, '', '', ?)")
      .run(source.id, targetKey, digest);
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

