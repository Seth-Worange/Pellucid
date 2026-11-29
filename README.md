<div align="center">
  <img src="./shared/brand/pellucid-emblem.svg" alt="Pellucid Logo" width="72" height="72" />
  <h1>Pellucid</h1>
  <p><strong>本地优先的个人精读、批注与 AI 知识提炼工作台</strong></p>
  <p>
    <img alt="Node.js 24" src="https://img.shields.io/badge/Node.js-24_LTS-339933?style=flat-square&logo=node.js&logoColor=white" />
    <img alt="Electron" src="https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white" />
    <img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" />
    <img alt="Chrome MV3" src="https://img.shields.io/badge/Chrome-Extension_MV3-4285F4?style=flat-square&logo=googlechrome&logoColor=white" />
    <img alt="SQLite FTS5" src="https://img.shields.io/badge/SQLite-FTS5-003B57?style=flat-square&logo=sqlite&logoColor=white" />
  </p>
</div>

**Pellucid** 将桌面精读、浏览器原页标注与可溯源 AI 对话整合在同一套本地核心（Local Hub）之上。你可以在 Chrome 原网页中划词高亮与追问，也可以在桌面端统一阅读 **PDF、Markdown 与网页快照**；所有来源、批注、对话与知识卡片均保存在本地 SQLite 与文件系统中，并支持将整理后的笔记增量同步至 **Obsidian** 或 **Notion**。

---

## 核心特性

### 1. 多源统一阅读工作台
- **阅读工作台（Reading Desk）**：统一管理网页、PDF 与 Markdown 资料，支持合集分类、星标置顶、活跃度/时间/标题排序与回收站撤销恢复。
- **PDF 深度阅读**：基于 PDF.js 实现连续滚动、高倍率缩放、文本层划词高亮、目录导航与**区域截图多模态提问**。
- **Markdown 阅读与排版**：支持代码高亮、表格、KaTeX 数学公式与本地文件同步。
- **双模式网页阅读**：支持「在线直读」与「存到本地」离线快照归档（Mozilla Readability 正文净化 + Turndown Markdown 转换）。

### 2. 上下文锚定的 AI 精读对话
- **精准上下文组装**：自动优先注入当前选区、邻近段落、相关批注与 FTS5 全文检索片段；可在设置中自由调节**单次文档注入预算**，并按需开启「每次发送前审阅」检查发送给模型的完整上下文。
- **可溯源引用跳转**：AI 回答中的每一条证据均带引用编号，点击即可定位至对应 PDF 页码、Markdown 段落或网页高亮；支持按需开启联网检索补充外部资料。
- **流畅的多轮对话管理**：
  - 支持对历史提问**原地编辑并重新生成**，保留多版本记录并通过 `< X / Y >` 切换；
  - 展示深度推理过程折叠卡、实时 `ThinkingOrb` 状态反馈与流式步骤提示；
  - 每轮对话记录本地时间戳，配合极简右侧索引条快速预览与定位；
  - 支持将整条回答或划选片段一键收录为知识卡片，并在「AI 整理」中合成为结构化笔记。
- **多协议模型接入**：内置适配 OpenAI（Chat Completions / Responses）、Anthropic、Gemini、本地模型（Ollama / LM Studio 等回环地址）以及 Codex CLI / Claude CLI，并支持单独指定多模态视觉模型与思考强度（Reasoning Effort）。

### 3. 批注、摘记与安全增量导出
- **4 色高亮与液态玻璃工具栏**：在网页、PDF 与 Markdown 中使用四色高亮和行内批注，原页重开自动恢复锚点定位。
- **Obsidian / Markdown 增量导出**：以稳定 ID 绑定文件，仅更新管理区标记内的内容，保留你在 Obsidian 中手写的其余笔记；发生并发改动时自动提示对比。
- **Notion 同步**：通过官方 API 定向更新页面管理区，保留区外手工编辑内容。

### 4. 本地优先与精致桌面体验
- **本地数据主权**：配对令牌、SQLite 数据库（`node:sqlite` + FTS5）、归档正文与截图全部保存在本地 `.pellucid/`（打包版位于系统应用数据目录）；本地通信严格限定 `127.0.0.1` 并校验配对令牌。
- **视觉与交互**：提供多套主题配色（浅色 / 深色 / 跟随系统）、液态玻璃磨砂与透明度调节、中英文界面切换、平滑滑动指示器与物理弹簧微交互，并遵循 [AGENTS.md](./AGENTS.md) 中的极简无冗余界面规范。

---

## 目录结构

```text
Pellucid/
├── apps/
│   ├── desktop/      # Electron + React 19 + Vite 8 桌面端工作台
│   ├── extension/    # WXT + React Chrome MV3 侧边栏与原页标注扩展
│   └── hub/          # Node.js 24 + Fastify + SQLite FTS5 本地核心服务
├── shared/
│   ├── protocol.ts   # 跨端共享的数据模型、API 协议与设置定义
│   └── brand/        # 品牌图标与资源
└── AGENTS.md         # 项目级 UI 极简与文案设计规范
```

---

## 快速开始

### 环境要求
- **Node.js** `24.x`（内置 `node:sqlite` 与 FTS5）
- **pnpm** `11.x`（推荐使用 `corepack pnpm`）
- **Chrome** `116+`（如需使用浏览器侧边栏扩展）

### 1. 安装依赖

```powershell
corepack pnpm install --frozen-lockfile
```

### 2. 启动桌面端（开发 / 预览）

```powershell
# 启动本地 Hub（支持热重载）
corepack pnpm dev:hub

# 在另一个终端构建并启动 Electron 桌面端
corepack pnpm desktop
```

> 桌面端内置本地 Hub 托管与图形化设置弹窗，无需手动编辑配置文件即可在「设置 → 模型接入」中完成 API Key 或本地模型配置。

### 3. 加载 Chrome 扩展

```powershell
corepack pnpm --filter @pellucid/extension build
```

1. 打开 `chrome://extensions`，开启右上角**开发者模式**。
2. 点击**加载已解压的扩展程序**，选择 `apps/extension/.output/chrome-mv3`。
3. 在任意网页点击工具栏中的 Pellucid 图标打开侧边栏，粘贴本地服务生成的 `pairing-token` 完成配对。
4. 点击「在此网站启用」并授予站点权限，即可在原网页划词高亮、批注或直接向 AI 提问。

### 4. 打包 Windows 独立桌面版

```powershell
corepack pnpm package:win
```

打包完成后，独立可执行程序位于：

```text
release/Pellucid-win32-x64/Pellucid.exe
```

> 打包脚本会自动复用本地 Electron 缓存目录（`%LOCALAPPDATA%\electron\Cache`），避免重复下载。重新打包前请先关闭正在运行的 `Pellucid.exe`。

---

## 配置说明

绝大多数配置（模型接入、常用模型收藏、视觉模型、单次文档注入预算、发送前审阅开关、主题外观、Obsidian Vault 路径、Notion Token 等）均可直接在桌面端 **设置** 面板中图形化修改并持久化。

如果仅通过命令行运行本地 Hub，也可复制环境变量模板：

```powershell
Copy-Item .env.example .env
```

- `PELLUCID_AI_MODEL` / `PELLUCID_AI_BASE_URL` / `PELLUCID_AI_KEY`：默认模型接入配置（本地模型允许 `http://localhost` 或回环地址）。
- `PELLUCID_VAULT`：Obsidian Vault 根目录（留空时导出至 `.pellucid/exports/`）。

> `.env`、`.pellucid/` 与本地数据库均已加入 `.gitignore`，不会被提交到版本库。

---

## 开发与校验命令

```powershell
# 全仓库 TypeScript 类型检查（Hub + Extension + Desktop）
corepack pnpm typecheck

# 运行本地 Hub 单元测试（检索、网页导入、服务端 API 与多版本对话）
corepack pnpm test

# 构建桌面端与 Chrome 扩展
corepack pnpm build
```

---

## 架构与开源致谢

- **本地核心**：[Node.js SQLite](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html) · [SQLite FTS5](https://www.sqlite.org/fts5.html) · [Fastify](https://github.com/fastify/fastify)
- **阅读与解析**：[PDF.js](https://github.com/mozilla/pdf.js) · [KaTeX](https://katex.org/) · [Mozilla Readability](https://github.com/mozilla/readability) · [Turndown](https://github.com/mixmark-io/turndown)
- **客户端框架**：[Electron](https://www.electronjs.org/) · [React](https://react.dev/) · [Vite](https://vite.dev/) · [WXT](https://wxt.dev/) · [Lucide Icons](https://lucide.dev/)
