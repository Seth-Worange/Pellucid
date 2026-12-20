# 桌面端 Google 与 GitHub 登录

先按[云同步指南](cloud-sync.md)配置 Supabase 项目、数据库和桌面端公开密钥。以下步骤由项目管理员操作。可单独启用一种登录方式，邮箱登录和密码登录继续可用。

## 配置两次跳转

| 跳转 | 填写位置 | 允许的目标 |
| --- | --- | --- |
| Google 或 GitHub 返回 Supabase | 第三方应用的回调设置 | 从 Supabase 对应提供商页面复制完整回调地址，通常为 `https://<project-ref>.supabase.co/auth/v1/callback` |
| Supabase 返回本机 Pellucid | Supabase → Authentication → URL Configuration → Redirect URLs | 加入下方两条规则，分别匹配系统分配的五位和四位端口 |

```text
http://127.0.0.1:[0-9][0-9][0-9][0-9][0-9]/pellucid/oauth/*
http://127.0.0.1:[0-9][0-9][0-9][0-9]/pellucid/oauth/*
```

保留原来的 Site URL。上述[重定向规则](https://supabase.com/docs/guides/auth/redirect-urls)只给本机回调使用。路径最后一段由 Hub 随机生成。不要把本机地址填到 Google 或 GitHub，也无需开放公网端口。

1. 在 Supabase → Authentication → Sign In / Providers 中打开对应提供商，复制回调地址。
2. **Google** 在 [Google Auth Platform](https://console.cloud.google.com/auth/overview) 选择 Pellucid 项目。首次使用时点击 Get started，应用名填 Pellucid，填写支持邮箱和联系邮箱。以下配置适用于外部用户内测。
   - 在 [Audience](https://console.cloud.google.com/auth/audience) 选择 External，保持 Testing，在 Test users 中添加用于验证的 Google 邮箱。[Google 授权页面配置](https://developers.google.com/workspace/guides/configure-oauth-consent)
   - 在 [Data Access](https://console.cloud.google.com/auth/scopes) 确认包含 `openid`、`.../auth/userinfo.email` 和 `.../auth/userinfo.profile`。不申请网盘、邮件或其他数据权限。
   - 在 [Clients](https://console.cloud.google.com/auth/clients) 点击 Create client，选择 **Web application**，名称填 Pellucid。在 **Authorized redirect URIs** 填入第一步复制的 Supabase 回调地址。本机随机端口规则只填在 Supabase。创建后将 Client ID 和 Client Secret 填到 Supabase。详见 [Supabase 的 Google 登录指南](https://supabase.com/docs/guides/auth/social-sign-in/auth-google)。
3. **GitHub** 按 [Supabase 的 GitHub 登录指南](https://supabase.com/docs/guides/auth/social-sign-in/auth-github)在 GitHub → Settings → Developer settings → OAuth Apps 中新建 OAuth App，将复制的地址填入 Authorization callback URL。使用已验证邮箱，无需授权仓库访问。
4. 在 Supabase 对应提供商页面保存 Client ID 和 Client Secret，启用该提供商。**密钥只填到 Supabase，勿放入桌面端、仓库、安装包或日志。** 若项目启用了[内测邀请](beta-access.md)，新用户从第三方返回的邮箱也必须匹配有效邀请。

5. 需要让已有用户绑定其他邮箱时，在 Authentication → Sign In / Providers 的注册设置中打开 **Allow manual linking** 并保存。该选项只用于已登录用户主动添加登录方式，直接用第三方登录无需打开它。

Google 只在新建密钥时展示完整值。已下载配置的用户可在本机从 JSON 中读取 `web.client_id` 和 `web.client_secret`。如果未保存，在现有 Web 客户端详情中添加新密钥，再更新 Supabase。[Google 客户端密钥管理](https://support.google.com/cloud/answer/15549257?hl=zh-Hans)

## 在桌面端启用

将下列配置追加到每台电脑的环境文件。预览版读取 `.pellucid-preview/.env`，开发版读取仓库根目录的 `.env`，安装版读取 Electron 用户数据目录中的 `.env`。

```dotenv
PELLUCID_OAUTH_PROVIDERS=google,github
```

只配置了 GitHub 时写 `github`，只配置了 Google 时写 `google`。留空或移除此项会隐藏按钮。完全退出后重新启动 Pellucid，让桌面应用启动 Hub。单独运行的 Hub 没有桌面浏览器通道，登录页只会提供原有方式。该配置仅控制桌面入口，项目级开关在 Supabase。

点右上角的账户图标，在邮箱登录按钮下方选择 Google 或 GitHub，点「登录或注册」，在同一台电脑的系统浏览器完成授权。返回 Pellucid，点右上角的头像核对邮箱和设备。登录不会自动开启资料同步。关闭浏览器后仍可在应用里点「取消登录」，超过 3 分钟会超时。若浏览器跳到了站点首页，请先核对项目、Redirect URLs 和两个提供商的回调设置。重新登录时请从应用发起，不要重用旧回调链接或向他人发送其内容。

浏览器页面沿用应用语言，按系统深浅色显示。只有会话验证和设备登记都成功后才显示「已登录 Pellucid」。页面由本机临时服务提供，完成后可直接关闭。

## 直接登录与绑定

在登录或注册页选择 Google 或 GitHub，点「登录或注册」即可在浏览器授权，无需填写 Pellucid 密码。首次登录受项目注册和邀请设置限制。已验证的同一邮箱通常可自动关联，使用其他邮箱直接登录可能创建独立账号。

**使用不同邮箱时，先登录原账户，再添加登录方式。** 在登录页选择 Google 或 GitHub 后，可以点「关联已有账户」，使用原邮箱或已关联的另一种方式登录，再核对弹窗中的目标邮箱。这个流程不会自动授权新身份。

已登录时按以下步骤操作。

1. 进入「设置 → 账户 → 登录方式」，点击 Google 或 GitHub 旁的「关联」。
2. 核对当前 Pellucid 邮箱，点「继续关联」，在系统浏览器中选择要添加的账号并授权。
3. 返回应用，确认对应方式显示「已关联」。之后可以直接用它登录原账号。

绑定只添加登录方式，不切换资料库、转移权限或合并已有账号。第三方身份已经属于其他账号时，请选择其他身份。若授权后关掉了浏览器或未能确认结果，点账户顶部的刷新按钮即可核对登录方式。取消本机等待不会撤销已在服务端完成的绑定。详见 [Supabase 身份关联规则](https://supabase.com/docs/guides/auth/auth-identity-linking)。

### 解除关联

在「设置 → 账户 → 登录方式」中核对隐藏了部分字符的邮箱，点「解绑」并确认。为避免失去访问权限，需保留另一种已验证、与主邮箱匹配的登录方式。桌面端关联、解绑和改密仅在主动登录后的 15 分钟内可用，自动恢复的会话需要重新登录。解绑会保留 Pellucid 资料、会员等级以及 Google 或 GitHub 账户本身。以后通过同一已验证邮箱直接登录时，Supabase 可能会再次自动关联。

## 本地验证

在仓库根目录运行 `node --test apps/hub/oauth.test.ts apps/desktop/scripts/oauth.test.mjs`。测试会使用临时目录和真实的本机回环端口，模拟浏览器和 Supabase，无需第三方账号。上线前还需分别用测试账号验证每个提供商，覆盖同意、拒绝、取消、超时、退出和重新登录。

Hub 使用 [PKCE](https://supabase.com/docs/guides/auth/sessions/pkce-flow) 和[临时回环端口](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)。每次登录单独生成校验值和路径。浏览器返回一次性授权码后，Hub 向配置的项目换取会话，沿用现有设备注册和凭据存储流程。桌面界面不会收到授权码、校验值或云端令牌。Google 登录图标使用 [Google 官方按钮素材](https://developers.google.com/identity/branding-guidelines)中的浅色 Web 版本。
