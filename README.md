# Pellucid

Pellucid 是一个本地优先的个人阅读与知识提炼工作台。在 Chrome 原网页上划词、标注和追问，在桌面端阅读 PDF、Markdown 和网页快照。两个入口共享来源、批注和对话，用户审阅并确认的知识卡片与研究笔记可增量导出到 Obsidian 或 Notion。

## 运行网页精读版

需要 Node.js 24 和 Chrome 116 或更新版本。依赖已安装、扩展已构建时，在仓库根目录直接启动本地服务。

```powershell
node.exe --env-file-if-exists=.env apps/hub/main.ts
```

首次检出或需要重新构建扩展时，使用 pnpm 11 安装依赖并打包，然后运行上面的启动命令。

```powershell
pnpm install --frozen-lockfile --store-dir .pnpm-store
pnpm build
```

1. 打开 `chrome://extensions`，启用开发者模式，选择「加载已解压的扩展程序」，选择 `apps/extension/.output/chrome-mv3`。
2. 打开一篇普通网页，从 Chrome 的拼图菜单把 Pellucid 固定到工具栏，再点工具栏上的图标。将本地服务输出路径里的 `pairing-token` 粘贴到侧边栏并连接。
3. 在侧边栏点「在此网站启用」，Chrome 询问权限时点「允许」。看到「选中文字开始精读」后，在原网页选中正文，然后点击选区旁的「高亮」或「问 AI」。首次操作归档正文，批注可在侧边栏编辑，重开页面时会恢复高亮。问答提交前可以查看将发送的正文、批注和对话摘录。
4. 在「笔记」中插入阅读摘记并手写记录。手写区自动保存。使用「AI 整理」生成候选稿后，选中要采纳的文字，再插入手写笔记。桌面端与 Chrome 侧栏同时修改时，会显示两个版本供你核对和合并。设置 `PELLUCID_VAULT` 后，Markdown 导出写入 Vault 的 `Pellucid/` 目录。留空时写入 `.pellucid/exports/`。再次导出只更新管理区，文件其他部分可在 Obsidian 自由编辑。

需要配置问答或 Vault 时，首次执行 `Copy-Item .env.example .env`。问答需要在 `.env` 中配置 `PELLUCID_AI_MODEL`、`PELLUCID_AI_BASE_URL` 和在线服务的 `PELLUCID_AI_KEY`，重启服务后重新连接扩展。模型服务须兼容流式 Chat Completions。本机模型允许 `http://localhost` 或回环地址。网页归档、批注和 Markdown 导出可独立使用。

首版的配对令牌、SQLite 和正文归档默认存放在 `.pellucid/`，模型密钥从忽略提交的 `.env` 读取。`pnpm dev:hub` 可自动重载本地服务，`pnpm typecheck` 和 `pnpm test` 用于验证变更。

## 开发顺序

| 阶段 | 交付范围 | 验收场景 |
| --- | --- | --- |
| 1 · 网页精读 | Chrome 原页划词、高亮和批注，首次保存时归档正文，侧边栏按选区或全文追问，精选内容生成可编辑笔记，增量导出 Markdown 和 Obsidian | 阅读一篇中英文技术文章，重开网页后恢复高亮。从回答中保存知识点并导出，在 Obsidian 手写一段内容，再次导出时只更新 Pellucid 管理区。 |
| 2 · 桌面阅读和 Notion | PDF 与 Markdown 共用本地核心，桌面可继续查看网页快照及其批注。增加基于官方 API 的 Notion 导出。 | 导入一份带双栏和公式的 PDF 与一份本地 Markdown，两者均可定位原文、标注和问答。Notion 重复导出更新同一页中的指定区块。 |
| 3 · 深度研究 | PDF 版面解析、OCR 和多模态解释，跨文档检索，完整备份与恢复，按需接入本地 MCP。 | 针对多份材料提出同一个问题，引用可以跳回各自的版本与位置。通过备份恢复后，来源、批注和知识卡片仍可追溯。 |

## 本地核心与客户端

- **本地核心**采用 Node.js 24 LTS、TypeScript、Fastify 和 pnpm workspace。SQLite 保存关系数据，文件系统保存 PDF、净化的 Markdown 快照和图片。首版使用 `node:sqlite` 与 FTS5，并把数据库访问集中在本地核心。部署桌面版前验证 Electron 内嵌 Node 对 SQLite、FTS5 和备份接口的支持。 [Node.js SQLite](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html) · [Fastify](https://github.com/fastify/fastify) · [SQLite FTS5](https://www.sqlite.org/fts5.html)
- **Chrome 扩展**采用 WXT、React、TypeScript 和 Manifest V3。内容脚本负责选区、定位和原页高亮，Chrome 原生侧边栏负责批注、问答和知识卡片。按站点授权，网页脚本无法读取配对令牌或模型密钥。服务暂时离线时，仅保留最少量待提交操作，恢复后凭操作 ID 去重。 [WXT](https://wxt.dev/guide/installation.html) · [Chrome Side Panel API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)
- **桌面端**采用 Electron 和 React，复用本地核心。PDF.js 提供渲染、文本层与基础阅读能力，Pellucid 在其上增加标注与截图。Markdown 采用 CodeMirror 6 和 remark/rehype，支持源码和预览切换、搜索、目录、代码、表格、公式与相对路径图片。PDF 基础体验包括连续滚动、翻页、缩放、目录、搜索和区域摘录。可移植标注导出与高保真布局解析分步实现。 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security) · [PDF.js](https://github.com/mozilla/pdf.js) · [CodeMirror](https://github.com/codemirror/dev) · [remark](https://github.com/remarkjs/remark)
- **本地通信**采用 `127.0.0.1` 上的版本化 REST API 与 SSE。核心校验请求来源、`Host` 和 API 路由的配对令牌。桌面端从应用资源加载界面，由 Electron 主进程验证核心身份并代理 API 请求。用户可在问答前查看发送给模型的正文、批注、对话摘录和截图。

## 来源、版本与定位

`Source` 代表原始材料，`SourceVersion` 保存某次归档的内容哈希与快照位置，`DocumentBlock` 保存章节、段落或页码及正文索引。`Annotation`、`Conversation` 和 `Message` 保留阅读过程。`Citation` 将回答关联到具体版本和位置，`Insight` 与 `Note` 记录用户确认的知识和笔记，`Export` 保存目标、上次导出版本及冲突状态。所有关联使用稳定 ID。

- **网页**在首次高亮或用户主动保存时归档。使用 Readability 从 DOM 副本提取正文并生成净化的 Markdown，同时保留原始 URL、采集时间、正文版本和内容哈希。原页锚点基于独立的规范化文本，避免把 DOM 文本偏移直接套到清洗后的 Markdown 上。定位依次检查原文与偏移是否一致、原文和前后缀是否唯一匹配，再检查有限范围内的近似匹配。遇到歧义时保留摘录、提示重新关联，并允许打开归档版本。 [W3C Web Annotation Data Model](https://www.w3.org/TR/annotation-model/) · [Mozilla Readability](https://github.com/mozilla/readability) · [Hypothesis 文本锚点](https://github.com/hypothesis/dom-anchor-text-quote)
- **本地文件**以内容哈希识别版本并保留原路径元数据。PDF 锚点记录页码、相对页面的归一化矩形和可用的引用文本，区域摘录另存图片。Markdown 锚点结合标题路径、块位置及引用文本。文件变更时保留旧版本及引用，允许用户检查并重新定位旧批注。

## 问答和知识提炼

上下文按选区、邻近段落、当前来源的相关批注、正文和必要的对话历史组装。短文在预算内纳入全文，长文保持选区及邻近内容的优先级，用章节结构与 FTS5 补足全文检索。中文检索单独检验短关键词与中英混排，三元分词覆盖不了的短词可通过受限字面搜索补足。后续按真实检索质量决定是否加入向量检索。 [FTS5 三元分词器](https://www.sqlite.org/fts5.html#the_trigram_tokenizer)

模型通过适配器提供流式问答，首版使用一个正式支持该用法的 OpenAI 兼容服务。每条证据带引用 ID，界面可跳转到网页高亮、PDF 页码或 Markdown 段落。回答呈现原文证据、个人批注与模型推断的来源。对话支持标星、选取回答片段和将多轮问答提炼为知识卡片。笔记草稿结合全文、批注和精选卡片，审阅后导出，并保留来源关系。

## 增量导出与恢复

- **Markdown 和 Obsidian**以稳定笔记 ID 绑定文件，Frontmatter 保存来源 ID 和笔记 ID。导出器只更新一对标记内的管理区，写入前比对既有内容和上次导出指纹。管理区被手工编辑、标记丢失或目标发生并发修改时，展示差异并保留文件。原子替换和本地导出记录支持故障恢复。
- **Notion**以笔记 ID 绑定 Page ID。导出时核对管理区的指纹，再用 Notion Markdown API 按原文替换管理区，保留区外内容。旧版页面首次同步会追加管理区并保留已有内容。创建请求结果不确定时先查找并核对目标。 [Notion 定向更新](https://developers.notion.com/reference/update-page-markdown)
- **本地备份**覆盖一致性 SQLite 快照、附件清单和哈希。核心提供单向可重复导出，归档、批注和聊天离线可读，云端问答与 Notion 推送需要网络。

## 开源组件与集成

Pellucid 独立维护数据模型与本地核心。首版采用 Mozilla Readability 提取正文，使用 Turndown 转换 Markdown。Hypothesis Client 与 Obsidian Web Clipper 用作标注和剪藏交互参考。桌面端计划采用 PDF.js，Gamma 的 PDF、Agent 和 MCP 工作流可用于验证设计，源码复用涉及 AGPL-3.0。项目自身许可证留待所有者确定。 [PDF.js 许可证](https://github.com/mozilla/pdf.js/blob/master/LICENSE) · [Mozilla Readability](https://github.com/mozilla/readability) · [Turndown](https://github.com/mixmark-io/turndown) · [Hypothesis Client](https://github.com/hypothesis/client) · [Obsidian Web Clipper](https://github.com/obsidianmd/obsidian-clipper) · [Gamma](https://github.com/tim4431/gamma)

本地 MCP 在核心数据模型稳定后接入，优先开放来源检索、归档正文、批注和知识卡片的只读访问。浏览器和桌面客户端继续复用本地核心 API。 [MCP 传输规范](https://modelcontextprotocol.io/specification/latest/basic/transports)

## Windows 环境记录

已检查 Git 2.53.0、Node.js 24.15.0、npm 11.12.1、pnpm 11.25.0 和 Chrome 158.0.8127.37。Node 内置 SQLite 为 3.51.3，已实测创建 FTS5 表并执行英文和中文检索。Python 3.11.4 已可用，留作后续 PDF 解析候选环境。第一阶段所需的基础工具已齐备，项目依赖随正式开发锁定。
