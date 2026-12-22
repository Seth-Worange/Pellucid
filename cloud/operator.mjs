// Local deployment helper. The private operator token never goes into the
// Worker bundle, desktop configuration, console output, or source control.
import { createHash,createHmac,randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync,writeFileSync,existsSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { resolveLiveProxyUrl } from '../apps/hub/proxy.ts';

const config = new URL('./wrangler.local.json',import.meta.url);
const secret = new URL('./.env.operator',import.meta.url);
const target = new URL('./.env.operator-origin',import.meta.url);
const preview = new URL('../.pellucid-preview/.env',import.meta.url);
const [command,host]=process.argv.slice(2);
const name='pellucid-sync-test';
const hash=text=>createHash('sha256').update(text).digest('hex');
if(command==='gc-verifier' || command==='gc-secret'){
  const token=readFileSync(secret,'utf8').trim();
  const cfg=JSON.parse(readFileSync(config,'utf8'));
  if(!/^[a-f0-9]{64}$/.test(token)||cfg.vars.OPERATOR_HASH!==hash(token))throw Error('Operator identity mismatch');
  const proof=createHmac('sha256',token).update('pellucid-file-gc-v1/'+cfg.vars.SUPABASE_URL).digest('hex');
  if(command==='gc-verifier') console.log(hash(proof));
  else {
    if(process.stdout.isTTY || host!=='--pipe-to-wrangler')throw Error('Pipe directly to Wrangler secret put');
    process.stdout.write(proof);
  }
}else if(command==='configure'){
  const env=parseEnv(readFileSync(preview,'utf8'));
  const project=new URL(env.PELLUCID_SUPABASE_URL);
  const key=env.PELLUCID_SUPABASE_PUBLISHABLE_KEY;
  if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(project.origin)||!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))
    throw Error('Invalid preview configuration');
  if(!existsSync(secret)){
    if(existsSync(config))throw Error('Restore the original operator token first');
    writeFileSync(secret,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  }
  const token=readFileSync(secret,'utf8').trim();
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('Invalid operator file');
  const vars={SUPABASE_URL:project.origin,SUPABASE_PUBLISHABLE_KEY:key,OPERATOR_HASH:hash(token)};
  if(existsSync(config)){
    const old=JSON.parse(readFileSync(config,'utf8'));
    if(old.vars.SUPABASE_URL!==project.origin||old.vars.OPERATOR_HASH!==vars.OPERATOR_HASH)
      throw Error('Existing deployment identity differs');
  }
  writeFileSync(config,JSON.stringify({
    name,main:'r2-worker.mjs',compatibility_date:'2026-04-01',
    workers_dev:true,preview_urls:false,vars,
    triggers:{crons:['17 * * * *']},
    assets:{directory:'../apps/admin/dist',binding:'ASSETS',run_worker_first:true},
    r2_buckets:[{binding:'FILES',bucket_name:name}],
    durable_objects:{bindings:[{name:'BUDGET',class_name:'FileBudget'}]},
    migrations:[{tag:'v1',new_sqlite_classes:['FileBudget']}],
  },null,2)+'\n');
  console.log('Prepared private local configuration for '+name);
}else{
  if(!['initialize','usage','pause','resume','probe'].includes(command))throw Error('Unknown operation');
  // Node 24 reads its proxy settings at startup. Use the same system proxy as
  // the desktop Hub without passing any secret to a command-line argument.
  if(process.env.NODE_USE_ENV_PROXY!=='1'){
    const proxy=await resolveLiveProxyUrl();
    if(proxy){
      const child=spawnSync(process.execPath,process.argv.slice(1),{
        env:{...process.env,NODE_USE_ENV_PROXY:'1',HTTPS_PROXY:proxy},stdio:'inherit',windowsHide:true,
      });
      if(child.error)throw child.error;
      process.exit(child.status??1);
    }
  }
  const token=readFileSync(secret,'utf8').trim();
  const cfg=JSON.parse(readFileSync(config,'utf8'));
  if(cfg.vars.OPERATOR_HASH!==hash(token))throw Error('Operator identity mismatch');
  const url=host ?? parseEnv(readFileSync(preview,'utf8')).PELLUCID_R2_WORKER_URL;
  if(!/^https:\/\/pellucid-sync-test\.[a-z0-9-]+\.workers\.dev$/.test(url))throw Error('Expected the deployed test Worker URL');
  const pinned=existsSync(target)?readFileSync(target,'utf8').trim():null;
  if(pinned!==null && pinned!==url)throw Error('Deployment URL differs from the pinned origin');
  if(!pinned && !host)throw Error('Supply the verified deployment URL on first use');
  const response=await fetch(url+'/_'+command,{
    headers:{Authorization:'Bearer '+token},method:command==='usage'?'GET':'POST',
    redirect:'error',signal:AbortSignal.timeout(20000),
  });
  if(!response.ok)throw Error('Operator request failed: HTTP '+response.status);
  const result=await response.json();
  if(!pinned)writeFileSync(target,url,{flag:'wx',mode:0o600});
  if(command==='probe'){
    if(result.ok!==true)throw Error('R2 probe failed');
    console.log('R2 read and write verified with synthetic data');
  }else{
    const {enabled,day,limits}=result;
    console.log(enabled?'Enabled':'Paused',day,'UTC');
    for(const field of ['bytes','writes','reads']){
      const ratio=result[field]/limits[field];
      console.log(field,result[field],'/',limits[field],(100*ratio).toFixed(2)+'%',ratio>=0.8?'WARNING':'');
    }
  }
}
