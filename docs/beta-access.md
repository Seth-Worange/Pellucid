# Pellucid 云同步内测邀请

内测默认开放 **30 个名额**，不含项目所有者。其他已验证账号、待验证邮箱和未使用的邀请码各占一个名额。邀请自发出起 7 天（168 小时）内有效。注册人需在到期前完成邮箱验证。使用第三方登录时，提供方返回的邮箱也要与邀请一致。邮箱忽略大小写和首尾空格，保留加号后缀等别名差异。

## 启用

1. 在独立的 Pellucid 项目中先按[云同步指南](cloud-sync.md)应用 001 至 004。确认至少一位已验证管理员可以进入后台。新项目可先在受控环境中创建并核对首位管理员，或用下文的引导方式。启用邮箱验证，仅开启能可靠核实邮箱归属的登录方式。对外发验证邮件前，先配置[自定义 SMTP](auth-email.md)。
2. 在 Supabase SQL Editor 中执行 [005_beta_access.sql](../supabase/migrations/005_beta_access.sql)。**提交后立即限制整个项目的新注册**，包括直接调用 Auth、旧客户端和手动创建账号。其他应用共用同一项目时也会受影响。已验证且未删除的账号保留原权限，未验证的旧账号需先获得邀请再完成验证。
3. 在 Authentication → Hooks 中选择 [Before User Created](https://supabase.com/docs/guides/auth/auth-hooks/before-user-created-hook)，选择 Postgres 函数 `public.pellucid_before_user_created` 并保存。只给 Auth 内部角色授予[钩子调用权限](https://supabase.com/docs/guides/auth/auth-hooks)，不要将 `pellucid_private` 加入公开 API。若已有同类型钩子，先合并原有校验。
4. 按[管理后台部署流程](cloud-sync.md#日常检查)更新同一 Worker 和后台静态资源。保留原桶、计数器和凭据。若使用后续数据库迁移，按编号顺序应用。

新项目若已执行 005 且没有可登录的管理员，可由项目所有者在 SQL Editor 中替换以下邮箱，预留首个名额。仅用于初始化空项目。该操作不发邮件，也不授予管理员权限。

```sql
insert into pellucid_private.beta_invites(email)
select lower(trim('owner@example.org'))
where not exists (select from auth.users where email_confirmed_at is not null and deleted_at is null)
  and not exists (select from pellucid_private.beta_invites where expires_at>now())
on conflict (email) do update set expires_at=excluded.expires_at;
```

用该邮箱在桌面端完成验证，核对账号 ID，再按[管理后台说明](cloud-sync.md#管理后台)由项目所有者授予管理员权限。首次引导完成后，日常邀请统一从后台操作。

在 009 后依次应用 [010 邀请码](../supabase/migrations/20261221070946_pellucid_010_invite_codes.sql) 和 [011 所有者名额](../supabase/migrations/20261221071359_pellucid_011_owner_seat.sql)。011 在迁移时只把唯一已验证且未删除的管理员设为所有者，按账号 ID 识别。以后增加管理员或调整等级不会增加豁免。若迁移时没有管理员或有多名管理员，默认无人豁免。由项目维护者核对账号后在数据库中设置 `pellucid_private.policy.beta_owner` 并递增 `revision`。该字段不授予权限，也不增加文件或文字额度。

## 邀请与撤销

### 使用一次性邀请码

1. 在后台「内测邀请」选择「生成一次性邀请码」，检查剩余名额后确认。完整代码只显示一次，复制后私下发给受邀者。遗失时请撤销并重新生成。
2. 在桌面端选择「注册 → 使用邀请码」，填写要注册的邮箱和代码，核对邮箱后点击「兑换邀请码」。此时名额转为该邮箱的待验证邀请，原到期时间不变。
3. 继续用该邮箱注册并验证，或使用返回相同邮箱的 Google 或 GitHub 账户。中断后可用同一邮箱继续。兑换不会自动登录，也不会直接开启同步。
4. 兑换前可以按编号撤销，兑换后改在待验证列表撤销对应邮箱。不要将邀请码粘贴到公开问题或日志中。

### 使用邮箱邀请

登录 Worker 的 `/console/`，打开「内测邀请」。核对剩余名额，输入邮箱，点击「添加邀请」并确认。后台只登记邮箱，**请自行通知受邀者**。新用户在桌面端点「注册」并验证受邀邮箱，也可以用相同邮箱的 Google 或 GitHub 账户登录。「用邮件登录」仅适用于已有账户。已收到验证邮件但未完成注册的人仍在待验证列表中。验证成功后，账号出现在「用户管理」。

- 撤销或到期立即释放预留名额，已发出的验证码也无法让该邮箱在没有有效邀请时完成首次验证。需要恢复时重新添加该邮箱。新邀请仍按邮箱生效，旧验证码是否过期由 Auth 判断。
- 已验证用户无需再次邀请。暂停同步、停用设备或修改等级不会释放名额。若注册与撤销同时发生，先完成的操作生效，刷新后核对结果。
- 「操作记录」可按「邀请」和邮箱筛选，包含操作者、邮箱和到期时间。撤销、过期或注册完成后，历史记录仍保留。不要在邀请或其他输入框粘贴密码、密钥或验证码。
- 后台无法调整总上限。项目所有者如需调整，在 SQL Editor 中将下列示例中的 40 换成 **20 至 50** 的整数。先核对已占用名额，避免降低到已有账号与有效邀请总数以下。已有账号超出上限时仍可使用，新增账号和首次验证会被阻止。

```sql
update pellucid_private.policy
set beta_limit=40, revision=revision+1
where id;
```

## 验收与排查

在已安装[隔离测试依赖](cloud-sync.md#开发者在本机复测)的仓库根目录执行 `node cloud/tests/beta-access.mjs`。测试使用内存 PostgreSQL 和 Worker，模拟 Auth 写入与会话，不连接云项目。PGlite 串行执行事务。上线前还需在独立测试项目做以下检查。

| 操作 | 预期结果 |
| --- | --- |
| 旧用户登录，普通用户尝试打开管理后台 | 旧用户可以同步，普通用户没有管理权限 |
| 未受邀邮箱尝试密码注册、邮件首次登录和已配置的第三方登录 | 无新账号。钩子拒绝时返回 `beta_invite_required` |
| 给邮箱添加邀请，申请验证码，在验证前撤销邀请 | 名额释放，验证无法完成。重新邀请后可用新验证码注册 |
| 受邀用户首次登录成功后换一台设备登录 | 用户数增加一次，邀请从待验证列表移除，第二台设备不重复占位 |
| 两个后台会话同时申请最后一个名额 | 只有一份邀请生效，另一方刷新后显示名额已满 |

钩子提供创建前的错误提示。[数据库触发器](https://supabase.com/docs/guides/auth/managing-user-data)会在写入账号和首次确认时再次校验，防止在发送验证码和完成注册之间绕过撤销、过期或人数限制。若钩子遗漏配置，或邀请在确认前失效，Auth 可能只返回通用数据库错误。请先核对邀请状态、剩余名额、钩子设置和 Auth 日志。若启用了其他共享项目、邮件转发或第三方账号，请先核对实际登录邮箱。
