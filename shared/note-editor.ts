import { MAX_NOTE_CHARS, type NoteSaveResult, type NoteVersion } from './protocol.ts';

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

export function createNoteEditor(
  sourceId: string,
  recoveryStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'>,
  write: (draft: Recovery) => Promise<NoteSaveResult>,
) {
  const prefix = `pellucid-note-recovery:${sourceId}:`;
  const key = prefix + crypto.randomUUID();
  const listeners = new Set<() => void>();
  const ownedRecovery = new Map<string, string>();
  let view: NoteView = { body: '', status: 'loading' };
  let saved: NoteVersion | undefined;
  let deferred: NoteVersion | undefined;
  let pendingWrite: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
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
    if ((view.body !== saved.body || uncertainWrite) && view.body !== remote.body) {
      update({ body: view.body, status: 'conflict', conflict: remote });
      clearTimeout(timer);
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

  async function save(): Promise<NoteVersion> {
    clearTimeout(timer);
    if (pendingWrite) {
      await pendingWrite;
      return save();
    }
    if (!saved) throw new Error('笔记尚未加载');
    if (view.conflict) throw new Error('请先核对并合并另一个窗口的修改');
    if (view.body === saved.body && !uncertainWrite) {
      clearRecovery();
      update({ body: saved.body, status: 'saved' });
      return saved;
    }
    const outgoing = { body: view.body, baseRevision: saved.revision };
    update({ ...view, status: 'saving' });
    pendingWrite = (async () => {
      const result = await write(outgoing);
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
      pendingWrite = undefined;
      const remote = deferred;
      deferred = undefined;
      if (remote) load(remote);
    }
    return save();
  }

  return {
    load, edit, save,
    getSnapshot: () => view,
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

export function insertCandidateSelection(note: HTMLTextAreaElement, candidate: HTMLTextAreaElement, edit: (body: string) => void) {
  const selected = candidate.value.slice(candidate.selectionStart, candidate.selectionEnd);
  if (!selected.trim()) throw new Error('请先选中候选稿中要采纳的文字');
  const position = note.selectionEnd;
  const before = note.value.slice(0, position);
  const after = note.value.slice(position);
  const inserted = (before && !before.endsWith('\n') ? '\n\n' : '') + selected;
  edit(before + inserted + (after && !after.startsWith('\n') ? '\n\n' : '') + after);
  requestAnimationFrame(() => {
    if (!note.isConnected) return;
    note.focus();
    note.setSelectionRange(position + inserted.length, position + inserted.length);
  });
}
export async function insertNoteImage(editor: ReturnType<typeof createNoteEditor>, asset: string, caption: string, comment?: string) {
  const image = '![' + caption + '](assets/' + asset + ')';
  return appendNoteText(editor, image + (comment ? '\n\n' + comment : ''));
}

export async function appendNoteText(editor: ReturnType<typeof createNoteEditor>, text: string) {
  const draft = editor.getSnapshot();
  if (draft.conflict || draft.status === 'loading' || draft.status === 'unavailable') throw new Error('请先完成笔记加载或处理编辑冲突');
  editor.edit(draft.body + (draft.body ? '\n\n' : '') + text);
  await editor.save();
}
