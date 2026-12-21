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
  --paper:#f6f6f8;--ink:#20212a;--muted:#5d6472;--cool:#dae6fa;--warm:#faebde;
  --card:#ffffffbc;--rim:#fff;--glint:#fff9;--shadow:#38466316;
  --tile:#fafafa;--accent:#237663;--warning:#975c14;--quiet:#535c76
}
@media(prefers-color-scheme:dark){
  :root{
    --paper:#16171b;--ink:#f2f2f5;--muted:#babdc9;--cool:#252c3e;--warm:#31272b;
    --card:#22242ccf;--rim:#ffffff20;--glint:#ffffff0a;--shadow:#0003;
    --tile:#31343d;--accent:#a7ead6;--warning:#ffcb8b;--quiet:#c1c8dd
  }
}
body{
  margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:20px;
  background:radial-gradient(ellipse 48% 68% at 20% 19%,var(--cool),transparent),
    radial-gradient(ellipse 50% 64% at 80% 81%,var(--warm),transparent),var(--paper);
  color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased
}
main{
  width:min(100%,424px);text-align:center;padding:48px 24px 44px;border-radius:28px;
  border:1px solid var(--rim);background:linear-gradient(145deg,var(--glint),transparent 55%),var(--card);
  box-shadow:0 24px 68px -18px var(--shadow),0 2px 6px var(--shadow)
}
.art{display:grid;place-items:center}
.seal{
  display:grid;place-items:center;width:76px;height:76px;border-radius:23px;
  background:linear-gradient(145deg,var(--glint),transparent),var(--tile);
  box-shadow:inset 0 0 0 1px var(--rim),0 6px 18px var(--shadow),0 1px 3px var(--shadow)
}
.mark{width:60px;height:60px}
[role=status]{position:relative}
.badge{
  position:absolute;top:-24px;left:calc(50% + 15px);width:29px;height:29px;display:grid;place-items:center;
  border-radius:50%;background:var(--accent);color:var(--paper);border:3px solid var(--tile);
  box-shadow:0 3px 9px var(--shadow)
}
.badge svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}
.oauthFailed,.identityTaken,.invite,.oauthTimeout{--accent:var(--warning)}
.oauthCancelled,.waiting{--accent:var(--quiet)}
h1{font-size:clamp(21px,4vw,25px);font-weight:600;letter-spacing:-.02em;line-height:1.35;margin:0;text-wrap:balance}
p{font-size:15px;line-height:1.65;color:var(--muted);margin:10px 0 0;text-wrap:pretty}
.message{padding-top:26px}
@media(prefers-reduced-motion:no-preference){
  main{animation:arrive .4s cubic-bezier(.2,.72,.22,1) both}
  .message{animation:arrive .32s ease-out both}
  .waiting svg{animation:spin 1s linear infinite}
  .success .badge{animation:confirm .45s cubic-bezier(.18,.85,.32,1.4) both}
  .success path{stroke-dasharray:25;animation:draw .36s .18s ease-out both}
  @keyframes arrive{from{opacity:0;transform:translateY(8px)}}
  @keyframes confirm{from{transform:scale(.65);opacity:0}}
  @keyframes spin{to{transform:rotate(360deg)}}
  @keyframes draw{from{stroke-dashoffset:25}}
}
@media(max-height:420px){main{padding-block:26px}}
`;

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
    <main><div class="art" aria-hidden="true"><div class="seal">${icon ? `<img class="mark" alt="" src="${icon}">` : 'P'}</div></div>
    <div role="status" aria-live="polite">${message(locale,'waiting',linking)}`);
  return (result:LoginOutcome) => {
    if (!res.destroyed && !res.writableEnded) {
      res.end(`<style nonce="${nonce}">.waiting{display:none}</style>${message(locale,result,linking)}</div></main></body></html>`);
    }
  };
}
