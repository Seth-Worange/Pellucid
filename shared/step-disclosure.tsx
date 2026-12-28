import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

// A live answer and its saved turn mount different React trees. Carry only
// manually collapsed steps across that handoff, scoped to the current chat.
const Collapsed = createContext<Map<string, Set<string>> | null>(null);
export const StepTurn = createContext<string | undefined>(undefined);

export function StepHistory({ turns, pendingId, children }: {
  turns: readonly { id?: string }[]; pendingId?: string; children: ReactNode;
}) {
  const [closed] = useState(() => new Map<string, Set<string>>());
  useEffect(() => {
    if (!closed.size) return;
    const ids = new Set(turns.map(turn => turn.id));
    for (const id of closed.keys()) if (id !== pendingId && !ids.has(id)) closed.delete(id);
  }, [closed, turns, pendingId]);
  return <Collapsed.Provider value={closed}>
    <StepTurn.Provider value={pendingId}>{children}</StepTurn.Provider>
  </Collapsed.Provider>;
}

export function useStepDisclosure() {
  const closed = useContext(Collapsed);
  const id = useContext(StepTurn);
  return (key: string) => {
    if (!id || !closed) return { open: true };
    return {
      open: !closed.get(id)?.has(key),
      onToggle({ currentTarget }: { currentTarget: HTMLDetailsElement }) {
        const saved = closed.get(id);
        if (!currentTarget.open) closed.set(id, (saved ?? new Set<string>()).add(key));
        else if (saved?.delete(key) && !saved.size) closed.delete(id);
      },
    };
  };
}
