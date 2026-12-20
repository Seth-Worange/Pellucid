// Offline database integration tests for migration 004. Auth sessions and
// identities below are fixtures local to this PGlite instance.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_app_meta_data jsonb default '{}',
      created_at timestamptz default now(),last_sign_in_at timestamptz,email_confirmed_at timestamptz default now(),
      banned_until timestamptz,deleted_at timestamptz);
    create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
    create function auth.uid() returns uuid language sql as $$ select current_setting('app.uid')::uuid $$;
    create function auth.jwt() returns jsonb language sql as $$ select jsonb_build_object('session_id',current_setting('app.sid')) $$;
  `);
  for (const file of ['001_sync.sql', '002_admin.sql', '003_session_access.sql', '004_admin_insights.sql']) {
    const sql = readFileSync(new URL('../../supabase/migrations/' + file, import.meta.url), 'utf8');
    await db.exec(sql);
    if (file.startsWith('004')) await db.exec(sql);
  }

  async function account(email, meta = {}, age = 0) {
    const id = randomUUID();
    await db.query(`insert into auth.users(id,email,raw_app_meta_data,created_at,last_sign_in_at)
      values($1,$2,$3::jsonb,((now() at time zone 'UTC')::date-$4::int)::timestamp at time zone 'UTC',now())`,
      [id, email, JSON.stringify(meta), age]);
    return id;
  }

  async function session(uid) {
    const sid = randomUUID();
    await db.query('insert into auth.sessions(id,user_id) values($1,$2)', [sid, uid]);
    return { uid, sid, device: randomUUID() };
  }

  async function call(who, fn, params) {
    return db.transaction(async tx => {
      await tx.query("select set_config('app.uid',$1,true),set_config('app.sid',$2,true)", [who.uid, who.sid]);
      await tx.exec('set local role authenticated');
      return (await tx.query(fn, params)).rows[0].reply;
    });
  }
  const consoleOpen = who => call(who, 'select public.pellucid_admin_console($1) as reply', [who.device]);
  const admin = (who, command) => call(who, 'select public.pellucid_admin($1,$2) as reply', [who.device, JSON.stringify(command)]);
  const sync = (who, op, args = {}) => call(who, 'select public.pellucid_sync($1,$2,$3) as reply', [op, who.device, JSON.stringify(args)]);
  const register = (who, label) => sync(who, 'register', { label });

  const manager = await session(await account('manager@example.invalid', { pellucid_admin: true, pellucid_plan: 'pro' }));
  const otherAdmin = await session(await account('other-admin@example.invalid', { pellucid_admin: true }, 1));
  const memberId = await account('member@example.invalid', { pellucid_plan: 'plus' }, 2);
  const member = await session(memberId);
  const second = await session(memberId);
  const expired = await session(memberId);
  const paused = await session(await account('paused@example.invalid', { pellucid_paused: true, pellucid_plan: 'pro', pellucid_until: '2001-01-01' }, 13));
  paused.device = member.device;
  const hidden = await account('unconfirmed@example.invalid');
  await db.query('update auth.users set email_confirmed_at=null where id=$1', [hidden]);
  const deleted = await account('deleted@example.invalid');
  await db.query('update auth.users set deleted_at=now() where id=$1', [deleted]);

  await assert.rejects(consoleOpen(member), /admin required/);
  await assert.rejects(admin(manager, { action: 'overview' }), /admin required/);
  assert.deepEqual(await consoleOpen(manager), { id: manager.uid });
  assert.deepEqual(await consoleOpen(manager), { id: manager.uid });
  await assert.rejects(consoleOpen({ ...manager, device: randomUUID() }), /device changed/);
  await assert.rejects(register(manager, 'Console'), /console session/);
  await register(otherAdmin, 'Admin desktop');
  await assert.rejects(consoleOpen(otherAdmin), /session already bound/);
  await register(member, 'Laptop');
  await register(second, 'Tablet');
  await register(expired, 'Expired');
  await register(paused, 'Old desktop');
  await db.query("update auth.sessions set not_after=now()-interval '1 hour' where id=$1", [expired.sid]);
  await db.query("update pellucid_private.devices set seen=now()-interval '8 days' where owner=$1", [paused.uid]);

  // The console account itself has no sync clock, device or recent sync activity.
  assert.equal((await db.query('select count(*)::int as n from pellucid_private.devices where owner=$1', [manager.uid])).rows[0].n, 0);
  assert.equal((await db.query('select count(*)::int as n from pellucid_private.clocks where owner=$1', [manager.uid])).rows[0].n, 0);
  await sync(member, 'push', { key: randomUUID(), base: 0, patch: { title: 'Fixture' }, remove: [] });
  await db.query("insert into pellucid_private.documents(owner,key,revision,body) values($1,$2,1,'{}')", [paused.uid, randomUUID()]);
  await db.query('update pellucid_private.clocks set revision=1 where owner=$1', [paused.uid]);
  await db.exec("set time zone 'Pacific/Auckland'");
  const overview = await admin(manager, { action: 'overview' });
  const { days, ...counts } = overview;
  assert.deepEqual(counts, { total: 4, active: 2, paused: 1, plans: { free: 2, plus: 1, pro: 1 }, devices: 4,
    ownersWithData: 2, revision: 0, rules: { free: 800, plus: 800, pro: 800, files: true } });
  const today = (await db.query("select to_char(now() at time zone 'UTC','YYYY-MM-DD') as day")).rows[0].day;
  assert.equal(days.length, 14);
  assert.equal(days.at(-1).day, today);
  assert.deepEqual(days.map(d => d.joined), [1,0,0,0,0,0,0,0,0,0,0,1,1,1]);
  assert.equal(Date.parse(days.at(-1).day) - Date.parse(days[0].day), 13 * 86400000);
  const list = await admin(manager, { action: 'list', search: '', filter: 'all', page: 0 });
  assert.equal(list.active, overview.active);
  assert.equal(list.users.find(u => u.id === manager.uid).devices, 0);
  assert.equal(list.users.find(u => u.id === manager.uid).seen, null);
  const deviceList = await admin(manager, { action: 'devices', id: member.uid });
  assert.equal(deviceList.revision, 0);
  assert.deepEqual(new Set(deviceList.devices.map(d => d.id)), new Set([member.device, second.device]));
  assert.ok(deviceList.devices.every(d => Object.keys(d).sort().join(',') === 'id,label,seen'));
  assert.deepEqual(await admin(manager, { action: 'devices', id: manager.uid }), { revision: 0, devices: [] });
  await db.query("update auth.users set banned_until=now()+interval '1 hour' where id=$1", [paused.uid]);
  assert.deepEqual(await admin(manager, { action: 'devices', id: paused.uid }), { revision: 0, devices: [] });
  await db.query('update auth.users set banned_until=null where id=$1', [paused.uid]);
  assert.doesNotMatch(JSON.stringify({ overview, list, deviceList }), /session_id|raw_app_meta_data|Fixture/);

  const revoke = { action: 'revoke', id: member.uid, device: member.device, revision: 0 };
  await assert.rejects(admin(manager, { ...revoke, id: manager.uid, device: manager.device }), /protected account/);
  await assert.rejects(admin(manager, { ...revoke, id: otherAdmin.uid, device: otherAdmin.device }), /protected account/);
  await assert.rejects(admin(manager, { ...revoke, device: expired.device }), /device changed/);
  await assert.rejects(admin(manager, { ...revoke, revision: 1 }), /stale revision/);
  assert.deepEqual(await admin(manager, revoke), { revision: 1 });
  await assert.rejects(admin(manager, revoke), /stale revision/);
  await assert.rejects(admin(manager, { ...revoke, revision: 1 }), /device changed/);
  await assert.rejects(sync(member, 'access'), /device revoked/);
  await assert.rejects(register(member, 'Laptop'), /device revoked/);
  assert.equal((await sync(second, 'access')).id, member.uid);
  assert.deepEqual((await sync(paused, 'devices')).map(d => d.id), [paused.device]);
  assert.equal((await db.query('select count(*)::int as n from auth.sessions where id=$1', [member.sid])).rows[0].n, 1);
  assert.equal((await db.query('select count(*)::int as n from pellucid_private.documents where owner=$1', [member.uid])).rows[0].n, 1);
  const after = await admin(manager, { action: 'devices', id: member.uid });
  assert.equal(after.revision, 1);
  assert.deepEqual(after.devices.map(d => d.id), [second.device]);
  assert.deepEqual(await admin(manager, { action: 'audit' }), { entries: [] });
  const policy = { action: 'policy', revision: 1, value: { free: 1, plus: 2, pro: 3, files: false } };
  assert.deepEqual(await admin(manager, policy), { revision: 2 });
  const change = { action: 'member', id: member.uid, revision: 2, value: { plan: 'plus', until: null, paused: true } };
  assert.deepEqual(await admin(manager, change), { revision: 3 });
  const legacy = await admin(manager, { action: 'audit' });
  assert.deepEqual(legacy.entries.map(e => e.revision), [3,2]);
  const history = await admin(manager, { action: 'audit', includeDevices: true });
  assert.deepEqual(history.entries.map(e => e.revision), [3,2,1]);
  const event = history.entries[2];
  assert.equal(event.target, 'member@example.invalid');
  assert.equal(event.actor, 'manager@example.invalid');
  assert.equal(event.policy, false);
  assert.deepEqual(event.before, { device: member.device, revoked: false });
  assert.deepEqual(event.after, { device: member.device, revoked: true });
  assert.deepEqual((await admin(manager, { action: 'audit', includeDevices: true, beforeRevision: 2 })).entries, [event]);
  assert.deepEqual((await admin(manager, { action: 'overview' })).rules, policy.value);
  for (let revision=3; revision<53; revision++) {
    await admin(manager, { ...policy, revision });
  }
  const firstPage = await admin(manager, { action: 'audit', includeDevices: true });
  assert.equal(firstPage.entries.length, 50);
  assert.equal(firstPage.entries[0].revision, 53);
  assert.equal(firstPage.entries.at(-1).revision, 4);
  assert.deepEqual((await admin(manager, { action: 'audit', includeDevices: true, beforeRevision: 4 })).entries.map(e => e.revision), [3,2,1]);

  // The new entry points retain the original live permission checks.
  await assert.rejects(admin({ ...manager, device: randomUUID() }, { action: 'overview' }), /admin required/);
  await db.query("update auth.users set raw_app_meta_data=raw_app_meta_data-'pellucid_admin' where id=$1", [manager.uid]);
  await assert.rejects(admin(manager, { action: 'overview' }), /admin required/);
  await assert.rejects(consoleOpen(manager), /admin required/);
  await db.query(`update auth.users set raw_app_meta_data=raw_app_meta_data||'{"pellucid_admin":true}' where id=$1`, [manager.uid]);
  await db.query("update pellucid_private.admin_console_sessions set expires_at=now()-interval '1 second' where session_id=$1", [manager.sid]);
  await assert.rejects(admin(manager, { action: 'overview' }), /console session expired/);
  await assert.rejects(consoleOpen(manager), /console session expired/);
  const freshConsole = await session(manager.uid);
  assert.deepEqual(await consoleOpen(freshConsole), { id: manager.uid });
  assert.equal((await admin(freshConsole, { action: 'overview' })).revision, 53);
  await db.query('delete from auth.sessions where id=$1', [manager.sid]);
  await assert.rejects(admin(manager, { action: 'overview' }), /session expired/);
  assert.equal((await db.query('select count(*)::int as n from pellucid_private.admin_console_sessions where session_id=$1', [manager.sid])).rows[0].n, 0);
  await assert.rejects(db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query('select public.pellucid_admin_console($1)', [randomUUID()]);
  }), /permission denied/);
  for (const role of ['anon','authenticated']) {
    const granted = (await db.query(`select p.proname from pg_proc p join pg_namespace n on p.pronamespace=n.oid
      where n.nspname='pellucid_private' and has_function_privilege($1,p.oid,'execute')`, [role])).rows;
    assert.deepEqual(granted, []);
  }
  console.log('PASS: admin console isolation, UTC overview, session-filtered devices, scoped revoke, audit pagination and compatibility');

  // Exercise membership changes through a browser console and users' existing
  // sync sessions, with distinctly configured byte limits for each plan.
  const readerEmail = 'reader@example.invalid';
  const reader = await session(await account(readerEmail, { provider: 'email' }));
  const readerTablet = await session(reader.uid);
  await register(reader, 'Reader laptop');
  await register(readerTablet, 'Reader tablet');
  const competingConsole = await session(otherAdmin.uid);
  assert.deepEqual(await consoleOpen(competingConsole), { id: otherAdmin.uid });
  const limits = { free: 1, plus: 2, pro: 3, files: true };
  assert.deepEqual(await admin(freshConsole, { action: 'policy', revision: 53, value: limits }), { revision: 54 });
  let revision = 54;
  const free = { plan: 'free', until: null, paused: false };
  const plus = { plan: 'plus', until: today, paused: false };
  const pro = { plan: 'pro', until: null, paused: false };
  const pausedPro = { ...pro, paused: true };
  const request = (value, id = reader.uid) => ({ action: 'member', id, revision, value });
  const readerMeta = async () => (await db.query('select raw_app_meta_data as meta from auth.users where id=$1', [reader.uid])).rows[0].meta;
  async function assertMembership(value, storedUntil = value.until) {
    const list = await admin(freshConsole, { action: 'list', search: readerEmail, filter: value.plan, page: 0 });
    assert.equal(list.revision, revision);
    assert.equal(list.matched, 1);
    assert.equal(list.users[0].id, reader.uid);
    const { plan, until, paused, admin: isAdmin, devices } = list.users[0];
    assert.deepEqual({ plan, until, paused, isAdmin, devices }, { ...value, until: storedUntil, isAdmin: false, devices: 2 });
    for (const who of [reader, readerTablet]) {
      assert.deepEqual(await sync(who, 'access'), { id: reader.uid, files: !value.paused, limit: limits[value.plan] * 1000000 });
    }
  }
  async function setMembership(value) {
    assert.deepEqual(await admin(freshConsole, request(value)), { revision: revision + 1 });
    revision++;
    await assertMembership(value);
    assert.deepEqual(await readerMeta(), { provider: 'email', pellucid_plan: value.plan,
      ...(value.until === null ? {} : { pellucid_until: value.until }), pellucid_paused: value.paused });
  }
  await assertMembership(free);
  const key = randomUUID();
  const document = { title: 'Reader fixture' };
  assert.deepEqual(await sync(reader, 'push', { key, base: 0, patch: document, remove: [] }), { rev: 1 });

  // Rejected mutations must preserve the existing metadata, policy revision,
  // and audit log even when the supplied plan and revision are otherwise valid.
  const initialMeta = await readerMeta();
  const initialAudit = await admin(freshConsole, { action: 'audit' });
  await assert.rejects(admin(reader, request(pro)), /admin required/);
  await assert.rejects(admin({ ...freshConsole, device: reader.device }, request(pro)), /admin required/);
  await assert.rejects(admin({ ...reader, device: freshConsole.device }, request(pro)), /admin required/);
  await assert.rejects(admin(freshConsole, request(pro, freshConsole.uid)), /protected account/);
  await assert.rejects(admin(freshConsole, request(pro, competingConsole.uid)), /protected account/);
  for (const id of [hidden, deleted, randomUUID()]) await assert.rejects(admin(freshConsole, request(pro, id)));
  for (const value of [
    { ...pro, plan: 'enterprise' }, { ...pro, pellucid_admin: true }, { ...pro, paused: 'false' },
    { ...pro, until: '2001-01-01' }, { ...pro, until: '2099-02-30' }, { ...free, until: today },
    { plan: 'plus', paused: false },
  ]) await assert.rejects(admin(freshConsole, request(value)));
  await assert.rejects(db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query('select public.pellucid_admin($1,$2)', [freshConsole.device, JSON.stringify(request(pro))]);
  }), /permission denied/);
  assert.deepEqual(await readerMeta(), initialMeta);
  assert.deepEqual(await admin(freshConsole, { action: 'audit' }), initialAudit);
  await assertMembership(free);

  // A date equal to today's UTC date is still valid, including when the
  // database session is in a timezone ahead of UTC.
  await setMembership(plus);
  const yesterday = (await db.query("select to_char((now() at time zone 'UTC')::date-1,'YYYY-MM-DD') as day")).rows[0].day;
  // Model the passage of the UTC expiry date without waiting for the clock.
  await db.query("update auth.users set raw_app_meta_data=raw_app_meta_data||jsonb_build_object('pellucid_until',$2::text) where id=$1", [reader.uid, yesterday]);
  await assertMembership(free, yesterday);
  await setMembership(pro);
  await setMembership(pausedPro);
  for (const who of [reader, readerTablet]) {
    await assert.rejects(sync(who, 'changes', { cursor: 0 }), /sync paused/);
    await assert.rejects(sync(who, 'read', { key }), /sync paused/);
    await assert.rejects(sync(who, 'push', { key, base: 1, patch: { title: 'Blocked' }, remove: [] }), /sync paused/);
  }
  await setMembership(free);
  assert.deepEqual(await sync(readerTablet, 'read', { key }), { rev: 1, body: document });
  assert.deepEqual(await sync(readerTablet, 'push', { key, base: 1, patch: { title: 'Resumed' }, remove: [] }), { rev: 2 });

  // Competing requests from independent console sessions use the same global
  // revision. PGlite serializes transactions, so exactly one may commit.
  const attempts = [{ who: freshConsole, value: plus }, { who: competingConsole, value: pro }];
  const competing = await Promise.allSettled(attempts.map(({ who, value }) => admin(who, request(value))));
  const winner = competing.findIndex(result => result.status === 'fulfilled');
  const loser = competing.findIndex(result => result.status === 'rejected');
  assert.notEqual(winner, -1);
  assert.notEqual(loser, -1);
  assert.deepEqual(competing[winner].value, { revision: ++revision });
  assert.match(competing[loser].reason.message, /stale revision/);
  await assertMembership(attempts[winner].value);
  const memberEvents = (await admin(freshConsole, { action: 'audit' })).entries.filter(event => event.target === readerEmail);
  const events = [
    { before: free, after: plus, actor: 'manager@example.invalid' },
    { before: { ...free, until: yesterday }, after: pro, actor: 'manager@example.invalid' },
    { before: pro, after: pausedPro, actor: 'manager@example.invalid' },
    { before: pausedPro, after: free, actor: 'manager@example.invalid' },
    { before: free, after: attempts[winner].value, actor: winner === 0 ? 'manager@example.invalid' : 'other-admin@example.invalid' },
  ];
  assert.deepEqual(memberEvents.map(({ revision, before, after, actor, policy }) => ({ revision, before, after, actor, policy })),
    events.map((event, index) => ({ ...event, revision: 55 + index, policy: false })).reverse());
  console.log('PASS: browser member management, Free/Plus/Pro limits, UTC expiry, downgrade, pause/resume, preserved data, protected accounts and concurrent revision gating');
} finally {
  await db.close();
}
