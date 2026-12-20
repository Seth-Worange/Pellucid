// Manual linking requires Auth's signed provider state. Rebuild the request
// using only known provider endpoints, callback and sign-in parameters.
function identityURL(project, provider, value) {
  if (typeof value!=='string' || value.length>8192) return;
  const url=URL.parse(value);
  if (!url || url.username || url.password || url.hash) return;
  const google=provider==='google';
  const endpoints=google ? ['https://accounts.google.com/o/oauth2/auth','https://accounts.google.com/o/oauth2/v2/auth']
    : ['https://github.com/login/oauth/authorize'];
  if (!endpoints.includes(url.origin+url.pathname)) return;
  const scopes=google ? ['openid','email','profile','https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile'] : ['user:email'];
  const params=url.searchParams;
  const allowed=['client_id','state','redirect_uri','response_type','scope','code_challenge','code_challenge_method','nonce'];
  const output=new URL(url.origin+url.pathname);
  for (const key of allowed) {
    if (params.getAll(key).length>1) return;
    if (params.has(key)) output.searchParams.set(key,params.get(key));
  }
  if (!params.get('state') || !params.get('client_id') || params.get('response_type')!=='code' ||
      params.get('redirect_uri')!==project+'/auth/v1/callback' ||
      !params.get('scope')?.split(/[ ,]+/).every(scope=>scopes.includes(scope))) return;
  output.searchParams.set('prompt','select_account');
  return output.href;
}

export function oauthURL(project, {provider,challenge,redirectTo,flow='login',linkURL}) {
  const url = URL.parse(project);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) return;
  if (!['google','github'].includes(provider) || typeof challenge !== 'string' ||
      !/^[a-zA-Z0-9_-]{43}$/.test(challenge) || typeof redirectTo !== 'string' ||
      !/^http:\/\/127\.0\.0\.1:\d{4,5}\/pellucid\/oauth\/[a-f0-9]{48}$/.test(redirectTo) ||
      !URL.canParse(redirectTo)) return;
  if (flow==='link') return identityURL(url.origin,provider,linkURL);
  if (flow!=='login' || linkURL!==undefined) return;
  url.pathname = '/auth/v1/authorize';
  url.search = new URLSearchParams({provider,redirect_to:redirectTo,code_challenge:challenge,code_challenge_method:'s256',prompt:'select_account'});
  return url.href;
}
