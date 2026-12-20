# Pellucid 验证邮件

模板保存在 [supabase/templates/](../supabase/templates/)，可以直接用浏览器打开预览。`{{ .Token }}` 会在 Supabase 发信时变成数字验证码。保存这些文件、启动应用或执行数据库迁移都不会修改线上邮件。

## 还没有域名或邮件服务时

可以保留默认邮件，按[云同步测试指南](cloud-sync.md)用团队邮箱测试。已设置密码或关联 Google、GitHub 的账户也可以直接登录。

- **桌面端**启用至少一种第三方登录并按[跳转设置](oauth.md#配置两次跳转)允许本机回调后，新申请的登录和注册邮件支持直接点击。在发起请求的电脑上保持验证页打开，点击最新邮件里的链接。应用最多等待 45 分钟，邮件本身可能更早过期。关闭页面、更换邮箱或成功重发都会结束原来的等待。
- **手动验证**适用于其他设备收信、未启用本机回调或收到数字验证码的情况。在「用邮件登录」里选择「粘贴链接或输入验证码」。链接需要从邮件中复制完整地址，先打开可能会消耗这次验证。不要分享链接和验证码。
- **网页管理后台**使用单独的登录流程。收到链接时，右键复制完整地址并粘贴回登录页，不要先打开。

- Supabase [内置发信服务](https://supabase.com/docs/guides/auth/auth-smtp)只向项目团队成员发信。所有设备和账号共用[每项目每小时 2 封](https://supabase.com/docs/guides/auth/rate-limits)的额度，升级套餐也不会提高内置服务的上限。
- 2026 年 6 月 3 日起创建的免费项目使用内置服务时，[邮件模板只读](https://supabase.com/docs/guides/auth/auth-email-templates)。免费项目可以接入自定义 SMTP。要把收件箱里的发件人改成 **Pellucid**，需在发信设置中填写显示名，仅修改正文无法更改发件人。

## 准备好发件地址后

1. 在支持 SMTP 的邮件服务商处验证发件地址。使用自有域名时，按服务商要求配置 SPF、DKIM 和 DMARC。准备好 SMTP 主机、端口、用户名和专用密码。
2. 在 Supabase 控制台确认目标项目，打开 [Authentication → SMTP Settings](https://supabase.com/dashboard/project/_/auth/smtp)。启用自定义 SMTP，将 **Sender name** 填为 `Pellucid`，**Sender email address** 填为已验证的地址，填写服务商提供的连接信息并保存。SMTP 密码只填在服务端，勿写入代码、模板、桌面端环境文件或安装包。
3. 在 Authentication → Rate Limits 核对发信上限。通过[控制台启用自定义 SMTP](https://supabase.com/docs/guides/auth/auth-smtp)后，Supabase 默认调整为每项目每小时 30 封。邮件服务商另有配额和计费规则。
4. 在 Authentication → Sign In / Providers 中启用 Email，保留邮箱确认（Confirm email）。打开 [Email Templates](https://supabase.com/dashboard/project/_/auth/templates)，先备份原主题和正文，再逐项填入下表的主题，将对应 HTML 文件的完整源码粘贴到正文编辑器，预览并保存。改动会影响共用该项目的所有客户端。

| Supabase 模板 | 建议主题 | 正文源码 |
| --- | --- | --- |
| Confirm sign up | Pellucid 邮箱验证码 · Confirm your email | [confirmation.html](../supabase/templates/confirmation.html) |
| Magic link or OTP | Pellucid 登录验证码 · Sign-in code | [magic_link.html](../supabase/templates/magic_link.html) |
| Reauthentication | Pellucid 身份验证码 · Verify your identity | [reauthentication.html](../supabase/templates/reauthentication.html) |
| Password changed（可选） | Pellucid 密码已更新 · Password changed | [password_changed_notification.html](../supabase/templates/password_changed_notification.html) |

前三份正文各保留一个 `{{ .Token }}`，主题中不放验证码。请同时替换前两份模板，[新邮箱或未确认邮箱与已确认邮箱使用不同模板](https://supabase.com/docs/guides/auth/auth-email-passwordless)。最后一份是安全通知，无需验证码，需单独开启 **Password changed** 通知才会发送。

## 在测试账号上验收

进入「设置 → 账户」，核对收件箱显示的发件人、地址和主题。验证码保留开头的零，使用最新一封邮件中的完整数字。

| 操作 | 预期结果 |
| --- | --- |
| 用新邮箱注册，或用未确认的邮箱请求登录邮件 | 收到邮箱确认码，填入「邮件链接或验证码」后点「登录」 |
| 用已确认的邮箱请求登录邮件 | 收到登录码，可在发起请求的桌面端或管理后台登录。管理后台仅供已有管理员使用 |
| 已登录时打开「设置密码」并保存新密码 | 若要求再次验证，点「发送验证码」，将收到的数字填入「邮箱验证码」后再保存。保存会替换原密码，其他设备可能需要重新登录 |
| 已开启密码变更通知并成功改密 | 收到密码更新通知，无需回复或输入验证码 |

启用[改密时重新验证](https://supabase.com/docs/guides/auth/password-security)后，最近 24 小时内创建的会话仍可能直接改密。改密验证码只用于当前会话的密码表单，不能用作登录码。

桌面端表单位于 [AccountAuth.tsx](../apps/desktop/src/AccountAuth.tsx)。[Hub 认证逻辑](../apps/hub/sync/session.ts)将注册和登录验证码按 `type: 'email'` 验证，改密时将验证码作为 `nonce` 一并提交。[管理后台](../apps/admin/src/client.ts)请求登录邮件时关闭自动注册。Pellucid 接受 6 至 10 位数字，验证码有效期由 Supabase 项目设置决定。
