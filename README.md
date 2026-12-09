<div align="center">
  <br />
  <img src="shared/brand/pellucid-emblem.svg" width="80" height="80" alt="Pellucid" />
  <h1>Pellucid</h1>
  <p><strong>本地优先的精读、批注与 AI 笔记工作台</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Desktop-Windows%20%26%20macOS-163D34?style=flat-square" alt="Windows and macOS Desktop" />
    <img src="https://img.shields.io/badge/Extension-Chrome%20%2F%20Edge%20MV3-2b88eb?style=flat-square" alt="Chrome Extension" />
    <img src="https://img.shields.io/badge/Storage-Local%20SQLite%20%2B%20FTS5-5D9282?style=flat-square" alt="Local SQLite" />
    <img src="https://img.shields.io/badge/Export-Notion%20%C2%B7%20Obsidian%20%C2%B7%20Typora-181c24?style=flat-square" alt="Export Destinations" />
  </p>
  <p>
    <a href="https://github.com/Seth-Worange/Pellucid/releases/latest"><strong>下载桌面端（Win / macOS）</strong></a>
    &nbsp;·&nbsp;
    <a href="#chrome-扩展侧边悬浮与分栏双模式">Chrome 扩展</a>
    &nbsp;·&nbsp;
    <a href="#开始使用">快速上手</a>
    &nbsp;·&nbsp;
    <a href="README.en.md">English</a>
  </p>
  <br />
</div>

<p align="center">
  在桌面上精读 <strong>PDF、Markdown 与网页</strong>，也可以通过 Chrome 扩展直接在原网页划词标注。<br />
  遇到难懂的段落、图表或公式时，带着原文上下文追问 AI，再将真正值得留下的洞见整理成自己的笔记，增量同步至 Notion、Obsidian 或 Typora。
</p>

<div align="center">
  <img src="docs/images/hero-workbench-zh.png" alt="Pellucid 浅色阅读工作台，左侧为资料库与模糊渐隐标题，主区域展示快捷导入与卡片网格" width="100%" />
</div>

<br />

## 从阅读到笔记

<div align="center">
  <img src="docs/images/workflow-zh.png" alt="四步精读闭环：汇聚阅读资料、划词与截图批注、带原文追问 AI、整理并发布笔记" width="100%" />
</div>

<br />

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>📚 多源汇聚与直读</h3>
      <p>多标签流畅阅读 <strong>PDF、Markdown 与在线网页</strong>。网页支持在线直读与离线快照双模式，也可直接连接 <strong>Zotero</strong> 合集打开本地文献。</p>
    </td>
    <td width="50%" valign="top">
      <h3>🖍️ 四色高亮与区域截图</h3>
      <p>四色荧光高亮、批注、矩形与椭圆自由标记；划选文字即刻显示中英互译；PDF、网页与 Markdown 均支持<strong>框选区域截图</strong>或直接拖入图片向 AI 提问。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>💬 带上下文深问与溯源</h3>
      <p>围绕选区、截图或整篇文档多轮对话，支持多会话管理与<strong>思考强度精细调节</strong>。回答中的引用角标一键跳回并闪烁定位原文，支持提炼可溯源的知识卡。</p>
    </td>
    <td width="50%" valign="top">
      <h3>📝 差异审阅与增量同步</h3>
      <p>结合正文、批注与精选问答自动起草阅读笔记，支持<strong>分节勾选与 Diff 对比审阅</strong>。发布至 Notion、Obsidian 或 Typora 时仅增量更新受管区块，完整保留你的手写内容。</p>
    </td>
  </tr>
</table>

<br />

## 深度精读与 AI 问答工作台

<div align="center">
  <img src="docs/images/studio-dark-zh.png" alt="Pellucid 深色精读界面，展示公式排版、悬浮标注条、流式问答溯源、知识卡与思考强度滑块" width="100%" />
</div>

<p align="center">
  <sub>深色石墨主题下的精读与问答：引用角标 <code>[E1]</code> 直达原文，知识卡保留完整问答依据，按需调节推理思考强度。</sub>
</p>

<br />

## Chrome 扩展：侧边悬浮与分栏双模式

点击扩展图标或在网页中划词点「批注 / 问 AI」，**默认在网页右侧平滑浮现圆角磨砂悬浮工作台**——不挤压原网页排版与图表宽度，支持拖拽左缘自由调宽并记忆宽度；需要长期并排对照时，顶栏一键即可切换为 Chrome 原生侧边分栏。

<div align="center">
  <img src="docs/images/extension-floating-zh.png" alt="Pellucid Chrome 扩展默认侧边悬浮窗，展示原网页划词标注、悬浮对话工作台与一键切换分栏按钮" width="100%" />
</div>

- **视觉与体验统一**：扩展内置与桌面端完全一致的「批注 / 问答 / 笔记」三栏工作台、高清可变字体、统一圆角提示框，并支持顶栏一键切换**浅色 / 深色 / 跟随系统**主题（同步适配浮窗外框与页内划词栏）。
- **共享本机资料库**：网页上的高亮、离线快照、问答与笔记通过配对令牌实时写入同一台电脑的 Local Hub。

<br />

## 零门槛交互式入门教程

首次安装打开时，Pellucid 会自动弹出离线可玩的 AI 主题交互式教程 **《注意力如何读懂长文》**——无需提前配置模型，就能在可交互的 Self-Attention 图解与真实工作台节奏中，一分钟走完「划选 → 高亮 → 问 AI → 收入笔记」完整体验。

<div align="center">
  <img src="docs/images/guide-tour-zh.png" alt="Pellucid 交互式 AI 入门教程《注意力如何读懂长文》，展示 Self-Attention 动态弧线图解与三标签联动体验" width="100%" />
</div>

<br />

## 开始使用

1. **下载桌面端**：
   - **Windows**：从 [GitHub Releases](https://github.com/Seth-Worange/Pellucid/releases/latest) 下载 `Pellucid-win32-x64.zip`，解压整个文件夹后双击 `Pellucid.exe`。
   - **macOS（Apple Silicon / Intel）**：从 [GitHub Releases](https://github.com/Seth-Worange/Pellucid/releases/latest) 或 [GitHub Actions](https://github.com/Seth-Worange/Pellucid/actions/workflows/build-macos.yml) 下载 `Pellucid-macos-arm64.dmg`（M1–M4）或 `Pellucid-macos-x64.dmg`（Intel），拖入「应用程序」即可使用（详细说明见下方折叠面板）。
2. **体验交互教程**：首次启动自动进入 **阅读入门** 互动示例，也可随时从首页右上角再次打开。
3. **接入 AI 模型**：在 **设置 → 模型接入** 配置任意兼容模型（支持视觉能力的模型可直接发送截图与拖入图片），也支持接入本机推理服务。
4. **配置笔记导出**：在 **设置 → 导出** 选择 Notion（配置 Integration Token 与目标页面/数据库）、Obsidian（选择 Vault 目录）或 Typora（选择 Markdown 导出目录）。

<details>
<summary><strong>macOS 安装、云端构建与本地一键启动（Apple Silicon / Intel）</strong></summary>

<br />

- **方式一：直接下载 `.dmg` 安装镜像（推荐，Mac 无需安装 Node）**
  1. 在 [Releases](https://github.com/Seth-Worange/Pellucid/releases/latest) 或仓库 **Actions → Build desktop apps & extension → Run workflow** 获取 `Pellucid-macos-arm64.dmg`（M 系列芯片）或 `Pellucid-macos-x64.dmg`（Intel）。
  2. 打开 `.dmg` 将 `Pellucid.app` 拖入 `Applications`。
  3. 因未做 Apple 开发者公证，首次打开如提示「无法验证开发者 / 已损坏」，在终端执行一次即可放行：
     ```bash
     xattr -cr /Applications/Pellucid.app
     ```
- **方式二：本地双击一键运行或本地打包（需 Node.js 24）**
  - 克隆仓库后，在 Finder 中双击 [`scripts/mac-start.command`](scripts/mac-start.command) 自动安装依赖并启动桌面端。
  - 如需在本机打包原生 `.app` 与 `.dmg`，双击 [`scripts/mac-build-app.command`](scripts/mac-build-app.command) 或执行 `corepack pnpm package:mac`。
- **原生体验适配**：支持 macOS 标题栏红绿灯避让、原生菜单栏与 `Cmd` 快捷键、Dock 图标恢复窗口、Retina 1:1 清晰渲染、系统代理自动读取（`scutil --proxy`）及 Homebrew / 本机 AI CLI 自动识别。

</details>

<details>
<summary><strong>安装并连接 Chrome / Edge 扩展（Chrome 116+）</strong></summary>

<br />

1. 打包完成后，在浏览器打开 `chrome://extensions`（或 `edge://extensions`），开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择 `release/Pellucid-extension-chrome`（或构建产物目录 `apps/extension/.output/chrome-mv3`）；发行压缩包位于 `release/Pellucid-extension-chrome.zip`。
3. 保持桌面端运行，在桌面端 **设置 → 连接 → Chrome 扩展配对** 中复制配对令牌，粘贴到扩展设置页即可连接。
4. 在目标网页点击扩展图标展开侧边悬浮窗，授予站点权限后即可划词高亮、划词翻译、向 AI 提问与归档。

</details>

<br />

## 数据与隐私

- **本地优先存储**：桌面端与浏览器扩展共用本机 **Local Hub**，所有文献、离线快照、高亮批注、对话历史与知识卡均保存在本机 SQLite 数据库（含 FTS5 全文检索）与文件系统中。
- **按需连接外部服务**：仅在使用在线模型、联网检索、在线翻译或主动同步 Notion 时，将对应上下文发送至你自行配置的服务；接入本地模型即可全程离线推理。

<br />

## 从源码运行与构建

需要 **Node.js 24** 与 **Corepack**（仓库锁定 `pnpm` 版本），在仓库根目录执行：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm desktop
```

> 桌面端启动时由 Electron 自动托管 Local Hub；如需独立调试 Hub，可执行 `corepack pnpm dev:hub`（配置项见 [`.env.example`](.env.example)）。

| 命令 | 说明 |
| :--- | :--- |
| `corepack pnpm typecheck` | 检查桌面端、浏览器扩展与 Local Hub 的 TypeScript 类型 |
| `corepack pnpm test` | 运行 Local Hub 单元测试 |
| `corepack pnpm build` | 构建桌面端与 Chrome 扩展 |
| `corepack pnpm --filter @pellucid/extension zip` | 构建并打包 Chrome 扩展 `.zip` 发行包 |
| `corepack pnpm package:win` | 在 Windows 上打包桌面端并生成 `release/Pellucid-win32-x64.zip` |
| `corepack pnpm package:mac` | 在 macOS 上打包原生 `Pellucid.app`、`Pellucid-macos-*.dmg` 与 `.zip` |

<br />

<div align="center">
  <sub>
    <a href="apps/desktop">桌面端</a>（Electron · React · PDF.js）·
    <a href="apps/extension">Chrome 扩展</a>（WXT · MV3）·
    <a href="apps/hub">Local Hub</a>（Fastify · SQLite · FTS5）
  </sub>
</div>
