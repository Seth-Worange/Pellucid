import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { OAuthProvider } from '../../../shared/cloud-sync.ts';
import { beginLoginPage, type LoginLocale, type LoginOutcome } from './oauth-page.ts';

type BrowserRequest={provider:OAuthProvider;challenge:string;redirectTo:string};
export type OpenOAuth = (request:BrowserRequest & ({flow?:'login'}|{flow:'link';linkURL:string}), signal:AbortSignal)=>Promise<boolean>;
export type AuthorizeLink = (query:URLSearchParams,signal:AbortSignal)=>Promise<string>;

// Only Electron receives the challenge and callback address. The verifier
// stays in the Hub, including while the system browser is open.
export const openOAuthIPC:OpenOAuth = (request,signal) => new Promise(resolve=>{
  if (!process.send || !process.connected || signal.aborted) return resolve(false);
  const id=randomUUID();
  function finish(opened=false) {
    process.off('message',answer);
    signal.removeEventListener('abort',cancel);
    resolve(opened);
  }
  const cancel=()=>finish();
  function answer(message:unknown) {
    const reply=message as {type:string;id:string;opened:boolean};
    if (reply?.type==='oauth-opened' && reply.id===id) finish(reply.opened===true);
  }
  process.on('message',answer);
  signal.addEventListener('abort',cancel,{once:true});
  process.send({type:'oauth-open',id,...request},error=>{if (error) cancel();});
});

type Callback = {exchange:{auth_code:string;code_verifier:string};report:(status:LoginOutcome)=>void}
  | {error:'invite'|'oauthFailed'|'oauthCancelled'|'identityTaken'};

type Launch=(params:{challenge:string;redirectTo:string})=>Promise<boolean>;

export function browserSignIn(provider:OAuthProvider, open:OpenOAuth, signal:AbortSignal, locale:LoginLocale, authorize?:AuthorizeLink):Promise<Callback> {
  return listenForLogin(signal,locale,!!authorize,async ({challenge,redirectTo})=>{
    const request={provider,challenge,redirectTo};
    if (!authorize) return open(request,signal);
    const linkURL=await authorize(new URLSearchParams({provider,redirect_to:redirectTo,code_challenge:challenge,
      code_challenge_method:'s256',skip_http_redirect:'true',prompt:'select_account'}),signal);
    if (signal.aborted) return false;
    return open({...request,flow:'link',linkURL},signal);
  });
}

// A click in an email uses the same single-use PKCE callback as browser sign-in.
// Keep the authorization code in the Hub until the originating form claims it.
export async function emailCallback(locale:LoginLocale, parent:AbortSignal) {
  const cancel=new AbortController();
  const signal=AbortSignal.any([parent,cancel.signal,AbortSignal.timeout(45*60_000)]);
  const ready=Promise.withResolvers<Parameters<Launch>[0]|undefined>();
  let result:Callback|undefined;
  const stop=()=>cancel.abort();
  signal.addEventListener('abort',()=>{
    if (result && 'report' in result) result.report('oauthCancelled');
    result=undefined;
  },{once:true});
  void listenForLogin(signal,locale,false,async params=>{
    ready.resolve(params);
    return true;
  }).then(value=>{
    if (!signal.aborted) result=value;
    else if ('report' in value) value.report('oauthCancelled');
    ready.resolve(undefined);
  },()=>ready.resolve(undefined));
  const params=await ready.promise;
  if (!params) {stop();return;}
  return {
    params,stop,
    get state(){return signal.aborted ? 'expired' as const : result ? 'ready' as const : 'waiting' as const;},
    take(){
      const value=result;
      result=undefined;
      stop();
      return value;
    }
  };
}

function listenForLogin(signal:AbortSignal,locale:LoginLocale,linking:boolean,launch:Launch):Promise<Callback> {
  signal.throwIfAborted();
  const code_verifier=randomBytes(32).toString('base64url');
  const challenge=createHash('sha256').update(code_verifier).digest('base64url');
  // Supabase manages the provider's state. Bind our own response to a
  // single attempt with an unpredictable path in the redirect allowlist.
  const path='/pellucid/oauth/'+randomBytes(24).toString('hex');
  return new Promise((resolve,reject)=>{
    let host:string;
    let done=false;
    const server=createServer({maxHeaderSize:8192},(req,res)=>{
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Connection','close');
      if (done || req.method!=='GET' || req.headers.host!==host || !req.url?.startsWith(path+'?')) {
        res.writeHead(404).end();
        return;
      }
      const query=new URLSearchParams(req.url.slice(path.length+1));
      const codes=query.getAll('code');
      if (query.has('error') && !codes.length) {
        const invite=!linking && query.get('error_description')==='beta_invite_required';
        const taken=linking && query.get('error_code')==='identity_already_exists';
        const denied=query.get('error')==='access_denied' && !query.has('error_code');
        const error=taken ? 'identityTaken' : invite ? 'invite' : denied ? 'oauthCancelled' : 'oauthFailed';
        beginLoginPage(res,locale,linking)(error);
        finish({error},true);
      } else if (query.size===1 && codes.length===1 && /^[a-zA-Z0-9_-]{16,256}$/.test(codes[0])) {
        const report=beginLoginPage(res,locale,linking);
        finish({exchange:{auth_code:codes[0],code_verifier},report},true);
      } else {
        res.statusCode=400;
        beginLoginPage(res,locale,linking)('oauthFailed');
      }
    });
    function finish(result:Callback|{cause:unknown}, writingPage=false) {
      if (done) return;
      done=true;
      signal.removeEventListener('abort',cancel);
      server.close();
      // Stop listening immediately, but allow the one valid response to
      // finish streaming the result of the exchange and device registration.
      if (!writingPage) server.closeAllConnections();
      if ('cause' in result) reject(result.cause);
      else resolve(result);
    }
    const cancel=()=>finish({error:'oauthCancelled'});
    const failed=()=>finish({error:'oauthFailed'});
    server.maxConnections=16;
    server.setTimeout(5000);
    server.on('error',failed);
    signal.addEventListener('abort',cancel,{once:true});
    server.listen({host:'127.0.0.1',port:0,exclusive:true,signal},()=>{
      const address=server.address();
      if (done || !address || typeof address==='string') return failed();
      host='127.0.0.1:'+address.port;
      const redirectTo='http://'+host+path;
      launch({challenge,redirectTo}).then(opened=>{if (!opened) failed();},cause=>finish({cause}));
    });
  });
}
