import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Synthetic Supabase roles and identities, scoped to the caller's PGlite DB.
export async function setupSyncDb(db) {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role supabase_auth_admin;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_app_meta_data jsonb default '{}',
      created_at timestamptz default now(),last_sign_in_at timestamptz,email_confirmed_at timestamptz default now(),
      banned_until timestamptz,deleted_at timestamptz);
    create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz,created_at timestamptz default now());
    create function auth.uid() returns uuid language sql as $$ select current_setting('app.uid')::uuid $$;
    create function auth.jwt() returns jsonb language sql as $$ select jsonb_build_object('session_id',current_setting('app.sid')) $$;
  `);
  async function fixture(meta={}) {
    const uid=randomUUID(), sid=randomUUID(), device=randomUUID();
    await db.query('insert into auth.users(id,email,raw_app_meta_data) values($1,$2,$3)',[uid,uid+'@example.invalid',JSON.stringify(meta)]);
    await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[sid,uid]);
    return {uid,sid,device};
  }
  const one=await fixture(), two=await fixture(), manager=await fixture({pellucid_admin:true});
  const migrate = file=>db.exec(readFileSync(new URL('../../supabase/migrations/'+file+'.sql',import.meta.url),'utf8'));
  for (const file of ['001_sync','002_admin','003_session_access','004_admin_insights','005_beta_access','006_batch_read']) {
    await migrate(file);
  }
  function call(who,sql,args,role='authenticated') {
    return db.transaction(async tx=>{
      await tx.query("select set_config('app.uid',$1,true),set_config('app.sid',$2,true)",[who.uid,who.sid]);
      await tx.exec('set local role '+role);
      return (await tx.query(sql,args)).rows[0].reply;
    });
  }
  const sync = (who,op,args={}) => call(who,'select public.pellucid_sync($1,$2,$3) as reply',
    [op,who.device,JSON.stringify(args)]);
  const batch = (who,keys,role) => call(who,'select public.pellucid_read_many($1,$2) as reply',
    [who.device,JSON.stringify(keys)],role);
  return { one,two,manager,migrate,call,sync,batch };
}
