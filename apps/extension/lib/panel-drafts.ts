import type { ChatSelection } from '../../../shared/protocol.ts';

type Draft = { question: string; selection?: ChatSelection };

// One panel can switch between several saved conversations and a temporary
// one. Keep their unsent text and local attachments together for its lifetime.
export function createPanelDrafts() {
  const parked = new Map<string, Draft>();
  let active: string | undefined;
  return {
    parked,
    retainSaved(scopes: Set<string>) {
      const previousSize = parked.size;
      for (const key of parked.keys()) if (key !== 'temporary' && !scopes.has(key)) parked.delete(key);
      return parked.size !== previousSize;
    },
    switchTo(scope: string, current: Draft): Draft | undefined {
      if (scope === active) return;
      const previous = active;
      active = scope;
      // A page selection may arrive before the initial reading has loaded.
      if (!previous) return;
      if (current.question || current.selection) parked.set(previous, current);
      const next = parked.get(scope);
      parked.delete(scope);
      // Like desktop, carry the current draft into an empty temporary chat.
      // Temporary edits never replace a saved conversation's draft.
      return next ?? (scope === 'temporary' ? current : { question: '' });
    },
    canRestore(scope: string, question: string, hasAttachments: boolean) {
      return active === scope && !question.trim() && !hasAttachments;
    },
  };
}
