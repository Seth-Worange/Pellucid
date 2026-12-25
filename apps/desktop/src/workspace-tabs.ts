// One editor, chat and save guard per source. The tab strip can show both views.
const prefix = 'note:';
export const tabKey = (id: string, note: boolean) => note ? prefix + id : id;
export const isNoteKey = (key: string) => key.startsWith(prefix);
export const tabSource = (key: string) => isNoteKey(key) ? key.slice(prefix.length) : key;
export const tabSessionKey = 'pellucid-workspace-tabs';

type Tabs = {
  keys: string[];
  selected: string | null;
  // Preserve the most recently viewed tab of each source without mounting restored siblings.
  visited: Set<string>;
};
type Action =
  | { type: 'open'; key: string | null }
  | { type: 'close'; key: string; whole?: boolean; preferred?: string }
  | { type: 'removeNote'; id: string }
  | { type: 'restore'; available: ReadonlyMap<string, unknown> };

function select(state: Tabs, key: string | null): Tabs {
  if (state.selected === key) return state;
  if (!key) return { ...state, selected: null };
  const keys = state.keys.includes(key) ? state.keys : [...state.keys, key];
  const visited = new Set(state.visited);
  visited.delete(key);
  visited.add(key);
  return { keys, selected: key, visited };
}

export function restoreTabs(storage: Pick<Storage, 'getItem'>): Tabs {
  function read(key: string) {
    try { return JSON.parse(storage.getItem(key) || 'null'); } catch { return null; }
  }
  const list = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && !!tabSource(item)) : [];
  const saved = read(tabSessionKey);
  const legacyNotes = new Set(saved ? [] : list(read('pellucid-note-tabs')));
  const keys = saved ? list(saved.keys) : list(read('pellucid-open-tabs')).map(id => tabKey(id, legacyNotes.has(id)));
  const active = saved ? saved.selected : storage.getItem('pellucid-last-source');
  return select({ keys: [...new Set(keys)], selected: null, visited: new Set() },
    typeof active === 'string' && tabSource(active) ? tabKey(active, legacyNotes.has(active)) : null);
}

export function workspaceTabs(state: Tabs, action: Action): Tabs {
  if (action.type === 'open') return select(state, action.key);
  if (action.type === 'restore') {
    const keys = state.keys.filter(key => action.available.has(tabSource(key)));
    if (keys.length === state.keys.length) return state;
    const visited = new Set([...state.visited].filter(key => action.available.has(tabSource(key))));
    return { keys, visited, selected: state.selected && keys.includes(state.selected) ? state.selected : null };
  }
  if (action.type === 'removeNote') {
    const key = tabKey(action.id, true);
    if (!state.keys.includes(key)) return state;
    const keys = state.keys.includes(action.id) ? state.keys.filter(item => item !== key)
      : state.keys.map(item => item === key ? action.id : item);
    const visited = new Set(state.visited);
    if (visited.delete(key)) visited.add(action.id);
    return { keys, visited, selected: state.selected === key ? action.id : state.selected };
  }
  const { key, whole, preferred } = action;
  const id = tabSource(key);
  const remove = (item: string) => whole ? tabSource(item) === id : item === key;
  const index = state.keys.findIndex(remove);
  if (index < 0) return state;
  const keys = state.keys.filter(item => !remove(item));
  const visited = new Set([...state.visited].filter(item => !remove(item)));
  const next = { ...state, keys, visited };
  if (!state.selected || !remove(state.selected)) return next;
  const sibling = keys.find(item => tabSource(item) === id);
  const partner = preferred ? [...visited].findLast(item => tabSource(item) === preferred) : undefined;
  return select(next, sibling ?? partner ?? keys[index] ?? keys[index - 1] ?? null);
}
