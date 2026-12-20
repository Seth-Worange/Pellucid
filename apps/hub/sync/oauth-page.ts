import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';

export type LoginOutcome = 'success' | 'oauthFailed' | 'oauthCancelled' | 'invite' | 'oauthTimeout' | 'identityTaken';
export type LoginLocale = 'zh' | 'en';

const copy = {
  zh: {
    waiting: ['正在登录 Pellucid', '请稍候，正在确认登录。'],
    success: ['已登录 Pellucid', '可以关闭此标签页，回到应用继续阅读。'],
    oauthFailed: ['登录未完成', '请返回 Pellucid 重试。'],
    oauthCancelled: ['已取消登录', '可以关闭此标签页。'],
    invite: ['需要内测邀请', '请返回 Pellucid，使用受邀邮箱登录。'],
    oauthTimeout: ['登录已超时', '请返回 Pellucid 重新登录。'],
    identityTaken: ['此登录方式已被使用', '请返回 Pellucid，选择其他账号。'],
  },
  en: {
    waiting: ['Signing in to Pellucid', 'Please wait while we confirm your sign-in.'],
    success: ['Signed in to Pellucid', 'You can close this tab and return to the app.'],
    oauthFailed: ['Sign-in incomplete', 'Return to Pellucid to try again.'],
    oauthCancelled: ['Sign-in canceled', 'You can close this tab.'],
    invite: ['Invitation required', 'Return to Pellucid and sign in with your invited email.'],
    oauthTimeout: ['Sign-in timed out', 'Return to Pellucid to sign in again.'],
    identityTaken: ['Already linked', 'Return to Pellucid and choose another account.'],
  },
} as const;

const linkCopy = {
  zh: {
    waiting: ['正在确认绑定', '请稍候。'],
    success: ['已绑定到 Pellucid', '下次可以直接用此账号登录。'],
    oauthFailed: ['未能确认绑定', '请返回 Pellucid 查看登录方式。'],
    oauthCancelled: ['已取消绑定', '可以关闭此标签页。'],
    oauthTimeout: ['绑定已超时', '请返回 Pellucid 查看登录方式。'],
  },
  en: {
    waiting: ['Checking your account', 'Please wait a moment.'],
    success: ['Linked to Pellucid', 'You can now sign in with this account.'],
    oauthFailed: ['Link not confirmed', 'Return to Pellucid to check your sign-in methods.'],
    oauthCancelled: ['Linking canceled', 'You can close this tab.'],
    oauthTimeout: ['Linking timed out', 'Return to Pellucid to check your sign-in methods.'],
  },
} as const;

function brandIcon() {
  // Packaged builds carry the same mark in the workbench's public assets.
  const dir = process.env.PELLUCID_WORKBENCH_DIR;
  try {
    const path = dir ? join(dir,'assets','pellucid-mark.svg') : new URL('../../../shared/brand/pellucid-mark.svg',import.meta.url);
    return 'data:image/svg+xml;base64,' + readFileSync(path).toString('base64');
  } catch { return ''; }
}

const style = `
*{box-sizing:border-box}
:root{
  color-scheme:light dark;
  --paper:#f8faf7;--ink:#173930;--muted:#536960;--pine:#468c77;--gold:#c99d51;
  --tint:#cce9df99;--warm:#f9e9c276;--shine:#ffffffb8;--edge:#ffffffed;
  --shadow:#1746371c;--badge:#167657;--question:#976014;--cancel:#566e68;
}
@media(prefers-color-scheme:dark){
  :root{
    --paper:#0b1716;--ink:#eff9f3;--muted:#b0c5bc;--pine:#74beaa;--gold:#deb670;
    --tint:#1e594b80;--warm:#664e2233;--shine:#bbffdf0c;--edge:#ceffed36;
    --shadow:#0004;--badge:#84dfb9;--question:#ffd391;--cancel:#c2d8d2;
  }
}
body{
  margin:0;min-height:100vh;min-height:100svh;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;
  background:radial-gradient(ellipse 44% 55% at 74% 33%,var(--warm),transparent),
    radial-gradient(ellipse 59% 70% at 30% 52%,var(--tint),transparent),var(--paper);
  color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased;
}
main{position:relative;width:100%;overflow-x:clip;isolation:isolate;text-align:center;padding:70px 20px 90px}
.art{position:relative;height:112px;display:grid;place-items:center}
.folds{position:absolute;z-index:-1;width:max(100vw,780px);height:clamp(195px,25vw,440px);pointer-events:none;color:var(--pine)}
.seal{
  position:relative;width:112px;height:112px;display:grid;place-items:center;border-radius:50%;
  background:linear-gradient(140deg,var(--shine),transparent 66%);
  box-shadow:inset 0 0 0 1px var(--edge),inset 1px 1px 3px var(--shine),0 12px 40px var(--shadow)
}
.seal:before,.seal:after{content:"";position:absolute;inset:-14px;border-radius:50%;border:1px solid var(--pine);opacity:.16}
.seal:after{inset:-31px;opacity:.09}
.mark{width:76px;height:76px;filter:drop-shadow(0 5px 6px var(--shadow))}
[role=status]{position:relative}
.badge{
  position:absolute;top:-32px;left:calc(50% + 19px);width:36px;height:36px;
  border-radius:50%;background:var(--badge);color:var(--paper);border:3px solid var(--paper);
  display:grid;place-items:center;box-shadow:0 4px 10px var(--shadow)
}
.badge svg{width:19px;height:19px;stroke:currentColor;fill:none;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}
.oauthFailed,.identityTaken,.invite,.oauthTimeout{--badge:var(--question)}
.oauthCancelled,.waiting{--badge:var(--cancel)}
h1{font-size:clamp(26px,3.6vw,34px);font-weight:600;letter-spacing:-.025em;line-height:1.25;margin:0;text-wrap:balance}
p{font-size:clamp(15px,1.6vw,17px);line-height:1.65;color:var(--muted);margin:12px 0 0;text-wrap:balance}
.message{padding-top:51px}
@media(prefers-reduced-motion:no-preference){
  .seal{animation:arrive .55s ease-out both}
  .seal:after{animation:ripple 1.2s ease-out}
  .message{animation:arrive .36s ease-out both}
  .waiting svg{animation:spin 1.1s linear infinite}
  .success path{stroke-dasharray:25;animation:draw .42s .12s ease-out both}
  @keyframes arrive{from{opacity:0;transform:translateY(7px)}}
  @keyframes ripple{from{transform:scale(.68);opacity:.35}}
  @keyframes spin{to{transform:rotate(360deg)}}
  @keyframes draw{from{stroke-dashoffset:25}}
}
@media(min-width:1920px) and (min-height:850px){
  .art{height:136px}.seal{width:136px;height:136px}.mark{width:92px;height:92px}
  .badge{width:42px;height:42px;top:-40px;left:calc(50% + 25px)}
  .badge svg{width:22px;height:22px}h1{font-size:38px}p{font-size:18px}
}
@media(max-height:450px){main{padding-block:42px}.message{padding-top:36px}.folds{height:190px}}
`;

// Fine, interleaved contours of an open book. The same paths scale across
// narrow and ultrawide windows without bitmap assets or a canvas render loop.
function folds() {
  const leaves = Array.from({length:17},(_,i) =>
    `<use href="#leaf" opacity=".26" transform="translate(0 ${i*2}) scale(1 ${(1-i*.047).toFixed(3)})"/>`).join('');
  return `<svg class="folds" viewBox="0 0 1440 360" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <path id="leaf" d="M-30 87C230 338 386 -88 692 219"/>
      <linearGradient id="fade"><stop stop-color="white"/><stop offset=".65" stop-color="white" stop-opacity=".75"/><stop offset="1" stop-color="white" stop-opacity="0"/></linearGradient>
      <mask id="veil"><rect width="700" height="360" fill="url(#fade)"/></mask>
      <g id="pages" mask="url(#veil)" fill="none" stroke="currentColor" stroke-width=".85">
        ${leaves}<use href="#leaf" stroke="var(--gold)" stroke-width="1.1" opacity=".68" transform="translate(0 -10)"/>
      </g>
    </defs>
    <use href="#pages"/><use href="#pages" transform="translate(1440 0) scale(-1 1)"/>
  </svg>`;
}

function message(locale:LoginLocale, status:LoginOutcome|'waiting', linking:boolean) {
  const [heading,hint] = linking && status!=='identityTaken' && status!=='invite' ? linkCopy[locale][status] : copy[locale][status];
  const path = status==='success' ? 'M4 12.5l5 5L20 6.5' : status==='waiting' ? 'M12 3a9 9 0 1 1-9 9'
    : status==='oauthCancelled' ? 'M6 6l12 12M18 6L6 18' : 'M12 5v9m0 5v.1';
  return `<section class="${status}"><span class="badge" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="${path}"/></svg></span>
    <div class="message"><h1>${heading}</h1><p>${hint}</p></div></section>`;
}

// Stream one self-contained document. The only script removes the one-use
// authorization URL from history. No account data or provider text goes to HTML.
export function beginLoginPage(res:ServerResponse, locale:LoginLocale, linking=false) {
  const nonce=randomBytes(18).toString('base64');
  const icon=brandIcon();
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy',`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setTimeout(65_000);
  res.write(`<!doctype html><html lang="${locale==='zh'?'zh-CN':'en'}"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="robots" content="noindex,nofollow"><title>Pellucid</title>
    <link rel="icon" href="${icon || 'data:,'}">
    <script nonce="${nonce}">history.replaceState(null,"","/")</script>
    <style nonce="${nonce}">${style}</style></head><body>
    <main><div class="art" aria-hidden="true">${folds()}<div class="seal">${icon ? `<img class="mark" alt="" src="${icon}">` : 'P'}</div></div>
    <div role="status" aria-live="polite">${message(locale,'waiting',linking)}`);
  return (result:LoginOutcome) => {
    if (!res.destroyed && !res.writableEnded) {
      res.end(`<style nonce="${nonce}">.waiting{display:none}</style>${message(locale,result,linking)}</div></main></body></html>`);
    }
  };
}
