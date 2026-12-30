import type { CliUsage } from '../../../shared/protocol.ts';

export type ChatUsage = CliUsage & { previous?: boolean };

// A new question invalidates the lookup ID, not the last visible measurement.
export function startUsage(current?: ChatUsage): ChatUsage | undefined {
  if (!current) return;
  const {context, turnInput, windows} = current;
  return {context, turnInput, windows, previous: !!context || turnInput !== undefined};
}

// The account and token events arrive independently, in either order.
export function mergeUsage(current: ChatUsage | undefined, update?: CliUsage): ChatUsage {
  if (!update) return current ?? {};
  const next: ChatUsage = {...current};
  if (update.sampleId) next.sampleId = update.sampleId;
  if (update.windows?.length) next.windows = update.windows;
  if (update.context) {
    next.context = update.context;
    delete next.turnInput;
    delete next.previous;
  } else if (update.turnInput !== undefined) {
    next.turnInput = update.turnInput;
    delete next.context;
    delete next.previous;
  }
  return next;
}
