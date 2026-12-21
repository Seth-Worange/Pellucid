import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { UserRound } from 'lucide-react';
import { avatarSize } from '../../../shared/account.ts';
import { initial, readAccount, subscribeAccount, titleAccount, updateTitlePortrait, type AccountApi } from './account-profile.ts';
import { L, type Locale } from './i18n.ts';

export function Portrait({name,pixels}:{name:string;pixels?:string|null}) {
  const canvas=useRef<HTMLCanvasElement>(null);
  useLayoutEffect(()=>{
    if (!pixels || !canvas.current) return;
    const rgba=Uint8ClampedArray.from(atob(pixels),c=>c.charCodeAt(0));
    canvas.current.getContext('2d')?.putImageData(new ImageData(rgba,avatarSize,avatarSize),0,0);
  },[pixels]);
  return pixels ? <canvas width={avatarSize} height={avatarSize} ref={canvas}/> : initial(name);
}

type TitleAccountProps = {
  locale:Locale; api:AccountApi; token:string;
  open:(signedIn:boolean)=>void; warm:(signedIn:boolean)=>void;
};

export function TitleAccount({locale,api,token,open,warm}:TitleAccountProps) {
  const user=useSyncExternalStore(subscribeAccount,titleAccount);
  const session=user?.revision===undefined ? user?.profileSession : undefined;
  useEffect(()=>{
    if (!session) return;
    let active=true;
    const load=()=>void readAccount(api,token,session).then(({profile})=>{
      if (active) updateTitlePortrait(session,profile);
    }).catch(()=>{}); // Initials are usable offline. Retry on reconnect, never on a status poll.
    load();
    window.addEventListener('online',load);
    return ()=>{active=false;window.removeEventListener('online',load);};
  },[api,token,session]);
  const plan=user?.plan??'free';
  const label=user ? L(locale,'账户','Account')+(user.name ? ' · '+user.name : '')+' · '+({free:'Free',plus:'Plus',pro:'Pro'})[plan] : L(locale,'登录 Pellucid','Sign in to Pellucid');
  return <button type="button" className="title-account" data-plan={user && plan} data-liquid-glass="navigation" aria-label={label} title={label}
    aria-haspopup="dialog" onClick={()=>open(!!user)} onPointerEnter={()=>warm(!!user)} onFocus={()=>warm(!!user)}>
    {user ? <span aria-hidden="true"><Portrait name={user.name || user.fallback} pixels={user.pixels}/></span>
      : <UserRound size={17} strokeWidth={1.8} aria-hidden="true"/>}
  </button>;
}
