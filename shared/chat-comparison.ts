export interface ChatComparison {
  title: string;
  options: string[];
  criteria: Array<{ label: string; values: string[] }>;
}

export function parseChatComparison(language: string, code: string): ChatComparison | undefined {
  if (language.toLowerCase() !== 'reading-compare' || code.length > 6_000) return;
  let value: unknown;
  try { value = JSON.parse(code); } catch { return; }
  if (!value || typeof value !== 'object') return;
  const { title, options, criteria } = value as Record<string, unknown>;
  const shortText = (item: unknown, max: number): item is string => typeof item === 'string' && !!item.trim() && item.length <= max;
  if (!shortText(title, 90) || !Array.isArray(options) || options.length < 2 || options.length > 3
    || !options.every(option => shortText(option, 55)) || new Set(options.map(option => option.trim())).size !== options.length
    || !Array.isArray(criteria) || !criteria.length || criteria.length > 6) return;
  const rows: ChatComparison['criteria'] = [];
  for (const row of criteria) {
    if (!row || !shortText(row.label, 48) || !Array.isArray(row.values) || row.values.length !== options.length
      || !row.values.every((entry: unknown) => shortText(entry, 280))) return;
    if (rows.some(item => item.label === row.label.trim())) return;
    rows.push({ label: row.label.trim(), values: row.values.map((entry: string) => entry.trim()) });
  }
  return { title: title.trim(), options: options.map(option => option.trim()), criteria: rows };
}
