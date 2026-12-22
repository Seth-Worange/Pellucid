import { avatarSize, validProfile, type AccountData, type Profile } from '../../../shared/account.ts';
import type { CloudStatus } from '../../../shared/cloud-sync.ts';

const graphemes = new Intl.Segmenter(undefined, {granularity:'grapheme'});
export const initial = (name:string) => graphemes.segment(name).containing(0)?.segment.toUpperCase() || '';

type Badge = {
  session?:string;
  plan?:CloudStatus['plan'];
  profileSession?:string;
  fallback:string;
  name?:string;
  pixels?:string|null;
  revision?:number;
};
let badge:Badge|undefined;
let statusSnapshot:{token:string;value:CloudStatus;at:number}|undefined;
// Only for the first paint of account settings. Never reuse a sign-in attempt,
// another Hub's state, or the previous user's controls after a session change.
export function cachedStatus(token:string) {
  const saved=statusSnapshot;
  return saved && saved.token===token && saved.value.authSession===badge?.session &&
    Date.now()-saved.at<30_000 ? saved.value : undefined;
}
export function rememberStatus(token:string,value?:CloudStatus) {
  updateTitleAccount(value);
  statusSnapshot=value?.authSession && value.email && !value.mail && !value.oauthPending
    ? {token,value,at:Date.now()} : undefined;
}
const listeners = new Set<()=>void>();
export const subscribeAccount = (notify:()=>void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};
export const titleAccount = () => badge;

// The title bar and the editor share a tiny, session-scoped decoded thumbnail.
let thumbnail:{pixels:string;image:ImageData}|undefined;
export function portraitImage(pixels:string) {
  if (thumbnail?.pixels===pixels) return thumbnail.image;
  const raw=atob(pixels);
  const rgba=new Uint8ClampedArray(raw.length);
  for (let i=0;i<raw.length;i++) rgba[i]=raw.charCodeAt(i);
  const image=new ImageData(rgba,avatarSize,avatarSize);
  if (badge?.pixels===pixels) thumbnail={pixels,image};
  return image;
}

let cached:{session:string;data:AccountData;at:number}|undefined;
export const cachedAccount = (session?:string) => session && cached?.session===session ? cached.data : undefined;
export function rememberAccount(session:string,data:AccountData) {
  if (badge?.profileSession!==session || !validProfile(data.profile) || data.profile.revision<(badge.revision??0)) return;
  const current=cachedAccount(session);
  // Membership is refreshed independently. Do not replay a stale plan when
  // reopening settings or when a later write returns only the profile.
  cached={session,data:{...current,profile:data.profile,quota:data.quota,
    passwordSet:data.passwordSet??current?.passwordSet,textUsage:data.textUsage??current?.textUsage},at:Date.now()};
  updateTitlePortrait(session,data.profile);
}
export function invalidateAccount(session:string) {
  if (cached?.session===session) cached=undefined;
  if (pending?.session===session) pending=undefined;
}
export function passwordSaved(session:string) {
  if (cached?.session===session) cached.data={...cached.data,passwordSet:true};
}

export function updateTitleAccount(status?:Pick<CloudStatus,'authSession'|'profileSession'|'email'|'plan'|'portrait'|'restoring'>) {
  const session = status?.email ? status.authSession : undefined;
  const profileSession = session ? status?.profileSession : undefined;
  const portrait=status?.portrait;
  if (!session && !badge && !portrait) return;
  if (session && session===badge?.session && profileSession===badge?.profileSession) {
    if (!badge || badge.plan===status?.plan) return;
    badge={...badge,plan:status?.plan};
  } else {
    cached=undefined;
    pending=undefined;
    statusSnapshot=undefined;
    thumbnail=undefined;
    // The encrypted thumbnail is decorative only. A real session always revalidates it.
    badge = session && status?.email ? {session,profileSession,plan:status.plan,fallback:initial(status.email),pixels:portrait?.pixels}
      : status?.restoring && portrait ? {fallback:'',pixels:portrait.pixels,plan:portrait.plan} : undefined;
  }
  listeners.forEach(notify=>notify());
}

export function updateTitlePortrait(session:string,profile:Profile) {
  // Never paint a previous account or replace an edit with a slower initial read.
  if (badge?.profileSession!==session || !validProfile(profile) || (badge.revision ?? -1)>=profile.revision) return;
  if (badge.pixels!==profile.avatar) thumbnail=undefined;
  badge = {...badge,name:profile.displayName,pixels:profile.avatar,revision:profile.revision};
  listeners.forEach(notify=>notify());
}

// Reuse this session's thumbnail immediately. Revalidate after a minute or
// when an explicit refresh, write or sync makes the counters stale.
export type AccountApi = <T>(path:string,token:string,body?:unknown)=>Promise<T>;
let pending:{session:string;request:Promise<AccountData>}|undefined;
export function readAccount(api:AccountApi,token:string,session:string,force=false) {
  if (!force && cached?.session===session && Date.now()-cached.at<60_000) return Promise.resolve(cached.data);
  if (!force && pending?.session===session) return pending.request;
  const request = api<AccountData>('/v1/cloud/profile',token,{session,includeInfo:true}).then(data=>{
    if (pending?.request===request) rememberAccount(session,data);
    return cachedAccount(session)??data;
  }).finally(()=>{
    if (pending?.request===request) pending=undefined;
  });
  pending = {session,request};
  return request;
}
