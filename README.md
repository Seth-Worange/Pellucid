<div align="center">
  <img src="shared/brand/pellucid-emblem.svg" width="72" alt="Pellucid" />
  <h1>Pellucid</h1>
  <p><strong>本地优先的精读、批注与 AI 笔记工作台</strong></p>
  <p><a href="https://github.com/Seth-Worange/Pellucid/releases/latest">下载 Windows 版</a> · <a href="README.en.md">English</a></p>
</div>

在桌面上精读 PDF、Markdown 和网页，也可以用 Chrome 扩展直接在原网页划词批注。遇到难懂的段落、图表或公式时，带着原文问 AI，再把值得保留的内容整理成自己的笔记，存入 Notion、Obsidian 或 Typora。

![Pellucid 浅色阅读工作台，左侧是资料库，主区域展示继续阅读和资料卡片](docs/images/reading-desk-zh.webp)

## 从阅读到笔记

![四步阅读流程：打开资料、划词批注、提问与收录、整理发布](docs/images/workflow-zh.png)

| 阅读时 | Pellucid 可以做什么 |
| --- | --- |
| 打开和管理资料 | 多标签阅读 PDF、Markdown 和网页。网页可在线阅读或保存为离线快照，也可从 Zotero 的合集打开本地 PDF。 |
| 标记重点 | 用四色高亮、批注或矩形和圆形标记留住线索。选中文字时可以显示翻译；框选 PDF 区域可以截图提问。 |
| 深入追问 | 围绕选区、截图或文档内容提问。同一份资料可开启多个会话，回答中的资料引用可以跳回原文。 |
| 整理和导出 | 收录回答或提炼知识卡，结合正文和批注生成一份可编辑的阅读笔记。你可以检查改动、补写自己的判断，再同步到选定的笔记应用。 |

![深色阅读界面，右栏展开了知识卡与它依据的原始问答](docs/images/knowledge-card-zh.webp)

展开知识卡可以查看它依据的原始回答。发布笔记时，Pellucid 增量更新自己管理的内容区域，保留目标笔记中该区域之外的手写内容。

## 开始使用

1. 从 [GitHub Releases](https://github.com/Seth-Worange/Pellucid/releases/latest) 下载 `Pellucid-win32-x64.zip`，解压整个文件夹，双击 `Pellucid.exe`。
2. 首次打开时，可以在主页通过 **阅读入门** 跟着示例练习标注、提问和收录，无需配置模型。
3. 导入自己的资料。需要 AI 问答或整理时，在 **设置 → 模型接入** 配置模型。模型支持图片时，可以直接发送图片。
4. 在 **设置 → 导出** 选择笔记应用。Notion 使用连接令牌和已授权的页面或数据库，Obsidian 选择笔记库，Typora 选择 Markdown 导出目录。

<details>
<summary>预览交互式入门教程</summary>

![深色主页中的阅读入门教程，展示打开示例资料和光线折射示意图](docs/images/reading-guide-zh.webp)

</details>

## 数据保存在哪里

桌面端与 Chrome 扩展共用本机的 Local Hub。资料、离线归档、批注、对话和知识卡保存在本机的 SQLite 数据库和文件系统中。扩展通过配对令牌连接同一台电脑上的 Hub。

使用在线模型、联网检索、在线翻译或 Notion 同步时，相应内容会发送给配置的服务。本地模型可用于在本机完成模型推理。

## 从源码运行

使用 Node.js 24 和 Corepack（项目锁定 pnpm 版本）。以下命令在仓库根目录运行。

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm desktop
```

Electron 会管理本地 Hub。如需单独运行 Hub，可用 `corepack pnpm dev:hub`。独立运行的配置见 [`.env.example`](.env.example)。

<details>
<summary>构建并连接 Chrome 扩展（Chrome 116+）</summary>

```powershell
corepack pnpm --filter @pellucid/extension build
```

1. 在 `chrome://extensions` 开启开发者模式，通过 **加载已解压的扩展程序** 选择 `apps/extension/.output/chrome-mv3`。
2. 保持桌面端运行，在 **设置 → 连接** 的 **Chrome 扩展配对** 中复制配对令牌，粘贴到扩展侧栏。
3. 在目标网页启用 Pellucid 并授予该站点权限，即可划词标注、提问或归档。

</details>

| 命令 | 用途 |
| --- | --- |
| `corepack pnpm typecheck` | 检查桌面端、扩展和 Hub 的类型 |
| `corepack pnpm test` | 运行 Hub 测试 |
| `corepack pnpm build` | 构建桌面端和扩展 |
| `corepack pnpm package:win` | 在 Windows 上生成 `release/Pellucid-win32-x64.zip` |

[桌面端](apps/desktop) 使用 Electron、React 和 PDF.js，[Chrome 扩展](apps/extension) 使用 WXT，[Local Hub](apps/hub) 使用 Fastify、SQLite 和 FTS5。
