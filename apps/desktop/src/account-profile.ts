import { validProfile, type AccountData, type Profile } from '../../../shared/account.ts';
import type { CloudStatus } from '../../../shared/cloud-sync.ts';

const graphemes = new Intl.Segmenter(undefined, {granularity:'grapheme'});
export const initial = (name:string) => graphemes.segment(name).containing(0)?.segment.toUpperCase() || '';

type Badge = {
  session:string;
  profileSession?:string;
  fallback:string;
  name?:string;
  pixels?:string|null;
  revision?:number;
};
let badge:Badge|undefined;
const listeners = new Set<()=>void>();
export const subscribeAccount = (notify:()=>void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};
export const titleAccount = () => badge;

export function updateTitleAccount(status?:Pick<CloudStatus,'authSession'|'profileSession'|'email'>) {
  const session = status?.email ? status.authSession : undefined;
  const profileSession = session ? status?.profileSession : undefined;
  if (session===badge?.session && profileSession===badge?.profileSession) return;
  badge = session && status?.email ? {session,profileSession,fallback:initial(status.email)} : undefined;
  listeners.forEach(notify=>notify());
}

export function updateTitlePortrait(session:string,profile:Profile) {
  // Never paint a previous account or replace an edit with a slower initial read.
  if (badge?.profileSession!==session || !validProfile(profile) || (badge.revision ?? -1)>=profile.revision) return;
  badge = {...badge,name:profile.displayName,pixels:profile.avatar,revision:profile.revision};
  listeners.forEach(notify=>notify());
}

// A restored session and the settings card may request the same thumbnail at
// once. Share only the pending read. Writes and explicit refreshes bypass it.
export type AccountApi = <T>(path:string,token:string,body?:unknown)=>Promise<T>;
let pending:{session:string;request:Promise<AccountData>}|undefined;
export function readAccount(api:AccountApi,token:string,session:string) {
  if (pending?.session===session) return pending.request;
  const request = api<AccountData>('/v1/cloud/profile',token,{session}).finally(()=>{
    if (pending?.request===request) pending=undefined;
  });
  pending = {session,request};
  return request;
}
