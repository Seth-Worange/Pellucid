export type Locale = 'zh' | 'en';

/** Concise inline bilingual helper for clean, 100% localized UI strings. */
export function L(locale: Locale, zh: string, en: string): string {
  return locale === 'en' ? en : zh;
}

const DICT: Record<string, { zh: string; en: string }> = {
  // Titlebar & Layout
  'app.subtitle': { zh: '本地阅读与知识提炼工作台', en: 'Local Reading & Knowledge Workbench' },
  'btn.home': { zh: '开始页', en: 'Home' },
  'btn.import': { zh: '导入', en: 'Import' },
  'layout.title': { zh: '界面排布', en: 'Layout' },
  'layout.classic': { zh: '经典三栏', en: 'Classic 3-Pane' },
  'layout.classicDesc': { zh: '资料 · 阅读 · 精读', en: 'Library · Reader · Studio' },
  'layout.swapped': { zh: '精读居左', en: 'Studio Left' },
  'layout.swappedDesc': { zh: '资料 · 精读 · 阅读', en: 'Library · Studio · Reader' },
  'layout.focus': { zh: '专注双栏', en: 'Focus 2-Pane' },
  'layout.focusDesc': { zh: '阅读 · 精读', en: 'Reader · Studio' },
  'layout.zen': { zh: '沉浸单栏', en: 'Zen Reader' },
  'layout.zenDesc': { zh: '全屏纯净阅读', en: 'Full-width reading' },

  // Sidebar
  'sidebar.library': { zh: '资料库', en: 'Library' },
  'sidebar.chats': { zh: '历史问答', en: 'Chats' },
  'sidebar.search': { zh: '搜索资料', en: 'Search library' },
  'filter.all': { zh: '全部资料', en: 'All Items' },
  'filter.pinned': { zh: '置顶收藏', en: 'Pinned' },
  'filter.active': { zh: '正在精读', en: 'Active' },
  'filter.unfiled': { zh: '未整理', en: 'Unfiled' },
  'filter.trash': { zh: '回收站', en: 'Trash' },
  'sidebar.empty': { zh: '暂无资料', en: 'No sources yet' },
  'sidebar.annotations': { zh: '批注', en: 'notes' },
  'sidebar.turns': { zh: '问答', en: 'chats' },

  // Inspector Tabs
  'tab.annotations': { zh: '摘记', en: 'Clippings' },
  'tab.highlights': { zh: '批注', en: 'Highlights' },
  'tab.questions': { zh: '问答', en: 'Chat' },
  'tab.saved': { zh: '收录', en: 'Saved' },
  'tab.note': { zh: '笔记', en: 'Draft' },

  // Saved Tab
  'saved.all': { zh: '全部', en: 'All' },
  'saved.cards': { zh: '知识卡', en: 'Cards' },
  'saved.answers': { zh: '问答收录', en: 'Saved Replies' },

  // Chat
  'chat.distill': { zh: '提炼知识卡', en: 'Distill Card' },
  'chat.temp': { zh: '临时', en: 'Temp' },
  'chat.tempHint': { zh: '临时对话 · 不保存历史', en: 'Temporary chat · not saved' },
  'chat.history': { zh: '历史会话', en: 'History' },
  'chat.clear': { zh: '清空聊天', en: 'Clear Chat' },
  'chat.clearConfirm': { zh: '确认清空？', en: 'Confirm Clear?' },
  'chat.review': { zh: '审阅', en: 'Review' },
  'chat.send': { zh: '发送', en: 'Send' },
  'chat.retry': { zh: '重试', en: 'Retry' },
  'chat.errTitle': { zh: '回复未能完成', en: 'Response failed' },
  'chat.placeholder': { zh: 'How can I help you today?', en: 'How can I help you today?' },
  'chat.placeholderSel': { zh: '围绕选中内容提问…', en: 'Ask about the selected passage…' },
  'chat.placeholderQueue': { zh: '输入追加下一个问题…', en: 'Type a follow-up question…' },

  // PDF Toolbar
  'pdf.outline': { zh: '目录', en: 'Outline' },
  'pdf.pan': { zh: '拖曳', en: 'Pan' },
  'pdf.text': { zh: '划词', en: 'Select' },
  'pdf.underline': { zh: '下划线', en: 'Underline' },
  'pdf.rect': { zh: '画框', en: 'Box' },
  'pdf.draw': { zh: '手写', en: 'Draw' },
  'pdf.area': { zh: '截图', en: 'Snip' },
  'pdf.undo': { zh: '撤销', en: 'Undo' },

  // Settings
  'settings.appearance': { zh: '外观', en: 'Appearance' },
  'settings.model': { zh: '模型接入', en: 'Models' },
  'settings.local': { zh: '本机服务', en: 'Local AI' },
  'settings.export': { zh: '导出', en: 'Export' },
  'settings.connection': { zh: '连接', en: 'Connection' },
  'settings.lang': { zh: '界面语言', en: 'Language' },
  'settings.themeMode': { zh: '外观模式', en: 'Theme Mode' },
  'settings.palette': { zh: '主题配色', en: 'Color Palette' },
  'settings.fonts': { zh: '字体与字号', en: 'Typography' },
  'settings.reset': { zh: '恢复默认', en: 'Reset' },
  'settings.saveModel': { zh: '保存模型配置', en: 'Save Model Settings' },
};

export function t(locale: Locale, key: string): string {
  return DICT[key]?.[locale] ?? DICT[key]?.zh ?? key;
}
