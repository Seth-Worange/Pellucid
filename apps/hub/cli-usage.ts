import type { CliUsage } from '../../shared/protocol.ts';

const object = (value:unknown):Record<string, unknown> =>
  value && typeof value==='object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const tokens = (n:unknown):n is number => typeof n==='number' && Number.isSafeInteger(n) && n>=0;

// Read only the numeric telemetry actually supplied by a CLI. Never infer an
// account quota from costs or tokens, or combine unrelated model windows.
export function readCliUsage(raw:unknown, current:CliUsage) {
  const event=object(raw);
  if (event.type==='rate_limit_event') {
    const { utilization, resetsAt }=object(event.rate_limit_info);
    if (typeof utilization==='number' && utilization>=0 && utilization<=1 &&
        (resetsAt===undefined || (tokens(resetsAt) && resetsAt*1000>Date.now()))) {
      current.windows=[{remaining:Math.floor(100-utilization*100), ...(tokens(resetsAt) && {resetsAt})}];
    }
  }
  if (typeof event.type!=='string' || !['result','final','turn.completed'].includes(event.type)) return;
  const usage=object(event.usage);
  const models=Object.values(object(event.modelUsage));
  const model=models.length===1 ? object(models[0]) : {};
  const limit=usage.context_window ?? usage.contextWindow ?? model.contextWindow;
  const input=usage.input_tokens ?? model.inputTokens;
  const output=usage.output_tokens ?? model.outputTokens;
  const read=usage.cache_read_input_tokens ?? model.cacheReadInputTokens ?? 0;
  const write=usage.cache_creation_input_tokens ?? model.cacheCreationInputTokens ?? 0;
  const used=usage.total_tokens ?? (tokens(input) && tokens(output) && tokens(read) && tokens(write)
    ? input+output+read+write : undefined);
  if (tokens(used) && tokens(limit) && limit>0 && used<=limit && models.length<=1 &&
      (event.num_turns===undefined || event.num_turns===1)) current.context={used,limit};
}
