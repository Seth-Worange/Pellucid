import { useId, useState } from 'react';
import { BookOpen, ChevronDown, ExternalLink } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

export function UserGuide({ locale }: { locale: Locale }) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  const tr = (zh: string, en: string) => L(locale, zh, en);
  const guideUrl = 'https://pellucid-reading.tranquilgoose9.chatgpt.site/' + tr('guide.html', 'guide-en.html');
  const topics = [
    [tr('导入和查找资料', 'Import and find sources'),
      tr('点左上角「＋」打开 PDF、Markdown 或 TXT，也可以粘贴网址。网页可在线阅读，或保存离线正文。', 'Use + to open a PDF, Markdown or TXT file, or paste a link. Read the live page or save an offline copy.'),
      tr('选择「资料库」「已置顶」「未整理」或合集，再按「资料」或「笔记」筛选。搜索只查当前范围，点「在整个资料库中搜索」可扩大范围。', 'Choose Library, Pinned, Unfiled or a collection, then filter by Sources or Notes. Use Search entire library to search beyond this view.')],
    [tr('接入本机模型', 'Connect a local model'),
      tr('使用 Ollama 或 LM Studio 时，先下载模型并启动本地服务。使用 Codex CLI 时，先在终端运行 codex login 完成登录。', 'For Ollama or LM Studio, download a model and start the local server. For Codex CLI, run codex login in a terminal first.'),
      tr('打开「设置 → 本机服务」，点「重新扫描」，在目标服务旁点「一键接入」。回到问答框左下角选择模型。', 'Go to Settings → Local AI, choose Rescan, then Connect next to the service. Select a model in the bottom left of Chat.'),
      tr('未找到服务时，确认服务端口或命令行可用，再重启 Pellucid。CLI 可能将内容发送给云端模型。', 'If missing, check the server port or CLI in a terminal, then restart Pellucid. A CLI may send content to a cloud model.')],
    [tr('通过 API 使用模型', 'Connect an API'),
      tr('在「模型接入」选择与服务商相符的协议，填入接口地址和密钥，获取模型，选择后保存。也可以手填模型 ID。', 'In Models, select the provider protocol, enter the endpoint and key, fetch or enter a model ID and save.'),
      tr('打开一份资料，在问答里试问「作者的主要结论是什么？」。点击回答中的引用可回到原文。', 'Open a document and ask “What is the main finding?” Select a citation to jump to the passage.')],
    [tr('核对外部资料', 'Check external sources'),
      tr('直接问「这篇论文有哪些后续研究？」。问答会按需检索，点击回答中的 [W1] 等标记可查看网页来源。', 'Ask “What follow-up work has been published?” Chat can look up related work. Select a citation such as [W1] to see the web source.'),
      tr('检索会把关键词发给搜索服务。如需限定范围，在问题里写「仅根据原文」或「不要联网」。', 'Search terms go to the search provider. To stay within your document, add “Use only the paper” or “Do not browse” to your question.')],
    [tr('把 PDF 图表或公式发给 AI', 'Ask about a PDF figure or equation'),
      tr('在 PDF 工具条选择「截图」，拖出矩形，连同图例、坐标轴和图注一起框住。窄窗口里先展开「标注」。', 'Select Snip on the PDF toolbar and drag around the figure, axes and caption. On narrow screens open the annotation menu first.'),
      tr('点浮动工具条的星芒图标。确认问答框出现图片后，选择支持图片的模型，输入问题或直接发送。', 'Click the sparkle button. Check the image thumbnail in Chat, choose a vision model and send it with or without a question.'),
      tr('复杂公式复制后有误，也可框选公式，请模型转成 LaTeX 并解释符号。', 'If a complex equation copies incorrectly, snip it and ask the model to transcribe it into LaTeX and explain the symbols.')],
    [tr('高亮、批注和翻译', 'Highlight, annotate and translate'),
      tr('在「摘记 → 批注」点击「插入笔记」，将选中的文字或截图连同批注追加到当前资料的笔记。', 'In Clippings → Highlights, select Insert into note to append the passage or screenshot and your comment to the reading note.'),
      tr('划词后点颜色高亮，点气泡写批注。在「摘记」点击条目回到原文，双击原文标记可查看批注。', 'Select text and choose a color or the comment bubble. Select a clipping to return to the source, or double-click a mark to find its annotation.'),
      tr('在「常规」打开划词翻译。默认必应，选中的内容会发送给所选翻译服务。', 'Turn on Selection translation in General. Selected text goes to the chosen translator, Bing by default.')],
    [tr('对照阅读', 'Read side by side'),
      tr('把第二份资料或标签拖到阅读区边缘。拖动分隔线调整大小，双击均分。第三份资料替换目标栏。', 'Drag a source or tab to a reader edge. Resize using the divider or double-click to split evenly. A third source replaces the target pane.'),
      tr('拖动栏标题旁的点阵手柄调整布局。拖到底部红色关闭按钮再松开，只会关闭该栏，资料仍在。', 'Drag a pane by its dotted handle to move it. Drop it on the red button at the bottom to close the pane. Your sources stay in the library.')],
    [tr('合集研究','Collection research'),
      tr('右键合集选择「合集研究」。勾选要使用的资料和笔记，可直接提问、要求对比或撰写综述。','Right-click a collection and choose Collection research. Select sources and notes, then ask a question, compare sources or generate a review.'),
      tr('点击引用编号核对摘录。选择「保存为笔记」可将结果和来源链接存入当前合集。','Click an evidence number to check the excerpt. Save as note creates a note with source links in this collection.')],
    [tr('管理子合集','Organize subcollections'),
      tr('在左侧合集上点击文件夹加号新建子合集。右键可移动、重命名或在其中新建笔记。选择父合集可查看下级资料。','Click the folder plus on a collection to create a subcollection. Right-click to move, rename or create a note inside it. A parent includes items from its subcollections.'),
      tr('把资料拖到另一个合集即可同时归入两处。在「⋯ → 所属合集」勾选或取消勾选，原文和阅读笔记会一起调整。','Drag an item to another collection to keep it in both. Under ⋯ → Collections, check or uncheck locations for the source and its reading note together.')],
    [tr('新建笔记与切换编辑方式', 'Create a note and switch editing modes'),
      tr('选中合集，点左上角「＋」→「新建笔记」。阅读时打开右侧「笔记」记录想法。两种笔记都会自动保存，可在左侧筛选「笔记」查看。', 'Select a collection and choose + → New note in the top bar. Use Note on the right to take reading notes. Both save automatically and appear under Notes.'),
      tr('点「</>」切换到 Markdown 源码，点铅笔恢复直接编辑。也可以按 Ctrl + /（Mac 上为 ⌘ + /）切换。', 'Select </> for Markdown source or the pen for live preview. Press Ctrl + / (⌘ + / on Mac) to toggle.'),
      tr('在笔记右上角「⋯」中选「全宽」可展开当前笔记。「笔记字体」默认跟随系统，应用到本机所有笔记。源码和代码块使用等宽字体。', 'Choose ⋯ → Full width for the current note or Note font for all notes. The font applies to all notes on this device and defaults to the system font. Markdown source and code blocks stay monospaced.')],
    [tr('编辑表格与正文','Edit tables and text'),
      tr('在单元格内按 Tab 换到下一格，按 Enter 换到下一行。按 Ctrl + Enter（Mac 上为 ⌘ + Enter）或点表格工具栏的转弯箭头，在表格下方输入正文。','In a cell, use Tab for the next cell or Enter for the next row. Press Ctrl + Enter (⌘ + Enter on Mac) or use the bent arrow in the table toolbar to write below the table.'),
      tr('选中文字按 Ctrl + B 加粗。引用到此结束时，在空引用行按 Enter 回到正文。用笔记工具栏左侧的箭头撤销或重做。','Select text and press Ctrl + B (⌘ + B on Mac) for bold. Press Enter on an empty quote line to return to normal text. Use the arrows on the left of the toolbar to undo and redo.')],
    [tr('插入流程图', 'Insert a diagram'),
      tr('在工具栏或行首「＋」中选择「插入流程图」，修改 Mermaid 示例后插入。拖动右侧手柄调整宽度，点铅笔编辑源码。', 'Choose Insert flowchart in the toolbar or the + menu beside a line. Edit the Mermaid example and insert it. Drag the right handle to resize or click the pencil to edit.')],
    [tr('引用资料与保留笔记','Cite sources and keep notes'),
      tr('在独立笔记中点「⋯ → 引用资料」添加原文。编辑时按住 Ctrl 或 ⌘ 点击引用即可打开原文。在资料的「⋯ → 关联笔记」中，点击分栏图标对照阅读。','Choose ⋯ → Cite sources in a standalone note. Ctrl-click or ⌘-click a citation while editing to open its source. Under ⋯ → Linked notes on the source, click the split icon to compare.'),
      tr('在阅读笔记的「⋯」中选择「另存为独立笔记」。移走原文时，也可以在确认框勾选「另存一份独立笔记」。还原原文后，两份笔记分别保留。','Use ⋯ → Save as standalone note in a reading note. You can also keep a copy when moving the source to Trash. Restoring the original keeps both notes.')],
    [tr('编辑笔记与表格', 'Edit notes and tables'),
      tr('用标题菜单设置级别。悬停在编辑区侧边的短线上，点击标题跳转。从笔记右上角「⋯ → 笔记目录」更换目录位置。', 'Choose a heading level. Hover over the lines at the edge of the editor and click a heading to jump. Choose a side under ⋯ → Note outline.'),
      tr('拖选网格设置行列数。点击表格左侧或顶部的短条选中行列，再用上方的按钮增删。拖动单元格边界调整行高或列宽，拖动右下角调整整张表格。', 'Drag across the grid to choose rows and columns. Select a row or column by its handle, then use the controls above the table. Drag a cell border to resize a row or column, or the lower-right corner to resize the whole table.'),
      tr('点击行首「＋」插入内容。选中图片、分割线或公式后按 Delete 删除。再次点击公式可修改 LaTeX。', 'Click + beside a line to insert a block. Select an image, divider or equation and press Delete to remove it. Click an equation again to edit its LaTeX.'),
      tr('点击代码块的语言标签更换语言，点击右上角复制代码。要删除整块，点击左侧的花括号，再按 Delete。', 'Click the language label to change the highlighting or the copy icon at the top right to copy the code. To delete a block, click the braces on the left and press Delete.')],
    [tr('整理与导出笔记', 'Write and export notes'),
      tr('在「笔记依据」填写阅读目的，查看候选问答。开启「自动整理此资料」后，可在「查看更新」核对并采纳草稿。', 'Set a goal and review candidate questions in Note sources. Turn on Auto-draft for this source to review and accept suggestions as you read.'),
      tr('在资料问答中选中原文，发送“把这段的要点整理进笔记”，或指定上一条回答中的某一点。', 'Select a passage and ask “Add these key points to my reading note” or name a specific point from the previous answer.'),
      tr('在左侧选择「笔记」并打开一篇笔记，用右上角「⋯」导出 Markdown 或 PDF。在「设置 → 导出」配置 Notion、Obsidian 或 Typora。', 'Open Notes and use ⋯ to export Markdown or PDF. Set up Notion, Obsidian or Typora in Settings → Export.')],
    [tr('账户与云端同步', 'Account and cloud sync'),
      tr('点击右上角头像登录。同步默认关闭，在「设置 → 存储与同步 → 云端同步」选择内容并开启。', 'Sign in from the avatar at the top right. Sync is off by default. Choose what to sync in Settings → Storage & sync → Cloud sync, then enable it.'),
      tr('修改和删除会同步到同一账户的其他同步设备。出现冲突时，先对照本机和云端版本再决定保留哪一份。', 'Edits and deletions apply to other devices syncing with this account. If there is a conflict, compare the local and cloud versions before choosing one.')],
    [tr('关闭窗口与退出', 'Close the window or quit'),
      tr('默认关闭窗口后，Pellucid 仍在托盘运行，扩展可以继续连接。要同时退出托盘，打开「设置 → 常规 → 关闭窗口时完全退出」。', 'Closing the window keeps Pellucid in the system tray so the extension can stay connected. To quit instead, turn on Settings → General → Quit when closing the window.')],
    [tr('使用浏览器扩展', 'Use the browser extension'),
      tr('在「设置 → 连接」打开扩展目录。在浏览器扩展页开启开发者模式，选择「加载已解压的扩展程序」。', 'Open the extension folder from Settings → Connection. Enable developer mode on the browser extensions page and choose Load unpacked.'),
      tr('核对两端配对码。单独下载的扩展可在「连接」复制令牌手动配对。在网页选中文字，右键点「向 Pellucid 提问」。扩展设置中可开启自动划词。', 'Match the codes, or copy the token from Connection to pair a separate extension manually. Right-click selected text and choose 向 Pellucid 提问. Enable automatic selection tools in extension settings.')],
  ];
  return <div className="help-guide">
    <div className="section-head">
      <button type="button" className="guide-toggle" aria-expanded={expanded} aria-controls={panel}
        onClick={() => setExpanded(open => !open)}>
        <BookOpen size={17} />{tr('用户指南','User guide')}<ChevronDown size={14} />
      </button>
      <a className="tool-btn" href={guideUrl} target="_blank" rel="noreferrer" onClick={e => {
        const bridge = (window as unknown as { pellucidDesktop?: { openExternal?: (url: string) => Promise<boolean> } }).pellucidDesktop;
        if (bridge?.openExternal) { e.preventDefault(); void bridge.openExternal(guideUrl); }
      }}>{tr('官网图文教程', 'Illustrated guide')} <ExternalLink size={14} /></a>
    </div>
    <div id={panel} hidden={!expanded} className="guide-topics">
      {topics.map(([heading, ...steps]) => <details key={heading} name={panel}>
        <summary>{heading}<ChevronDown size={14} /></summary>
        <ol>{steps.map(step => <li key={step}>{step}</li>)}</ol>
      </details>)}
    </div>
  </div>;
}
