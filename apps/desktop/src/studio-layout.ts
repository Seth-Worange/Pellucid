export const sections = ['annotations', 'questions', 'note'] as const;
export type Section = typeof sections[number];
export type StudioSelection = { primary: Section; pinned?: Section };

export function visibleSections(selection: StudioSelection, centerNote: boolean, allowSplit: boolean) {
  const allowed = (s: Section) => !centerNote || s !== 'note';
  const detached = allowSplit && selection.pinned && allowed(selection.pinned) ? selection.pinned : undefined;
  const tabs = sections.filter(s => allowed(s) && s !== detached);
  const section = tabs.includes(selection.primary) ? selection.primary
    : tabs.includes('questions') ? 'questions' : 'annotations';
  return { detached, tabs, section };
}

export function splitSection(current: Section, next: Section, detached?: Section): StudioSelection {
  if (detached && next === current) return { primary: detached, pinned: next };
  // A note dragged from clippings should open beside the conversation.
  const primary = next === 'note' ? 'questions'
    : next !== current ? current : next === 'questions' ? 'annotations' : 'questions';
  return { primary, pinned: next };
}

export function studioWidths(space: number, preferred: number, min: number, resized?: number, primary?: number) {
  // Leave a usable reader even when the library is resized after splitting.
  const max = space - 340;
  const defaultWidth = Math.min(max, Math.max(2 * min, Math.round(space * .63)));
  const total = Math.max(2 * min, Math.min(max, resized ?? defaultWidth));
  const half = Math.round(total / 2);
  const defaultPrimary = Math.max(min, Math.min(total - min, Math.max(half - 48, Math.min(half + 48, preferred))));
  const main = Math.max(min, Math.min(total - min, primary ?? defaultPrimary));
  return { canSplit: max >= 2 * min, max, defaultWidth, defaultPrimary, total, main };
}
