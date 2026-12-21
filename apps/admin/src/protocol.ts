import { z } from 'zod';

const count=z.int().nonnegative();
const plan=z.enum(['free','plus','pro']);
const limit=z.int().min(1).max(800);
const rules=z.strictObject({free:limit,plus:limit,pro:limit,files:z.boolean()})
  .refine(v=>v.free<=v.plus && v.plus<=v.pro);
const member=z.strictObject({plan,until:z.iso.date().nullable(),paused:z.boolean()});
const email=z.string().trim().toLowerCase().max(254)
  .regex(/^(?!\.)(?!.*\.\.)(?!.*\.@)[a-z0-9_+%.-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
export const command=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('open')}),
  z.strictObject({action:z.literal('overview')}),
  z.strictObject({action:z.literal('invites'),codes:z.literal(true).optional()}),
  z.strictObject({action:z.literal('createCode'),revision:count}),
  z.strictObject({action:z.literal('revokeCode'),revision:count,id:z.uuid()}),
  z.strictObject({action:z.literal('invite'),revision:count,email}),
  z.strictObject({action:z.literal('revokeInvite'),revision:count,email}),
  z.strictObject({action:z.literal('devices'),id:z.uuid()}),
  z.strictObject({action:z.literal('revoke'),id:z.uuid(),device:z.uuid(),revision:count}),
  z.strictObject({action:z.literal('list'),search:z.string().max(120),filter:z.enum(['all','paused',...plan.options]),page:count.max(1000000)}),
  z.strictObject({action:z.literal('audit'),includeDevices:z.literal(true),beforeRevision:count.positive().optional()}),
  z.strictObject({action:z.literal('policy'),revision:count,value:rules}),
  z.strictObject({action:z.literal('member'),revision:count,id:z.uuid(),value:member}),
]);
const text=z.string().max(320);
const totals={bytes:count,writes:count,reads:count};
const usage=z.strictObject({...totals,enabled:z.boolean(),day:z.iso.date(),limits:z.strictObject({...totals,ownerBytes:count})});
const overview=z.strictObject({
  revision:count,rules,total:count,active:count,paused:count,devices:count,ownersWithData:count,
  textBudget:z.strictObject({
    used:count,limit:count.positive(),daily:count,dailyLimit:count.positive(),ownerLimit:count.positive(),
  }).optional(),
  plans:z.strictObject({free:count,plus:count,pro:count}),
  days:z.array(z.strictObject({day:z.iso.date(),joined:count})).max(14),
  metrics:z.strictObject({usage,days:z.array(z.strictObject({...totals,day:z.iso.date()})).max(14),
    rejections:z.strictObject({paused:count,writes:count,reads:count,storage:count,cap:count})})
});
const list=z.strictObject({
  revision:count,rules,total:count,active:count,paused:count,matched:count,
  users:z.array(member.extend({
    id:z.uuid(),email:text,joined:text.nullable(),seen:text.nullable(),devices:count,
    admin:z.boolean(),stored:count,reserved:count,
  })).max(12),
  usage,
});
const invites=z.strictObject({
  revision:count,capacity:z.int().min(20).max(50),members:count,
  codes:z.array(z.strictObject({id:z.uuid(),expires:text})).max(50).optional(),
  pending:z.array(z.strictObject({email:text,expires:text})).max(50)
});
const auditValue=z.union([rules,member,z.strictObject({device:z.uuid(),revoked:z.boolean()}),
  z.strictObject({invitation:text,expires:text.nullable()})]);
const audit=z.strictObject({entries:z.array(z.strictObject({
  revision:count,at:text,actor:text.nullable(),target:text.nullable(),policy:z.boolean(),
  before:auditValue,after:auditValue,
})).max(50)});
const saved=z.strictObject({revision:count});
const devices=z.strictObject({revision:count,devices:z.array(z.strictObject({id:z.uuid(),label:text,seen:text}))});
export const adminResponse={open:z.strictObject({id:z.uuid()}),overview,devices,list,audit,member:saved,policy:saved,revoke:saved,
  invites,invite:saved,revokeInvite:saved,revokeCode:saved,
  createCode:saved.extend({code:z.string().regex(/^[0-9a-f]{32}$/),id:z.uuid(),expires:text})};
export type CreatedCode=z.infer<typeof adminResponse.createCode>;
export type AdminCommand=z.infer<typeof command>;
export type AdminList=z.infer<typeof list>;
export type AdminAudit=z.infer<typeof audit>;
export type MemberValue=z.infer<typeof member>;
export type Rules=z.infer<typeof rules>;
export type User=AdminList['users'][number];
export type Overview=z.infer<typeof overview>;
export type Devices=z.infer<typeof devices>;
export type Invites=z.infer<typeof invites>;
export type Change=Extract<AdminCommand,{action:'member'|'policy'|'revoke'|'invite'|'revokeInvite'|'createCode'|'revokeCode'}>;
