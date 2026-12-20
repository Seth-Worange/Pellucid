import {validProfile} from '../shared/account.ts';

// One SQLite Durable Object per deployment, shared by every account and device.
// Daily ceilings cover any R2 billing cycle, including a partial day at each end.
// Never credit uncertain writes, overwrites, retries, or deletions.
export const limits = Object.freeze({
  bytes: 8_000_000_000, ownerBytes: 800_000_000, writes: 2_000, reads: 12_000,
});
export const maxChunk = 5 * 1024 * 1024;
const valid = n => Number.isSafeInteger(n) && n >= 0;
const ownerId = id => typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const day = () => new Date().toISOString().slice(0,10);
const reply = (status, body) => Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
const dailyUsage = ({day,reads,writes,bytes}) => ({day,reads,writes,bytes});
const validUsage = value => value && validDay(value.day) && [value.bytes,value.writes,value.reads].every(valid);
const historyDays = 14;
const oldestDay = today => new Date(Date.parse(today) - (historyDays-1)*86_400_000).toISOString().slice(0,10);

function readHistory(kv,currentDay) {
  const entries = kv.get('daily-history') ?? [];
  if (!Array.isArray(entries) || entries.length >= historyDays || entries.some((entry,i) =>
      !validUsage(entry) || entry.day >= currentDay || (i>0 && entry.day <= entries[i-1].day))) return null;
  return entries;
}

// Count budget denials up to the cap per reason and UTC day. Saturation bounds
// additional writes even when a client continuously retries a rejected request.
const rejectionCap = 100;
const rejectionReasons = ['paused','reads','writes','storage'];
function readRejections(kv,today) {
  const counts = kv.get('rejections');
  if (counts == null || counts.day < today) return {day:today,paused:0,reads:0,writes:0,storage:0};
  if (counts?.day !== today || !rejectionReasons.every(reason => valid(counts[reason]) && counts[reason]<=rejectionCap)) return null;
  return counts;
}
function rejectReservation(kv,today,status,reason) {
  const counts = readRejections(kv,today);
  if (counts && counts[reason] < rejectionCap) {
    counts[reason]++;
    kv.put('rejections',counts);
  }
  return [status,{error:reason}];
}

// Only the Worker has this binding. No R2 or Supabase credentials are stored here.
export class FileBudget {
  constructor(ctx) { this.storage = ctx.storage; }

  async fetch(request) {
    const input = await request.json();
    const result = this.storage.transactionSync(() => {
      const kv = this.storage.kv;
      const today = day();
      const saved = kv.get('totals');
      // A missing namespace (e.g. after an accidental migration) fails closed.
      if (!saved && input.op !== 'initialize') return [503,{error:'uninitialized'}];
      const state = saved ?? {enabled:true,day:today,bytes:0,writes:0,reads:0};
      if (typeof state.enabled !== 'boolean' || !validUsage(state) || state.day > today) return [503,{error:'invalid budget'}];
      // Archive once on the first request of a new UTC day, including read-only
      // requests. Days without a recorded state are left absent from the series.
      if (state.day !== today) {
        const entries = readHistory(kv,state.day);
        if (!entries) return [503,{error:'invalid budget history'}];
        const oldest = oldestDay(today);
        kv.put('daily-history',[...entries,dailyUsage(state)].filter(entry=>entry.day>=oldest));
        Object.assign(state,{day:today,reads:0,writes:0});
        kv.put('totals',state);
      }
      if (input.op === 'initialize' && saved) return [409,{error:'already initialized'}];
      if (input.op === 'pause' || input.op === 'resume') state.enabled = input.op === 'resume';
      if (input.op==='summary') {
        if (!Array.isArray(input.owners) || input.owners.length>12 || !input.owners.every(ownerId)) return [400,{error:'invalid page'}];
        const accounts=input.owners.map(id=>({stored:kv.get('stored:'+id)??0,reserved:kv.get('owner:'+id)??0}));
        if (accounts.some(a=>!valid(a.stored)||!valid(a.reserved)||a.stored>a.reserved)) return [503,{error:'invalid budget'}];
        return [200,{usage:{...state,limits},accounts}];
      }
      if (input.op==='metrics') {
        const entries = readHistory(kv,today);
        const counts = readRejections(kv,today);
        if (!entries || !counts) return [503,{error:'invalid budget metrics'}];
        const {paused,reads,writes,storage}=counts;
        return [200,{
          usage:{...state,limits},
          days:[...entries.map(dailyUsage),dailyUsage(state)],
          rejections:{paused,reads,writes,storage,cap:rejectionCap},
        }];
      }
      if (['reserve','confirm','account','saveProfile'].includes(input.op) && !ownerId(input.owner))
        return [400,{error:'invalid owner'}];
      // A policy can lower a limit, never increase the immutable safety ceiling.
      const limit=input.limit===undefined ? limits.ownerBytes : Math.min(input.limit,limits.ownerBytes);
      if (!valid(limit) || !limit) return [503,{error:'invalid limit'}];
      if (['confirm','account','saveProfile'].includes(input.op)) {
        const id = input.owner;
        const reserved = kv.get('owner:'+id) ?? 0;
        const stored = kv.get('stored:'+id) ?? 0;
        if (!valid(reserved) || !valid(stored) || stored > reserved) return [503,{error:'invalid owner budget'}];
        if (input.op === 'confirm') {
          // PUTs can be repeated. Charge every reservation, but count a
          // successfully stored content-addressed object only once per owner.
          if (!/^[a-f0-9]{64}$/.test(input.key) || !valid(input.size) || !input.size || input.size > maxChunk)
            return [400,{error:'invalid confirmation'}];
          const key = 'object:'+id+':'+input.key;
          if (!kv.get(key)) {
            if (stored + input.size > reserved) return [503,{error:'missing reservation'}];
            kv.put(key,input.size);
            kv.put('stored:'+id,stored+input.size);
          }
          return [200,{confirmed:true}];
        }
        const key = 'profile:'+id;
        let profile = kv.get(key) ?? {revision:0,displayName:'',bio:'',avatar:null};
        if (!validProfile(profile)) return [503,{error:'invalid profile'}];
        if (input.op === 'saveProfile') {
          if (!validProfile(input.profile)) return [400,{error:'invalid profile'}];
          if (input.profile.revision !== profile.revision) return [409,{error:'profile changed'}];
          const edits = kv.get('edits:'+id);
          const count = edits?.day === today ? edits.count : 0;
          if (count >= 60) return [429,{error:'profile edit limit'}];
          profile = {...input.profile,revision:profile.revision+1};
          kv.put(key,profile);
          kv.put('edits:'+id,{day:today,count:count+1});
        }
        return [200,{profile,quota:{reserved,stored,limit}}];
      }
      if (input.op === 'reserve') {
        if (!state.enabled) return rejectReservation(kv,today,507,'paused');
        if (input.method === 'PUT') {
          if (!valid(input.size) || input.size === 0 || input.size > maxChunk) return [413,{error:'invalid size'}];
          const key = 'owner:' + input.owner;
          const used = kv.get(key) ?? 0;
          if (!valid(used)) return [503,{error:'invalid owner budget'}];
          if (state.writes >= limits.writes) return rejectReservation(kv,today,429,'writes');
          if (state.bytes + input.size > limits.bytes || used + input.size > limit)
            return rejectReservation(kv,today,507,'storage');
          state.bytes += input.size;
          state.writes++;
          kv.put(key, used + input.size);
        } else if (input.method === 'GET' || input.method === 'HEAD') {
          if (state.reads >= limits.reads) return rejectReservation(kv,today,429,'reads');
          state.reads++;
        } else return [405,{error:'method'}];
      } else if (!['initialize','pause','resume','usage'].includes(input.op)) return [400,{error:'operation'}];
      if (input.op !== 'usage') kv.put('totals',state);
      return [200,input.op === 'reserve' ? {reserved:true} : { ...state,limits }];
    });
    return reply(...result);
  }
}
