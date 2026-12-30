import type { CliProtocol, CliUsage } from '../../shared/protocol.ts';

const object = (value:unknown):Record<string, unknown> =>
  value && typeof value==='object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const tokens = (n:unknown):n is number => typeof n==='number' && Number.isSafeInteger(n) && n>=0;

const QUOTA_TTL = 15_000;
type Windows = NonNullable<CliUsage['windows']>;

// Context belongs to one ephemeral CLI request. Quota belongs to the account.
// Keep only numeric reports in this Hub instance, never prompts or credentials.
export function createUsageReader(readQuota: () => Promise<CliUsage['windows']>, now = Date.now) {
  const reports = new Map<string, {scope: string; usage: CliUsage}>();
  let recent: {scope:string; windows:Windows; until:number} | undefined;
  let checking: {scope:string; promise:Promise<Windows | undefined>} | undefined;
  function remember(scope:string, windows:Windows) {
    // Never keep a pre-reset value past the first reset in the report.
    const until = Math.min(now()+QUOTA_TTL, ...windows.map(w => w.resetsAt ? w.resetsAt*1000 : Infinity));
    recent = {scope, windows, until};
  }
  function quota(scope:string) {
    if (recent?.scope===scope && now()<recent.until) return recent.windows;
    if (checking?.scope===scope) return checking.promise;
    const before = recent;
    const promise = readQuota().catch(()=>undefined).then(windows=>{
      // A live turn can report a newer account snapshot while a CLI is starting.
      if (recent!==before && recent?.scope===scope && now()<recent.until) return recent.windows;
      if (checking?.promise===promise && windows?.length && recent===before) remember(scope,windows);
      return windows;
    }).finally(()=>{ if (checking?.promise===promise) checking=undefined; });
    checking={scope,promise};
    return promise;
  }
  return {
    record(sampleId: string, scope: string, update: CliUsage) {
      const report = reports.get(sampleId);
      const prior = report?.scope===scope ? report.usage : undefined;
      const usage = {...prior, ...update, sampleId};
      if (update.windows?.length) remember(scope,update.windows);
      if (usage.context) {
        // Some Codex events omit the limit, even within the same request.
        if (!usage.context.limit && prior?.context?.limit) usage.context={...usage.context,limit:prior.context.limit};
        delete usage.turnInput;
      }
      reports.delete(sampleId);
      reports.set(sampleId, {scope, usage});
      if (reports.size > 64) reports.delete(reports.keys().next().value!);
      return usage;
    },
    async read(protocol: CliProtocol, scope: string, sampleId?: string) {
      // A click and a timer can overlap, including across open chat panes.
      const windows = protocol === 'codex-cli' ? await quota(scope) : undefined;
      const report = sampleId && reports.get(sampleId);
      const usage = report && report.scope === scope ? {...report.usage} : {};
      if (protocol === 'codex-cli') usage.windows = windows;
      return usage;
    },
  };
}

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
  const limit=usage.context_window ?? usage.contextWindow ?? usage.model_context_window ?? model.contextWindow;
  const input=usage.input_tokens ?? usage.inputTokens ?? model.inputTokens;
  const output=usage.output_tokens ?? usage.outputTokens ?? model.outputTokens;
  const read=usage.cache_read_input_tokens ?? model.cacheReadInputTokens ?? 0;
  const write=usage.cache_creation_input_tokens ?? model.cacheCreationInputTokens ?? 0;
  const used=usage.total_tokens ?? usage.totalTokens ?? (tokens(input) && tokens(output) && tokens(read) && tokens(write)
    ? input+output+read+write : undefined);
  if (tokens(used) && tokens(limit) && limit>0 && used<=limit && models.length<=1 &&
      (event.num_turns===undefined || event.num_turns===1)) {
    current.context={used,limit};
    delete current.turnInput;
  } else if (event.type==='turn.completed' && tokens(input) && !current.context && models.length<=1) {
    // Codex exec reports aggregate input, which is not a context window.
    current.turnInput=input;
  }
}
