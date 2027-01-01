import type { DatabaseSync } from 'node:sqlite';
import { CHAT_EXCERPT } from '../../shared/history-window.ts';
import { MAX_CARD_TURNS, type Citation, type Question, type Turn } from '../../shared/protocol.ts';
import { conversationAccess, exchangeCost, MAX_RECENT_CHARS } from './conversation-window.ts';

// Read-only conversation access for the prompt planner and its tools.
export function openConversationHistory(db: DatabaseSync) {
  const recent = `SELECT id, substr(question,1,${CHAT_EXCERPT.question}) AS question,
    substr(answer,1,${CHAT_EXCERPT.answer}) AS answer FROM turns WHERE source_id = ? AND session_id IS ?`;
  const newest = db.prepare(recent + ' ORDER BY rowid DESC');
  const throughTarget = db.prepare(recent + ` AND rowid <= (
    SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?
  ) ORDER BY rowid DESC`);

  // Scan cheap text projections before decoding citations and revisions.
  // Regeneration includes the target for revision lookup but never later turns.
  function recentTurnIds(id: string, input: Partial<Question>) {
    const session = input.sessionId ?? null;
    const target = input.replaceTurnId;
    if (input.ephemeral || (!target && (input.includeHistory === false || input.generateImage))) return [];
    // A captioned attachment starts a new subject. A prior answer can still
    // be needed for an explicit comparison, a retry or a note edit.
    if (!target && (input.mode ?? 'qa') === 'qa' && !input.noteDraft && input.question && input.selection &&
        !conversationAccess(input)) return [];
    const rows = target ? throughTarget.iterate(id, session, target, id, session) : newest.iterate(id, session);
    const ids: string[] = [];
    let spent = 0;
    for (const row of rows) {
      if (row.id !== target) {
        if (input.mode === 'distill') {
          if (ids.length >= MAX_CARD_TURNS + (target ? 1 : 0)) break;
        } else {
          spent += exchangeCost({ question: String(row.question), answer: String(row.answer) }, spent).cost;
          if (spent > MAX_RECENT_CHARS) break;
        }
      }
      ids.push(String(row.id));
    }
    return ids;
  }

  // Text only, newest first. The caller stops at its local scan budget.
  function *historyBefore(sourceId: string, sessionId: string | undefined, beforeId: string) {
    const rows = db.prepare(`SELECT substr(question,1,${CHAT_EXCERPT.question}) AS question, substr(answer,1,${CHAT_EXCERPT.answer}) AS answer,
        selection IS NOT NULL AND selection <> 'null' AS attached
      FROM turns WHERE source_id = ? AND session_id IS ?
        AND rowid < (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?)
      ORDER BY rowid DESC`).iterate(sourceId, sessionId ?? null, beforeId, sourceId, sessionId ?? null);
    for (const row of rows) {
      if (row.attached) break;
      yield { question: String(row.question), answer: String(row.answer) };
    }
  }

  // Only inspect active citations in this conversation, never past answers
  // or inactive revisions. A retry must not see pages cited after its turn.
  function citedPageVersions(sourceId: string, pageOrigin: string, sessionId?: string, before?: string) {
    const rows = db.prepare(`SELECT citations FROM turns WHERE source_id = ? AND session_id IS ?
      AND (? IS NULL OR rowid < (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?))
      ORDER BY rowid DESC LIMIT 24`).all(sourceId, sessionId ?? null, before ?? null, before ?? null, sourceId, sessionId ?? null);
    const pages = new Map<string, string>();
    for (const row of rows) {
      for (const { kind, anchor, versionId, sourceId: origin } of JSON.parse(String(row.citations)) as Citation[]) {
        if ((kind !== 'document' && kind !== 'selection') || !anchor?.pageUrl || anchor.note || anchor.chat ||
            (origin && origin !== sourceId) || pages.has(versionId)) continue;
        // Navigating to another site in the same tab must not mix chapters.
        const page = URL.parse(anchor.pageUrl);
        if (!page || page.username || page.password || page.origin !== pageOrigin) continue;
        pages.set(versionId, anchor.pageUrl);
        if (pages.size >= 6) return pages;
      }
    }
    return pages;
  }

  // Resolve the subject just before the recent window without loading older
  // answers or revisions. Never skip a newer selection to find a matching one.
  function selectionBefore(sourceId: string, sessionId: string | undefined, beforeTurnId: string) {
    const row = db.prepare(`SELECT selection, citations FROM turns
      WHERE source_id = ? AND session_id IS ? AND selection IS NOT NULL AND selection <> 'null'
        AND rowid < (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?)
      ORDER BY rowid DESC LIMIT 1`).get(sourceId, sessionId ?? null, beforeTurnId, sourceId, sessionId ?? null);
    if (row) return {
      selection: JSON.parse(String(row.selection)) as Turn['selection'],
      citations: JSON.parse(String(row.citations)) as Citation[],
    };
  }

  // Freeze ordinals when the request starts, so deletions during inference
  // cannot shift a lookup to the adjacent answer. Transfer one packed column
  // from the covering index, decoding it only on the first distant lookup.
  const cutoff = db.prepare('SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?');
  const subject = db.prepare(`SELECT rowid FROM turns WHERE source_id = ? AND session_id IS ?
    AND selection IS NOT NULL AND selection <> 'null' AND rowid < ? ORDER BY rowid DESC LIMIT 1`);
  const positions = db.prepare(`SELECT json_group_array(pos) AS slots FROM (
    SELECT rowid AS pos FROM turns WHERE source_id = ? AND session_id IS ?
    AND rowid >= ? AND rowid < ? ORDER BY rowid DESC
  )`);
  const lookup = db.prepare(`SELECT id, question, answer, citations FROM turns
    WHERE rowid = ? AND source_id = ? AND session_id IS ?
    AND EXISTS (SELECT 1 FROM turns WHERE id = ? AND rowid = ? AND source_id = ? AND session_id IS ?)`);
  function olderPositions(sourceId: string, session: string | null, beforeId: string, sameSubject: boolean) {
    const first = cutoff.get(beforeId, sourceId, session)?.rowid;
    if (first == null) return;
    const start = sameSubject ? subject.get(sourceId, session, first)?.rowid : undefined;
    const packed = String(positions.get(sourceId, session, start ?? 0, first)!.slots);
    let slots: number[] | undefined;
    return (index: number) => {
      const slot = (slots ??= JSON.parse(packed) as number[])[index];
      if (slot === undefined) return;
      return lookup.get(slot, sourceId, session, beforeId, first, sourceId, session);
    };
  }

  function conversationReader(sourceId: string, sessionId: string | undefined, recent: Turn[], access: 'subject' | 'session' = 'subject') {
    const boundary = access === 'subject' ? recent.findLastIndex(turn => turn.selection) : -1;
    const older = boundary < 0 && recent.length ? olderPositions(sourceId, sessionId ?? null, recent[0]!.id, access === 'subject') : undefined;
    return (turnsBack: number) => {
      if (!Number.isSafeInteger(turnsBack) || turnsBack < 1) return;
      if (boundary >= 0 && turnsBack > recent.length - boundary) return;
      if (turnsBack <= recent.length) return recent.at(-turnsBack);
      const row = older?.(turnsBack - recent.length - 1);
      if (!row) return;
      return { id: String(row.id), question: String(row.question), answer: String(row.answer),
        citations: JSON.parse(String(row.citations)) as Citation[] };
    };
  }

  return { recentTurnIds, historyBefore, selectionBefore, citedPageVersions, conversationReader };
}
