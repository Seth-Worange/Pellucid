export type Side = 'left' | 'right' | 'top' | 'bottom' | 'replace' | 'swap';
type Pair = { ids: [string, string]; stacked?: boolean };

// Only an existing view can rearrange the pair. New sources always replace a slot.
export function comparisonDrop(stacked: boolean, canUseColumns: boolean, same: boolean, x: number, y: number): Side | undefined {
  if (stacked && canUseColumns) {
    if (x < .24) return 'left';
    if (x > .76) return 'right';
  } else if (!stacked) {
    if (y < .24) return 'top';
    if (y > .76) return 'bottom';
  }
  return same ? undefined : 'swap';
}

export function placeReader(pair: Pair, from: string, to: string, side: Side): Pair {
  const [a, b] = pair.ids;
  if (side === 'replace') return { ...pair, ids: to === a ? [from, b] : [a, from] };
  if (side === 'swap') return { ...pair, ids: [b, a] };
  const other = from === a ? b : a;
  return {
    ids: side === 'left' || side === 'top' ? [from, other] : [other, from],
    stacked: side === 'top' || side === 'bottom',
  };
}

export function splitPercent(value: number, size: number, stacked: boolean) {
  const min = Math.min(50, (stacked ? 180 : 284) * 100 / Math.max(1, size));
  return Math.max(min, Math.min(100 - min, value));
}
