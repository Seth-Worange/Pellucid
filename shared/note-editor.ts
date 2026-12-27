import { MAX_NOTE_CHARS, type Anchor, type NoteSaveResult, type NoteVersion } from './protocol.ts';

export interface NoteView {
  body: string;
  status: 'loading' | 'unavailable' | 'saved' | 'editing' | 'saving' | 'failed' | 'conflict';
  conflict?: NoteVersion;
  message?: string;
}

interface Recovery {
  body: string;
  baseRevision: number;
  conflict?: boolean;
}

type NoteRename = { from: string; to: string };

const recoveryPrefix=(id:string)=>`pellucid-note-recovery:${id}:`;

export function hasNoteRecovery(id:string, recoveryStorage:Pick<Storage,'length'|'key'>) {
  const prefix=recoveryPrefix(id);
  for (let i=0;i<recoveryStorage.length;i++) if (recoveryStorage.key(i)?.startsWith(prefix)) return true;
  return false;
}

export function createNoteEditor(
  sourceId: string,
  recoveryStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'>,
  write: (draft: Recovery & { client?: string; rename?: NoteRename }) => Promise<NoteSaveResult>,
) {
  const prefix = recoveryPrefix(sourceId);
  const key = prefix + crypto.randomUUID();
  const listeners = new Set<() => void>();
  const ownedRecovery = new Map<string, string>();
  let view: NoteView = { body: '', status: 'loading' };
  let saved: NoteVersion | undefined;
  let deferred: NoteVersion | undefined;
  let pendingWrite: Promise<void | NoteVersion> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let client:string|undefined;
  let uncertainWrite = false;

  function update(next: NoteView) {
    view = next;
    for (const listener of listeners) listener();
  }

  function readRecovery(remote: NoteVersion): Recovery | undefined {
    try {
      const entries = Array.from({ length: recoveryStorage.length }, (_, i) => recoveryStorage.key(i));
      let newest: (Recovery & { key: string; encoded: string; updated: number }) | undefined;
      for (const entry of entries) {
        if (!entry?.startsWith(prefix)) continue;
        const encoded = recoveryStorage.getItem(entry);
        if (!encoded) continue;
        let value: Partial<Recovery & { updated: number }> | null;
        try { value = JSON.parse(encoded); } catch { continue; }
        if (typeof value?.body !== 'string' || value.body.length > MAX_NOTE_CHARS ||
            typeof value.baseRevision !== 'number' || !Number.isSafeInteger(value.baseRevision) ||
            typeof value.updated !== 'number') continue;
        if (value.body === remote.body) {
          if (recoveryStorage.getItem(entry) === encoded) recoveryStorage.removeItem(entry);
        } else if (!newest || value.updated > newest.updated) {
          newest = { key: entry, encoded, body: value.body, baseRevision: value.baseRevision, updated: value.updated, conflict: value.conflict === true };
        }
      }
      if (newest) {
        ownedRecovery.set(newest.key, newest.encoded);
        return newest;
      }
    } catch {
      // The saved Hub version remains available when local storage is inaccessible.
    }
  }

  function retain(baseRevision: number) {
    try {
      const encoded = JSON.stringify({ body: view.body, baseRevision, updated: Date.now(), ...(view.conflict && { conflict: true }) });
      recoveryStorage.setItem(key, encoded);
      ownedRecovery.set(key, encoded);
      for (const [other, previous] of ownedRecovery) {
        if (other === key) continue;
        if (recoveryStorage.getItem(other) === previous) recoveryStorage.removeItem(other);
        ownedRecovery.delete(other);
      }
    } catch {
      update({ ...view, message: '无法在本机保留待保存内容，请保持窗口打开直到保存完成' });
    }
  }

  function clearRecovery() {
    try {
      for (const [entry, encoded] of ownedRecovery) {
        if (recoveryStorage.getItem(entry) === encoded) recoveryStorage.removeItem(entry);
      }
      ownedRecovery.clear();
    } catch {
      // A restored buffer equal to the Hub version is cleared on the next successful load.
    }
  }

  function queueSave() {
    clearTimeout(timer);
    if (active && view.status === 'editing') {
      timer = setTimeout(() => { void save().catch(() => {}); }, 450);
    }
  }

  function load(remote: NoteVersion) {
    if (!Number.isSafeInteger(remote.revision) || remote.revision < 0) {
      if (!saved) update({ body: remote.body, status: 'unavailable', message: '请重启本地 Hub 以启用版本化保存' });
      return;
    }
    if (pendingWrite) {
      if (!deferred || remote.revision >= deferred.revision) deferred = remote;
      return;
    }
    if (!saved) {
      saved = remote;
      const recovered = readRecovery(remote);
      if (recovered && recovered.body !== remote.body) {
        update(!recovered.conflict && recovered.baseRevision === remote.revision
          ? { body: recovered.body, status: 'editing' }
          : { body: recovered.body, status: 'conflict', conflict: remote });
        queueSave();
        return;
      }
      clearRecovery();
      update({ body: remote.body, status: 'saved' });
      return;
    }
    if (remote.revision <= (view.conflict?.revision ?? saved.revision)) return;
    if ((view.conflict || view.body !== saved.body || uncertainWrite) && view.body !== remote.body) {
      update({ body: view.body, status: 'conflict', conflict: remote });
      clearTimeout(timer);
      retain(saved.revision);
      return;
    }
    saved = remote;
    uncertainWrite = false;
    clearRecovery();
    update({ body: remote.body, status: 'saved' });
  }

  function edit(body: string) {
    if (!saved) return;
    if (body.length > MAX_NOTE_CHARS) throw new Error(`笔记最多支持 ${MAX_NOTE_CHARS} 字符`);
    if (view.conflict) {
      update({ ...view, body });
      retain(saved.revision);
    } else if (body === saved.body && !pendingWrite && !uncertainWrite) {
      clearRecovery();
      update({ body, status: 'saved' });
    } else {
      update({ body, status: pendingWrite ? 'saving' : 'editing' });
      retain(saved.revision);
    }
    queueSave();
  }

  function finishWrite() {
    pendingWrite = undefined;
    const remote = deferred;
    deferred = undefined;
    if (remote) load(remote);
  }

  function finishReviewed(waiting: NoteView, accepted: boolean) {
    // A user may even have edited back to the pre-request text. Keep that
    // choice if the Hub changed or we lost the acknowledgement.
    if (view !== waiting && saved && (!deferred || deferred.revision > saved.revision)) uncertainWrite = true;
    finishWrite();
    if (!saved || view.status !== 'saving') return;
    if (view.body === saved.body && !uncertainWrite) {
      clearRecovery();
      update({ body: saved.body, status: 'saved' });
    } else {
      // Only a title-only success leaves the old revision safe for autosave.
      update({ body: view.body, status: accepted ? 'editing' : 'failed' });
      retain(saved.revision);
      if (accepted) queueSave();
    }
  }

  // A reviewed replacement is never an autosave draft. Keep the preview out
  // of both the editor and recovery until the Hub confirms the exact version.
  async function applyReviewed(before: NoteVersion, body: string, rename?: NoteRename): Promise<NoteVersion> {
    if (!saved || pendingWrite || uncertainWrite || view.status !== 'saved' ||
        saved.revision !== before.revision || saved.body !== before.body || view.body !== before.body) {
      throw new Error('笔记已变更或尚未保存，请核对后重试');
    }
    if (body.length > MAX_NOTE_CHARS) throw new Error(`笔记最多支持 ${MAX_NOTE_CHARS} 字符`);
    clearTimeout(timer);
    const waiting: NoteView = { body: before.body, status: 'saving' };
    const request = write({ body, baseRevision: before.revision, ...(client && { client }), ...(rename && { rename }) })
      .then(result => {
        // A refresh may have yielded a newer snapshot while this was in flight.
        load(result.note);
        if (!result.saved) throw new Error('笔记标题或正文已更新，请核对后重试');
        return result.note;
      });
    pendingWrite = request;
    update(waiting);
    let accepted = false;
    try {
      const note = await request;
      accepted = true;
      return note;
    } finally {
      finishReviewed(waiting, accepted);
    }
  }

  async function save(): Promise<NoteVersion> {
    clearTimeout(timer);
    if (pendingWrite) {
      await pendingWrite;
      return save();
    }
    if (!saved) throw new Error('笔记尚未加载');
    if (view.conflict) throw new Error('请先核对并合并另一个窗口的修改');
    if (view.body === saved.body && !uncertainWrite) {
      if (view.status === 'saved') return saved;
      clearRecovery();
      update({ body: saved.body, status: 'saved' });
      return saved;
    }
    const outgoing = { body: view.body, baseRevision: saved.revision };
    update({ ...view, status: 'saving' });
    pendingWrite = (async () => {
      const result = await write(client ? {...outgoing,client} : outgoing);
      uncertainWrite = false;
      if (!result.saved && view.body !== result.note.body) {
        update({ body: view.body, status: 'conflict', conflict: result.note });
        retain(outgoing.baseRevision);
        throw new Error('笔记已在另一个窗口更新，本窗口内容已保留');
      }
      saved = result.note;
      if (view.body === saved.body) {
        clearRecovery();
        update({ body: saved.body, status: 'saved' });
      } else {
        update({ body: view.body, status: 'editing' });
        retain(saved.revision);
      }
    })();
    try {
      await pendingWrite;
    } catch (error) {
      if (!view.conflict) {
        uncertainWrite = true;
        update({ body: view.body, status: 'failed', message: error instanceof Error ? error.message : '保存失败' });
        retain(outgoing.baseRevision);
      }
      throw error;
    } finally {
      finishWrite();
    }
    return save();
  }

  return {
    load, edit, save, applyReviewed,
    async append(text:string) {
      while (pendingWrite) await pendingWrite;
      if (!saved || view.conflict) throw new Error('请先完成笔记加载或处理编辑冲突');
      if (!client && view.status !== 'saved') throw new Error('请先保存当前笔记，再插入内容');
      const body=view.body+(view.body?'\n\n':'')+text;
      if (body.length>MAX_NOTE_CHARS) throw new Error(`笔记最多支持 ${MAX_NOTE_CHARS} 字符`);
      if (!client) {
        // Serialize shortcuts with saves. Do not put a rejected excerpt in
        // recovery. Edits typed during the request still belong to the user.
        const before = saved;
        pendingWrite = write({body,baseRevision:before.revision}).then(result => {
          if (!result.saved && result.note.body !== body) {
            load(result.note);
            throw new Error('笔记已更新，请重新插入');
          }
          saved = result.note;
          if (view.body === before.body) {
            clearRecovery();
            update({body:saved.body,status:'saved'});
          } else {
            const combined = view.body + (view.body ? '\n\n' : '') + text;
            if (combined.length > MAX_NOTE_CHARS) {
              update({body:view.body,status:'conflict',conflict:saved});
            } else {
              update({body:combined,status:'editing'});
            }
            retain(saved.revision);
          }
        });
        try { await pendingWrite; }
        finally {
          finishWrite();
          if (view.status === 'saving') update({body:view.body,status:'editing'});
          queueSave();
        }
        return;
      }
      edit(body);
      await save();
    },
    setEditClient(value?:string) { client=value; },
    getSnapshot: () => view,
    revision: () => saved?.revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate() {
      active = true;
      queueSave();
      return () => {
        active = false;
        clearTimeout(timer);
        if (view.status === 'editing' || view.status === 'saving') void save().catch(() => {});
      };
    },
    async saveMerged() {
      if (view.conflict) {
        saved = view.conflict;
        uncertainWrite = false;
        update({ body: view.body, status: 'editing' });
        retain(saved.revision);
      }
      return save();
    },
    async publicationRevision() {
      const reviewedBody = view.body;
      if (!reviewedBody.trim()) throw new Error('笔记内容为空');
      const savedVersion = await save();
      if (savedVersion.body !== reviewedBody) throw new Error('笔记已改变，请核对后重新发布');
      return savedVersion.revision;
    },
  };
}

export async function insertNoteAnnotation(editor: ReturnType<typeof createNoteEditor>, anchor: Pick<Anchor,'imageAsset'|'exact'|'page'>, comment: string, en = false) {
  return editor.append(annotationMarkdown(anchor,comment,en));
}

export function annotationMarkdown(anchor: Pick<Anchor,'imageAsset'|'exact'|'page'>, comment: string, en = false) {
  const {imageAsset, page} = anchor;
  const caption = page ? (en ? 'Page ' + page + ' snapshot' : '第 ' + page + ' 页截图') : (en ? 'Reading snapshot' : '阅读截图');
  // Preserve selected prose as a quote, not executable Markdown links or embeds.
  const quote = imageAsset ? '![' + caption + '](assets/' + imageAsset + ')' :
    anchor.exact.trim() && '> ' + (page ? 'p.' + page + ' · ' : '') +
      anchor.exact.trim().replace(/[\\`*_\[\]<>~$|]/g, '\\$&').replace(/\r\n?|\n/g, '\n> ');
  const text = [quote, comment.trim()].filter(Boolean).join('\n\n');
  if (!text) throw new Error(en ? 'This annotation is empty.' : '没有可插入的批注内容');
  return text;
}

export async function appendNoteText(editor: ReturnType<typeof createNoteEditor>, text: string) {
  return editor.append(text);
}
