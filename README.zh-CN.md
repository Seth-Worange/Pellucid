<div align="center">
  <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site"><img src="shared/brand/pellucid-mark.svg" width="72" height="72" alt="Pellucid 官网" /></a>
  <h1>Pellucid</h1>
  <p><strong>本地优先的精读、批注与 AI 笔记工作台</strong></p>
  <p>
    <a href="#下载安装"><img src="docs/images/badge-desktop.svg" height="32" alt="Windows / macOS" /></a>
    <a href="#浏览器扩展"><img src="docs/images/badge-extension.svg" height="32" alt="Chrome / Edge" /></a>
    <a href="#数据与隐私"><img src="docs/images/badge-storage.svg" height="32" alt="SQLite / FTS5" /></a>
    <a href="#把自己的判断留在笔记里"><img src="docs/images/badge-export.svg" height="32" alt="Notion / Obsidian / Typora" /></a>
  </p>
  <p>
    <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site"><strong>访问官网</strong></a>
    &nbsp; · &nbsp;
    <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site/guide.html">图文指南</a>
    &nbsp; · &nbsp;
    <a href="#下载安装">下载安装</a>
    &nbsp; · &nbsp;
    <a href="#浏览器扩展">浏览器扩展</a>
    &nbsp; · &nbsp;
    <a href="https://github.com/Seth-Worange/Pellucid/releases/latest">更新日志</a>
    &nbsp; · &nbsp;
    <a href="README.md">English</a> / <strong>简体中文</strong>
  </p>
</div>

在 PDF、Markdown 或网页里划出重点，框选图表向 AI 提问，点击回答中的引用回到原文。

读完后，让 Pellucid 结合原文、批注和精选问答起草笔记。逐节确认改动，再同步到 **Notion**，或导出 Markdown 供 **Obsidian** 和 **Typora** 使用。

<p align="center">
  <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site"><img src="docs/images/hero-workbench-zh.png" width="100%" alt="Pellucid 官网 · 桌面端资料库与阅读工作台" /></a>
</p>

## 下载安装

下方链接指向[最新稳定版](https://github.com/Seth-Worange/Pellucid/releases/latest)。使用桌面端无需安装 Node.js。

| 平台 | 下载 | 安装 |
| --- | --- | --- |
| Windows x64 安装版 | [发布页](https://github.com/Seth-Worange/Pellucid/releases/latest) | 从 v0.1.7 起，运行 `Pellucid-Setup-版本号.exe`，选择安装位置 |
| Windows x64 便携版 | [Windows ZIP](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-win32-x64.zip) | 解压整个文件夹，运行 `Pellucid.exe` |
| macOS · Apple Silicon | [ARM64 DMG](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-macos-arm64.dmg) | 打开镜像，将 Pellucid 拖入「应用程序」 |
| macOS · Intel | [x64 DMG](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-macos-x64.dmg) | 打开镜像，将 Pellucid 拖入「应用程序」 |
| Chrome / Edge | [扩展 ZIP](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-extension-chrome.zip) | 先启动桌面端，再[安装并配对扩展](#浏览器扩展) |

从 Windows 便携版迁移时，先在托盘退出 Pellucid，再将安装版装到空文件夹。同一 Windows 用户默认沿用原资料库。安装版可在「设置 → 帮助」检查更新，下载完成后点击「重启并更新」。便携版仍需手动更新。

Mac 用户可在「关于本机」查看芯片型号。当前安装包采用临时签名，未经 Apple 公证。

**初次打开空资料库时**，《欢迎使用 Pellucid》会在阅读区打开。划出第一句话，选个颜色，再到右侧写下理解。练习高亮和写笔记无需配置模型。可从首页「阅读入门」或「设置 → 帮助」重播引导。

<details>
<summary>预览入门教程</summary>

<p align="center">
  <img src="docs/images/guide-tour-zh.png" width="100%" alt="在真实工作台里练习划词高亮" />
</p>

</details>

## 从阅读到笔记

从资料栏或顶部标签拖入第二篇文章，就能左右或上下对照。继续拖入会替换目标栏的内容，原来的标签页仍可打开。顶栏两侧的按钮可随时收起或展开对应栏。

将阅读栏标题拖到左、右边缘可改为左右对照，拖到上、下边缘可改为上下对照。拖动分隔线调整大小，双击恢复均分。

<p align="center">
  <img src="docs/images/workflow-zh.png" width="100%" alt="打开资料、标注、提问、整理笔记" />
</p>

### 读一篇论文

打开 PDF、Markdown 文件或网页。网页可保存为离线快照。如果用 Zotero 管理论文，在 **设置 → 常规** 连接包含 `zotero.sqlite` 的数据目录，就能按合集打开本地 PDF。

在 PDF 中用 **文字** 工具添加批注。选中批注可改字号、点色块或 **A** 自选文字颜色、切换方框图标隐藏外框和底色。拖动可移动，双击可编辑。

选中文字即可高亮、写批注或提问。在 PDF 中，按住 `Alt` 拖选可将截图复制到剪贴板。要在页面上留下标记，使用矩形或椭圆工具。需要中英互译时，在 **设置 → 常规** 开启划词翻译。

### 围绕证据提问

在 **设置 → 模型接入** 配置模型，或从 **设置 → 本机服务** 扫描本机的 AI 服务和命令行工具。选用支持图片的模型后，可以把实验图直接粘贴到问答框。

> 这张消融实验表里，哪个模块对结果影响最大？请指出对应的对照组，再回到正文核对作者的解释。

点回答中的引用即可回看证据。同一篇论文可以分开讨论方法和实验，也可以标注回答中的一段，或把它加入整理。遇到难懂的机制，可以请模型用交互图解说明。

<p align="center">
  <img src="docs/images/studio-dark-zh.png" width="100%" alt="深色阅读界面中的公式、选区批注和带引用的回答" />
</p>

### 把自己的判断留在笔记里

在「笔记」中写下阅读目的，例如「判断这个方法是否适合我的数据」，再点 **生成阅读笔记**。也可以留空，直接生成。

在资料的普通问答里，选中原文后可以说“把这段的实验条件整理进笔记”，也可以指定“把上一条回答的第二点追加到阅读笔记”。追加保留原文，可撤销。临时对话不会自动写入。需要查证公开资料时，可以输入“联网搜索 QMSum NAACL”，或提供公开网址。输入“仅根据原文”可限制本轮检索。

在 **笔记依据** 中展开候选问答，查看模型会参考的问题。**自动整理此资料** 默认关闭，按本机资料单独设置。开启后，有新依据且阅读空闲时，模型会结合原文、批注和相关的已保存问答生成草稿。临时对话不参与。点 **查看更新** 核对后再采纳。

再次阅读时，点 **更新笔记** 对照增删内容。**修改你写的段落或删除整节内容，都需要单独勾选。** 点「全选」会跳过这些改动。

在 **设置 → 导出** 选择常用去处。Notion 需要填写连接令牌，并将目标页面或数据库授权给该连接。Obsidian 选择笔记库目录，Typora 选择 Markdown 文件夹。后续同步时，写在 Pellucid 管理区域之外的文字会保留。

## 浏览器扩展

在网页上划词，直接把高亮、批注和问答存进桌面端的资料库。默认浮窗不会挤窄网页，拖动左边缘可调宽度，也可以切换到浏览器侧栏。

1. **Windows 安装版**默认附带扩展。进入 **设置 → 连接 → 浏览器扩展**，打开扩展目录和 Chrome 或 Edge 管理页。使用便携版或 macOS 时，先解压扩展 ZIP，再打开 `chrome://extensions`（Chrome 116+）或 `edge://extensions`。
2. 开启 **开发者模式**，点击 **加载已解压的扩展程序**，选择 `ChromeExtension` 或解压后含 `manifest.json` 的文件夹。
3. 保持桌面端运行。随安装包提供的扩展可点击 **连接桌面端**，核对两端数字后允许连接。单独下载的扩展请从桌面端 **设置 → 连接** 复制令牌，在扩展的 **手动配对** 中粘贴。
4. 在网页中选中文字，右键点 **向 Pellucid 提问**，选文会带入右侧问答。点击扩展图标也会启用当前页的划词工具。如需自动启用，可在扩展设置中授权本站或所有网站。

已加载过独立扩展的用户可继续沿用原来的文件夹和配对。请勿同时启用两份扩展。桌面端升级后，如浏览器仍使用旧版，请在扩展管理页点 **重新加载**。

<p align="center">
  <img src="docs/images/extension-floating-zh.png" width="100%" alt="网页划词与浏览器扩展浮窗" />
</p>

## 数据与隐私

桌面端和扩展共用本机 Hub。资料、批注、问答和笔记保存在本机的 SQLite 数据库和文件目录中。

官方桌面版可在「设置 → 账户」登录。内测采用邀请制，无需登录即可使用本地功能。同步默认关闭，云端内容尚未采用端到端加密。

在「设置 → 存储与同步」选择同步范围、查看占用空间或更改资料库位置。请选择安装目录之外的私人文件夹。迁移时默认保留原副本，也可以勾选在校验通过后永久删除原位置的资料库文件。

使用在线模型、联网检索、划词翻译或 Notion 同步时，相关内容会发送给对应服务。本机安装的 AI 命令行工具也可能调用云端模型。需要离线阅读时，可使用本地文件或已保存的网页快照。

## 从源码运行

准备好 **Node.js 24** 和 **Corepack**，在仓库根目录执行以下命令。桌面端会自动启动本机 Hub。

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm desktop
```

**日常试用改动**　装好依赖后，在 Windows 上双击 [preview.cmd](preview.cmd)，或在仓库根目录运行 `corepack pnpm preview`。左上角有「预览」标记。预览使用独立的 `.pellucid-preview/` 资料库和端口 `37742`，可以与正式版同时运行。改完代码后关闭预览窗口，再打开即可。安装、自动更新和正式版扩展配对需要单独验证。

在 Mac 上也可以双击 [mac-start.command](scripts/mac-start.command) 启动，或用 [mac-build-app.command](scripts/mac-build-app.command) 打包。

<details>
<summary>开发、测试与打包命令</summary>

| 命令 | 用途 |
| --- | --- |
| `corepack pnpm dev:hub` | 单独运行 Hub，配置见 [`.env.example`](.env.example) |
| `corepack pnpm typecheck` | 检查桌面端、扩展和 Hub 的类型 |
| `corepack pnpm test` | 运行测试 |
| `corepack pnpm eval:agent` | 运行 Agent 离线检查。详见[跨段检索评测](docs/agent-multihop.md)、[问答评测](docs/agent-adaptive.md)和[可选的本机 E5 配置](docs/agent-retrieval.md)。 |
| `corepack pnpm build` | 构建桌面端与扩展 |
| `corepack pnpm --filter @pellucid/extension zip` | 打包浏览器扩展 |
| `corepack pnpm package:win` | 在 Windows 上生成安装包、更新清单、差分映射和便携 ZIP |
| `corepack pnpm package:setup` | 仅生成 Windows 安装包和更新文件，保留已有便携版 |
| `corepack pnpm package:mac` | 在 macOS 上生成应用、DMG 和 ZIP |

将更新说明按英文、简体中文的顺序写入 `docs/releases/v<版本号>.md`，与功能改动一起提交到本地 `main`，暂不推送。运行 `node scripts/release.mjs patch` 预览，再运行 `node scripts/release.mjs patch --publish --amend`，把桌面端和扩展的版本号纳入同一个提交，同时推送分支和标签，由 GitHub Actions 构建发布。也支持 `minor` 和 `major`。

单提交发布要求本地只比远端 `main` 多一个未推送、未打标签的普通提交。若改动已经推送，省略 `--amend` 即可保留已有历史。

可在 GitHub Actions Secrets 中配置 `WIN_CSC_LINK` 和 `WIN_CSC_KEY_PASSWORD` 为 Windows 安装包签名。配置证书后，签名无效将阻止发布。

</details>

<p align="center">
  <a href="apps/desktop">桌面端</a> ·
  <a href="apps/extension">浏览器扩展</a> ·
  <a href="apps/hub">Local Hub</a>
</p>
