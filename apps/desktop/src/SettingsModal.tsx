import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity, AlertCircle, Brain, Cable, Check, Copy, Cpu, Eye, FileOutput, FileText, FolderOpen,
  Image as ImageIcon, Layers, Monitor, Paintbrush, Palette, Plus, RefreshCw, RotateCcw, Search, Sparkles, Star, Terminal, Type, X, Zap,
} from 'lucide-react';
import type {
  AiProtocol, HubSettingsPatch, HubSettingsView, HubStatus, LocalAiProvider, ModelCapabilities, ModelOption, ReasoningEffort,
} from '../../../shared/protocol.ts';
import { REASONING_LABELS, REVIEW_EVERY_SEND_KEY, reasoningProfile } from '../../../shared/protocol.ts';
import { L, t, type Locale } from './i18n.ts';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ColorPalette = 'codex' | 'midnight' | 'paper' | 'forest' | 'rosewood';
type SettingsTab = 'appearance' | 'model' | 'local' | 'export' | 'connection';

export const PALETTE_OPTIONS: Array<{ id: ColorPalette; label: string; labelEn: string; desc: string; descEn: string; light: string; dark: string; accent: string }> = [
  { id: 'codex', label: '墨石', labelEn: 'Graphite', desc: '中性石墨', descEn: 'Neutral slate', light: '#f8f8f8', dark: '#0d0d0d', accent: '#3b82f6' },
  { id: 'midnight', label: '午夜', labelEn: 'Midnight', desc: '深海蓝灰', descEn: 'Deep navy', light: '#f4f6fa', dark: '#111318', accent: '#2b88eb' },
  { id: 'paper', label: '暖纸', labelEn: 'Parchment', desc: '护眼羊皮纸', descEn: 'Warm paper', light: '#f7f3ea', dark: '#191613', accent: '#c57b2a' },
  { id: 'forest', label: '松烟', labelEn: 'Forest', desc: '沉静松青', descEn: 'Calm sage', light: '#f3f7f5', dark: '#101715', accent: '#22996a' },
  { id: 'rosewood', label: '暮霞', labelEn: 'Rosewood', desc: '克制紫灰', descEn: 'Muted plum', light: '#f7f4f9', dark: '#15121b', accent: '#8b6be8' },
];

interface Props {
  token: string;
  tokenInput: string;
  setTokenInput: (v: string) => void;
  authError: string;
  status: HubStatus;
  locale: Locale;
  setLocale: (l: Locale) => void;
  theme: ThemeMode;
  setTheme: (mode: ThemeMode) => void;
  palette: ColorPalette;
  setPalette: (p: ColorPalette) => void;
  glassAlpha: number;
  setGlassAlpha: (v: number) => void;
  glassBlur: number;
  setGlassBlur: (v: number) => void;
  onResetGlass: () => void;
  toolbarGlassAlpha: number;
  setToolbarGlassAlpha: (v: number) => void;
  toolbarGlassBlur: number;
  setToolbarGlassBlur: (v: number) => void;
  onResetToolbarGlass: () => void;
  fontEn: string;
  setFontEn: (v: string) => void;
  fontZh: string;
  setFontZh: (v: string) => void;
  uiFontSize: number;
  setUiFontSize: (v: number) => void;
  onResetFontSize: () => void;
  hasDesktopBridge: boolean;
  initialTab?: SettingsTab;
  onCopyToken?: () => Promise<boolean>;
  onPickDirectory?: () => Promise<string | null>;
  onReconnect: (value: string) => Promise<void>;
  onStatusChange: (status: HubStatus) => void;
  onClose: () => void;
  apiFetch: <T>(path: string, token: string, body?: unknown, method?: string) => Promise<T>;
}

const NAV_ITEMS: Array<{ id: SettingsTab; label: string; labelEn: string; desc: string; descEn: string; icon: typeof Palette }> = [
  { id: 'appearance', label: '外观', labelEn: 'Appearance', desc: '主题、字体与玻璃', descEn: 'Theme, typography & glass', icon: Paintbrush },
  { id: 'model', label: '模型接入', labelEn: 'Models', desc: '协议、接口与模型配置', descEn: 'Providers, endpoints & models', icon: Layers },
  { id: 'local', label: '本机服务', labelEn: 'Local AI', desc: '发现本机 AI 工具与服务', descEn: 'Scan local CLIs & servers', icon: Monitor },
  { id: 'export', label: '导出', labelEn: 'Export', desc: 'Obsidian 与 Notion', descEn: 'Obsidian Vault & Notion sync', icon: FileOutput },
  { id: 'connection', label: '连接', labelEn: 'Connection', desc: '服务状态与配对', descEn: 'Hub status & extension pairing', icon: Cable },
];

const EN_FONT_OPTIONS = [
  { value: 'system', label: 'Segoe UI（默认）', labelEn: 'Segoe UI (Default)' },
  { value: 'inter', label: 'Inter', labelEn: 'Inter' },
  { value: 'google', label: 'Google Sans / Roboto', labelEn: 'Google Sans / Roboto' },
  { value: 'sf', label: 'SF Pro / Helvetica', labelEn: 'SF Pro / Helvetica' },
  { value: 'georgia', label: 'Georgia（衬线）', labelEn: 'Georgia (Serif)' },
  { value: 'mono', label: 'JetBrains Mono（等宽）', labelEn: 'JetBrains Mono (Mono)' },
];

const ZH_FONT_OPTIONS = [
  { value: 'yahei', label: '微软雅黑 UI（默认）', labelEn: 'Microsoft YaHei UI (Default)' },
  { value: 'pingfang', label: '苹方 / 鸿蒙黑体', labelEn: 'PingFang / HarmonyOS Sans' },
  { value: 'noto', label: '思源黑体（Noto Sans SC）', labelEn: 'Noto Sans SC' },
  { value: 'serif', label: '思源宋体 / 宋体', labelEn: 'Noto Serif SC' },
  { value: 'kaiti', label: '霞鹜文楷 / 楷体', labelEn: 'LXGW WenKai / KaiTi' },
];

const PROTOCOL_OPTIONS: Array<{ id: AiProtocol; label: string; labelEn: string; badge: string; badgeEn: string; defaultUrl?: string }> = [
  { id: 'openai', label: 'OpenAI 兼容', labelEn: 'OpenAI Compatible', badge: '/chat/completions', badgeEn: '/chat/completions', defaultUrl: 'https://api.openai.com/v1' },
  { id: 'openai-responses', label: 'OpenAI Responses', labelEn: 'OpenAI Responses', badge: '/responses', badgeEn: '/responses', defaultUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', labelEn: 'Anthropic', badge: '/messages', badgeEn: '/messages', defaultUrl: 'https://api.anthropic.com/v1' },
  { id: 'gemini', label: 'Google Gemini', labelEn: 'Google Gemini', badge: 'generateContent', badgeEn: 'generateContent', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'codex-cli', label: '本机 Codex 登录态', labelEn: 'Local Codex Login', badge: '免 Key CLI', badgeEn: 'No-key CLI' },
  { id: 'claude-cli', label: '本机 Claude CLI', labelEn: 'Local Claude CLI', badge: '免 Key CLI', badgeEn: 'No-key CLI' },
];

const REASONING_EN: Record<ReasoningEffort, string> = {
  auto: 'Auto', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max',
};

const PROVIDER_PRESETS: Array<{
  label: string;
  protocol: AiProtocol;
  url: string;
  model: string;
}> = [
  { label: 'OpenAI', protocol: 'openai', url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Anthropic', protocol: 'anthropic', url: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  { label: 'Gemini', protocol: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
  { label: 'DeepSeek', protocol: 'openai', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenCode Go', protocol: 'openai', url: 'https://opencode.ai/inference/go/openai/v1', model: 'deepseek-v4.1-flash' },
  { label: 'OpenCode Zen', protocol: 'openai', url: 'https://opencode.ai/zen/v1', model: 'hy4-flash-free' },
  { label: 'OpenCode Claude', protocol: 'anthropic', url: 'https://opencode.ai/zen/v1', model: 'claude-sonnet-4-5' },
  { label: 'OpenRouter', protocol: 'openai', url: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { label: 'Ollama', protocol: 'openai', url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { label: 'LM Studio', protocol: 'openai', url: 'http://127.0.0.1:1234/v1', model: '' },
];

function AnimatedSegment<T extends string>({
  value, options, onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  const index = Math.max(0, options.findIndex(o => o.value === value));
  return (
    <div className="anim-seg" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      <span
        className="anim-seg-pill"
        style={{
          width: `calc((100% - 4px) / ${options.length})`,
          transform: `translateX(${index * 100}%)`,
        }}
      />
      {options.map(opt => (
        <button
          key={opt.value}
          type="button"
          className="anim-seg-btn"
          aria-pressed={value === opt.value}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function SettingsModal({
  token, tokenInput, setTokenInput, authError, status,
  locale, setLocale, theme, setTheme, palette, setPalette,
  glassAlpha, setGlassAlpha, glassBlur, setGlassBlur, onResetGlass,
  toolbarGlassAlpha, setToolbarGlassAlpha, toolbarGlassBlur, setToolbarGlassBlur, onResetToolbarGlass,
  fontEn, setFontEn, fontZh, setFontZh, uiFontSize, setUiFontSize, onResetFontSize,
  hasDesktopBridge, initialTab = 'appearance', onCopyToken, onPickDirectory, onReconnect, onStatusChange, onClose, apiFetch,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [copiedToken, setCopiedToken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const [aiProtocol, setAiProtocol] = useState<AiProtocol>('openai');
  const [aiBaseUrl, setAiBaseUrl] = useState('https://api.openai.com/v1');
  const [savedBaseUrl, setSavedBaseUrl] = useState('https://api.openai.com/v1');
  const [aiModel, setAiModel] = useState('');
  const [aiVisionModel, setAiVisionModel] = useState('');
  const [aiFavoriteModels, setAiFavoriteModels] = useState<ModelOption[]>([]);
  const [aiReasoningEffort, setAiReasoningEffort] = useState<ReasoningEffort>('auto');
  const effortLevels = reasoningProfile(aiProtocol, aiModel.trim())?.levels;
  const [aiKey, setAiKey] = useState('');
  const [clearAiKey, setClearAiKey] = useState(false);
  const [hasAiKey, setHasAiKey] = useState(false);
  const [aiContextChars, setAiContextChars] = useState(24_000);
  const [reviewEachSend, setReviewEachSend] = useState(() => localStorage.getItem(REVIEW_EVERY_SEND_KEY) === '1');

  const [models, setModels] = useState<ModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelTarget, setModelTarget] = useState<'primary' | 'vision'>('primary');
  const [visionOnly, setVisionOnly] = useState(false);
  const [capHover, setCapHover] = useState<{ model: ModelOption; rect: DOMRect } | null>(null);

  const [localProviders, setLocalProviders] = useState<LocalAiProvider[]>([]);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [scannedOnce, setScannedOnce] = useState(false);

  const [vault, setVault] = useState('');
  const [notionParentId, setNotionParentId] = useState('');
  const [notionParentType, setNotionParentType] = useState<'page' | 'database'>('page');
  const [notionToken, setNotionToken] = useState('');
  const [clearNotionToken, setClearNotionToken] = useState(false);
  const [hasNotionToken, setHasNotionToken] = useState(false);
  const [parserUrl, setParserUrl] = useState('');

  const backdropDownRef = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const applyView = useCallback((settings: HubSettingsView) => {
    setAiProtocol(settings.aiProtocol || 'openai');
    setAiBaseUrl(settings.aiBaseUrl);
    setSavedBaseUrl(settings.aiBaseUrl);
    setAiModel(settings.aiModel);
    setAiVisionModel(settings.aiVisionModel);
    setAiFavoriteModels(settings.aiFavoriteModels ?? []);
    setAiReasoningEffort(settings.aiReasoningEffort ?? 'auto');
    setHasAiKey(settings.hasAiKey);
    setAiContextChars(settings.aiContextChars);
    setVault(settings.vault);
    setNotionParentId(settings.notionParentId);
    setNotionParentType(settings.notionParentType);
    setHasNotionToken(settings.hasNotionToken);
    setParserUrl(settings.parserUrl);
  }, []);

  useEffect(() => {
    let active = true;
    void apiFetch<{ settings: HubSettingsView }>('/v1/settings', token)
      .then(({ settings }) => { if (active) applyView(settings); })
      .catch(err => { if (active) setErrMsg(err instanceof Error ? err.message : L(locale, '读取设置失败', 'Failed to load settings')); });
    return () => { active = false; };
  }, [apiFetch, applyView, token]);

  const scanLocal = useCallback(async () => {
    if (!hasDesktopBridge) return;
    setScanningLocal(true);
    setErrMsg('');
    try {
      const res = await apiFetch<{ providers: LocalAiProvider[] }>('/v1/ai/local-scan', token);
      setLocalProviders(res.providers);
      setScannedOnce(true);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : L(locale, '扫描本机 AI 失败', 'Failed to scan local AI'));
    } finally {
      setScanningLocal(false);
    }
  }, [apiFetch, hasDesktopBridge, token]);

  useEffect(() => {
    if (tab === 'local' && !scannedOnce && hasDesktopBridge) {
      void scanLocal();
    }
  }, [hasDesktopBridge, scanLocal, scannedOnce, tab]);

  async function savePatch(patch: HubSettingsPatch, customNotice?: string) {
    if (!hasDesktopBridge) return;
    setSaving(true);
    setErrMsg('');
    setSavedMsg('');
    try {
      const res = await apiFetch<{ settings: HubSettingsView; status: HubStatus }>('/v1/settings', token, patch, 'PUT');
      applyView(res.settings);
      setAiKey('');
      setClearAiKey(false);
      setNotionToken('');
      setClearNotionToken(false);
      onStatusChange(res.status);
      setSavedMsg(customNotice || L(locale, '设置已保存并立即生效', 'Settings saved and applied'));
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : L(locale, '保存设置失败', 'Failed to save settings'));
    } finally {
      setSaving(false);
    }
  }

  async function fetchModels() {
    if (!hasDesktopBridge) return;
    setLoadingModels(true);
    setErrMsg('');
    setSavedMsg('');
    try {
      const res = await apiFetch<{ models: ModelOption[] }>('/v1/models/list', token, {
        aiProtocol,
        aiBaseUrl,
        ...(aiKey.trim() ? { aiKey: aiKey.trim() } : {}),
      });
      setModels(res.models);
      setModelPickerOpen(true);
      if (res.models.length === 0) {
        setSavedMsg(L(locale, '连接成功，但接口未返回模型列表，可直接手动输入模型 ID', 'Connected, but endpoint returned no models — enter a model ID manually'));
      } else {
        setSavedMsg(L(locale, `已发现 ${res.models.length} 个可用模型，点击即可填入当前选中的模型框`, `Found ${res.models.length} models — click any row to assign to the active target`));
      }
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : L(locale, '查询可用模型失败', 'Failed to fetch models'));
    } finally {
      setLoadingModels(false);
    }
  }

  const isCliMode = aiProtocol === 'codex-cli' || aiProtocol === 'claude-cli';
  const endpointChanged = !isCliMode && aiBaseUrl.trim().replace(/\/+$/, '') !== savedBaseUrl.trim().replace(/\/+$/, '');
  const navIndex = Math.max(0, NAV_ITEMS.findIndex(n => n.id === tab));

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    return models.filter(m => {
      if (modelTarget === 'vision' && visionOnly && !m.capabilities?.vision) return false;
      if (!q) return true;
      return m.id.toLowerCase().includes(q) || (m.label?.toLowerCase().includes(q) ?? false);
    });
  }, [modelFilter, modelTarget, models, visionOnly]);

  const openCodeProtocolHint = useMemo(() => {
    if (!aiBaseUrl.toLowerCase().includes('opencode.ai')) return null;
    const m = aiModel.toLowerCase();
    if (m.includes('claude') && aiProtocol !== 'anthropic') {
      return { target: 'anthropic' as AiProtocol, text: L(locale, '检测到 OpenCode 上的 Claude 模型，建议切换为 Anthropic 协议', 'Detected a Claude model on OpenCode — switch to Anthropic protocol') };
    }
    if ((m.includes('gpt') || m.includes('o3') || m.includes('qwen') || m.includes('deepseek')) && aiProtocol === 'anthropic') {
      return { target: 'openai' as AiProtocol, text: L(locale, '检测到非 Claude 模型，建议切换为 OpenAI 兼容协议', 'Detected a non-Claude model — switch to OpenAI Compatible protocol') };
    }
    return null;
  }, [aiBaseUrl, aiModel, aiProtocol, locale]);

  return (
    <div
      className="modal-backdrop"
      onPointerDown={e => { backdropDownRef.current = e.target === e.currentTarget; }}
      onClick={e => {
        if (backdropDownRef.current && e.target === e.currentTarget) onClose();
        backdropDownRef.current = false;
      }}
    >
      <section
        className="settings-shell glass-modal"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={L(locale, '设置', 'Settings')}
      >
        <aside className="settings-sidebar" aria-label={L(locale, '设置分类', 'Settings sections')}>
          <div className="settings-sidebar-head">
            <h2>{L(locale, '设置', 'Settings')}</h2>
          </div>

          <nav className="settings-nav" role="tablist" aria-orientation="vertical">
            {NAV_ITEMS.map(item => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`settings-nav-item${active ? ' active' : ''}`}
                  onClick={() => { setTab(item.id); setSavedMsg(''); setErrMsg(''); }}
                >
                  <Icon size={16} strokeWidth={1.6} aria-hidden="true" />
                  <span>{locale === 'en' ? item.labelEn : item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="settings-sidebar-foot">
            <div className="settings-mini-status">
              <span className={`dot${status.aiEnabled ? ' online' : ''}`} />
              <span className="settings-mini-text">
                {status.aiEnabled ? (status.aiModel || L(locale, 'AI 已就绪', 'AI Ready')) : L(locale, 'AI 未配置', 'AI Not Configured')}
              </span>
            </div>
          </div>
        </aside>

        <div className="settings-content-col">
          <header className="settings-content-head">
            <div>
              <h3>{locale === 'en' ? NAV_ITEMS[navIndex]?.labelEn : NAV_ITEMS[navIndex]?.label}</h3>
              <p className="settings-head-desc">{locale === 'en' ? NAV_ITEMS[navIndex]?.descEn : NAV_ITEMS[navIndex]?.desc}</p>
            </div>
            <button type="button" className="icon-btn sm" onClick={onClose} aria-label={L(locale, '关闭设置', 'Close settings')}>
              <X size={16} />
            </button>
          </header>

          {(errMsg || savedMsg) && (
            <div className="settings-banners">
              {errMsg && <p className="error" role="alert"><AlertCircle size={14} /> {errMsg}</p>}
              {savedMsg && <p className="notice" role="status"><Check size={14} /> {savedMsg}</p>}
            </div>
          )}

          <div className="settings-scroll">
            <div key={tab} className="settings-pane">
              {tab === 'appearance' && (
                <div className="settings-stack">
                  <div className="settings-card settings-stack">
                    <div className="setting-row">
                      <div>
                        <div className="field-title">{t(locale, 'settings.lang')}</div>
                        <div className="field-hint">{L(locale, '切换中文或英文界面', 'Switch between Chinese and English UI')}</div>
                      </div>
                      <div className="seg-fixed">
                        <AnimatedSegment
                          value={locale}
                          onChange={setLocale}
                          options={[
                            { value: 'zh', label: '中文' },
                            { value: 'en', label: 'English' },
                          ]}
                        />
                      </div>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="field-title">{t(locale, 'settings.themeMode')}</div>
                        <div className="field-hint">{L(locale, '跟随系统自动切换浅色或深色界面', 'Follow system or choose light / dark mode')}</div>
                      </div>
                      <div className="seg-fixed">
                        <AnimatedSegment
                          value={theme}
                          onChange={setTheme}
                          options={[
                            { value: 'system', label: L(locale, '跟随系统', 'System') },
                            { value: 'light', label: L(locale, '浅色', 'Light') },
                            { value: 'dark', label: L(locale, '深色', 'Dark') },
                          ]}
                        />
                      </div>
                    </div>

                    <div className="field-block">
                      <span className="field-title">{t(locale, 'settings.palette')}</span>
                      <div className="palette-grid">
                        {PALETTE_OPTIONS.map(opt => (
                          <button
                            key={opt.id}
                            type="button"
                            className={`palette-card${palette === opt.id ? ' active' : ''}`}
                            onClick={() => setPalette(opt.id)}
                          >
                            <span className="palette-swatches" aria-hidden="true">
                              <span style={{ background: opt.light }} />
                              <span style={{ background: opt.dark }} />
                              <span style={{ background: opt.accent }} />
                            </span>
                            <span className="palette-name">{locale === 'en' ? opt.labelEn : opt.label}</span>
                            <span className="palette-desc">{locale === 'en' ? opt.descEn : opt.desc}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="settings-card settings-stack">
                    <div className="field-title">{t(locale, 'settings.fonts')}</div>
                    <div className="field-grid">
                      <label className="field-block">
                        <span>{L(locale, '英文字体', 'Latin Font')}</span>
                        <select value={fontEn} onChange={e => setFontEn(e.target.value)}>
                          {EN_FONT_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{locale === 'en' ? opt.labelEn : opt.label}</option>)}
                        </select>
                      </label>
                      <label className="field-block">
                        <span>{L(locale, '中文字体', 'CJK Font')}</span>
                        <select value={fontZh} onChange={e => setFontZh(e.target.value)}>
                          {ZH_FONT_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{locale === 'en' ? opt.labelEn : opt.label}</option>)}
                        </select>
                      </label>
                    </div>
                    <div className="setting-slider">
                      <div className="section-head">
                        <div>
                          <div className="field-title">{L(locale, '界面字号', 'UI Font Size')}</div>
                          <div className="field-hint">{L(locale, '调整全局界面与侧边栏文字大小', 'Scale typography across panels and controls')}</div>
                        </div>
                        <div className="actions">
                          {Math.round(uiFontSize) !== 14 && (
                            <button type="button" className="icon-btn xs" onClick={onResetFontSize} title={t(locale, 'settings.reset')} aria-label={t(locale, 'settings.reset')}>
                              <RotateCcw size={12} />
                            </button>
                          )}
                          <span className="mono tabular pill-readout">{uiFontSize}px</span>
                        </div>
                      </div>
                      <input
                        type="range" min={12} max={18} step={1} value={Math.round(uiFontSize)}
                        onChange={e => setUiFontSize(Number(e.target.value))}
                      />
                    </div>
                  </div>

                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <div className="field-title">{L(locale, '界面液态玻璃', 'Interface Glass')}</div>
                      <button type="button" className="icon-btn xs" onClick={onResetGlass} title={t(locale, 'settings.reset')} aria-label={t(locale, 'settings.reset')}>
                        <RotateCcw size={12} />
                      </button>
                    </div>
                    <div className="setting-slider">
                      <div className="section-head">
                        <div>
                          <div className="field-title">{L(locale, '透明度', 'Opacity')}</div>
                        </div>
                        <span className="mono tabular pill-readout">{Math.round(glassAlpha * 100)}%</span>
                      </div>
                      <input
                        type="range" min={0} max={1} step={0.01} value={glassAlpha}
                        onChange={e => setGlassAlpha(Number(e.target.value))}
                      />
                    </div>

                    <div className="setting-slider">
                      <div className="section-head">
                        <div>
                          <div className="field-title">{L(locale, '模糊度', 'Blur')}</div>
                        </div>
                        <span className="mono tabular pill-readout">{Math.round((glassBlur / 32) * 100)}%</span>
                      </div>
                      <input
                        type="range" min={0} max={100} step={1} value={Math.round((glassBlur / 32) * 100)}
                        onChange={e => setGlassBlur(Math.round((Number(e.target.value) / 100) * 32))}
                      />
                    </div>
                  </div>

                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <div className="field-title">{L(locale, '划词悬浮注释框', 'Selection Popover')}</div>
                      <button type="button" className="icon-btn xs" onClick={onResetToolbarGlass} title={t(locale, 'settings.reset')} aria-label={t(locale, 'settings.reset')}>
                        <RotateCcw size={12} />
                      </button>
                    </div>
                    <div className="setting-slider">
                      <div className="section-head">
                        <div>
                          <div className="field-title">{L(locale, '透明度', 'Opacity')}</div>
                        </div>
                        <span className="mono tabular pill-readout">{Math.round(toolbarGlassAlpha * 100)}%</span>
                      </div>
                      <input
                        type="range" min={0} max={1} step={0.01} value={toolbarGlassAlpha}
                        onChange={e => setToolbarGlassAlpha(Number(e.target.value))}
                      />
                    </div>

                    <div className="setting-slider">
                      <div className="section-head">
                        <div>
                          <div className="field-title">{L(locale, '模糊度', 'Blur')}</div>
                        </div>
                        <span className="mono tabular pill-readout">{Math.round((toolbarGlassBlur / 32) * 100)}%</span>
                      </div>
                      <input
                        type="range" min={0} max={100} step={1} value={Math.round((toolbarGlassBlur / 32) * 100)}
                        onChange={e => setToolbarGlassBlur(Math.round((Number(e.target.value) / 100) * 32))}
                      />
                    </div>

                    <div className="glass-preview-stage" aria-hidden="true">
                      <div className="glass-preview-pill">
                        <span className="preview-dot" style={{ background: 'var(--amber)' }} />
                        <span className="preview-dot" style={{ background: 'var(--sage)' }} />
                        <span className="preview-dot" style={{ background: 'var(--sky)' }} />
                        <span className="preview-dot" style={{ background: 'var(--rose)' }} />
                        <span className="preview-sep" />
                        <span className="preview-label">{L(locale, '划词悬浮框预览', 'Selection Popover')}</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'model' && (
                <form
                  className="settings-stack"
                  onSubmit={e => {
                    e.preventDefault();
                    void savePatch({
                      aiProtocol,
                      ...(!isCliMode ? { aiBaseUrl } : {}),
                      aiModel,
                      aiVisionModel,
                      aiFavoriteModels,
                      aiReasoningEffort,
                      aiContextChars,
                      ...(!isCliMode
                        ? (clearAiKey ? { aiKey: '' } : aiKey.trim() ? { aiKey: aiKey.trim() } : {})
                        : {}),
                    });
                  }}
                >
                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <div>
                        <div className="field-title">{L(locale, '服务商快速预设', 'Provider Presets')}</div>
                        <div className="field-hint">{L(locale, '选择常用服务商自动匹配协议与标准地址，也可在下方切换协议自定义', 'Pick a provider to auto-fill protocol and endpoint, or customize below')}</div>
                      </div>
                      <button type="button" className="tool-btn" onClick={() => setTab('local')}>
                        <Cpu size={13} /> {L(locale, '扫描本机 AI / Codex', 'Scan Local AI')}
                      </button>
                    </div>
                    <div className="preset-pills">
                      {PROVIDER_PRESETS.map(p => (
                        <button
                          key={p.label}
                          type="button"
                          className={`preset-pill${!isCliMode && aiBaseUrl.trim().replace(/\/+$/, '') === p.url && aiProtocol === p.protocol ? ' active' : ''}`}
                          onClick={() => {
                            setAiProtocol(p.protocol);
                            setAiBaseUrl(p.url);
                            if (p.model && !aiModel.trim()) setAiModel(p.model);
                            setModels([]);
                            setModelPickerOpen(false);
                          }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>

                    <div className="field-block">
                      <span className="field-title">{L(locale, '接口协议', 'API Protocol')}</span>
                      <div className="protocol-grid">
                        {PROTOCOL_OPTIONS.map(opt => (
                          <button
                            key={opt.id}
                            type="button"
                            className={`protocol-chip${aiProtocol === opt.id ? ' active' : ''}`}
                            onClick={() => {
                              const prevDefaults = new Set(PROTOCOL_OPTIONS.map(o => o.defaultUrl).filter(Boolean));
                              setAiProtocol(opt.id);
                              setModels([]);
                              setModelPickerOpen(false);
                              if (opt.defaultUrl && (isCliMode || !aiBaseUrl.trim() || prevDefaults.has(aiBaseUrl.trim().replace(/\/+$/, '')))) {
                                setAiBaseUrl(opt.defaultUrl);
                              }
                            }}
                          >
                            <span className="protocol-chip-name">{locale === 'en' ? opt.labelEn : opt.label}</span>
                            <span className="mono protocol-chip-badge">{locale === 'en' ? opt.badgeEn : opt.badge}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    {!isCliMode && (
                      <>
                        <label className="field-block">
                          <span className="field-title">{L(locale, '服务接口地址（Base URL）', 'Endpoint Base URL')}</span>
                          <input
                            value={aiBaseUrl}
                            onChange={e => { setAiBaseUrl(e.target.value); setModels([]); }}
                            placeholder={aiProtocol === 'anthropic'
                              ? 'https://api.anthropic.com/v1'
                              : aiProtocol === 'gemini'
                                ? 'https://generativelanguage.googleapis.com/v1beta'
                                : 'https://api.openai.com/v1'}
                          />
                        </label>

                        <label className="field-block">
                          <div className="section-head">
                            <span className="field-title">API Key</span>
                            {hasAiKey && !clearAiKey && !endpointChanged && (
                              <span className="mono status-tag-ok">{L(locale, '已安全保存 · 留空保持不变', 'Saved securely · leave blank to keep')}</span>
                            )}
                            {endpointChanged && (
                              <span className="mono status-tag-warn">{L(locale, '已切换地址 · 请为新服务输入密钥', 'Endpoint changed · enter API key for new host')}</span>
                            )}
                          </div>
                          <div className="inline-form">
                            <input
                              type="password"
                              autoComplete="off"
                              value={aiKey}
                              onChange={e => { setAiKey(e.target.value); setClearAiKey(false); }}
                              placeholder={
                                endpointChanged
                                  ? L(locale, '输入新服务的 API Key（本机 Ollama/LM Studio 可留空）', 'API key for new endpoint (optional for local Ollama/LM Studio)')
                                  : hasAiKey
                                    ? L(locale, '输入新 Key 覆盖，或留空保持不变', 'Enter new key to replace, or leave blank')
                                    : L(locale, 'sk-...（本机服务可留空）', 'sk-... (optional for local services)')
                              }
                            />
                            {hasAiKey && !endpointChanged && (
                              <button
                                type="button"
                                className="danger"
                                onClick={() => { setAiKey(''); setClearAiKey(true); }}
                              >
                                {clearAiKey ? L(locale, '待清除', 'Clearing') : L(locale, '清除', 'Clear')}
                              </button>
                            )}
                          </div>
                        </label>
                      </>
                    )}
                  </div>

                  {isCliMode && (
                    <div className="settings-card cli-banner">
                      <Terminal size={18} />
                      <div>
                        <div className="field-title">
                          {aiProtocol === 'codex-cli'
                            ? L(locale, '正在使用本机 OpenAI Codex 登录态', 'Using Local OpenAI Codex CLI Session')
                            : L(locale, '正在使用本机 Claude Code CLI 登录态', 'Using Local Claude Code CLI Session')}
                        </div>
                        <div className="field-hint">
                          {L(locale, '无需填写 API Key，Hub 将以只读沙箱模式直接调用本机 CLI 认证会话。留空模型名即使用 CLI 默认模型。', 'No API key required. Hub invokes the local CLI in read-only sandbox mode. Leave model blank for CLI default.')}
                        </div>
                      </div>
                    </div>
                  )}

                  {openCodeProtocolHint && (
                    <div className="protocol-hint">
                      <span>{openCodeProtocolHint.text}</span>
                      <button
                        type="button"
                        className="tool-btn"
                        onClick={() => setAiProtocol(openCodeProtocolHint.target)}
                      >
                        {L(locale, '一键切换', 'Switch')}
                      </button>
                    </div>
                  )}

                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <span className="field-title">{L(locale, '模型选择', 'Model Selection')}</span>
                      <button
                        type="button"
                        disabled={loadingModels || !hasDesktopBridge}
                        onClick={() => void fetchModels()}
                      >
                        <RefreshCw size={13} className={loadingModels ? 'spin' : ''} />
                        {loadingModels ? L(locale, '查询中…', 'Fetching…') : L(locale, '查询可用模型', 'Fetch Models')}
                      </button>
                    </div>

                    <div className="field-grid">
                      <label
                        className={`field-block model-target-field${modelTarget === 'primary' ? ' active-target' : ''}`}
                        onClick={() => setModelTarget('primary')}
                      >
                        <div className="section-head">
                          <span className="target-label">
                            {L(locale, '主对话与笔记模型', 'Primary Chat Model')}
                            {modelTarget === 'primary' && <span className="target-pill">{L(locale, '当前选取', 'Active')}</span>}
                          </span>
                          {aiModel.trim() && !aiFavoriteModels.some(f => f.id === aiModel.trim()) && (
                            <button
                              type="button"
                              className="inline-link-btn"
                              onClick={e => {
                                e.stopPropagation();
                                const id = aiModel.trim();
                                const found = models.find(m => m.id === id);
                                setAiFavoriteModels(prev => [...prev, found ?? { id }]);
                              }}
                            >
                              <Plus size={12} /> {L(locale, '加入常用', 'Favorite')}
                            </button>
                          )}
                        </div>
                        <input
                          value={aiModel}
                          onFocus={() => setModelTarget('primary')}
                          onChange={e => setAiModel(e.target.value)}
                          placeholder={isCliMode ? L(locale, '留空使用 CLI 默认模型', 'Blank = CLI default model') : L(locale, '输入或从下方列表点选模型 ID', 'Type or pick from model list below')}
                        />
                      </label>
                      <label
                        className={`field-block model-target-field${modelTarget === 'vision' ? ' active-target' : ''}`}
                        onClick={() => setModelTarget('vision')}
                      >
                        <div className="section-head">
                          <span className="target-label">
                            {L(locale, '图片 / 视觉模型（可选）', 'Vision / Image Model (Optional)')}
                            {modelTarget === 'vision' && <span className="target-pill">{L(locale, '当前选取', 'Active')}</span>}
                          </span>
                          {aiVisionModel.trim() && (
                            <button
                              type="button"
                              className="inline-link-btn"
                              onClick={e => { e.stopPropagation(); setAiVisionModel(''); }}
                            >
                              <X size={11} /> {L(locale, '清除', 'Clear')}
                            </button>
                          )}
                        </div>
                        <input
                          value={aiVisionModel}
                          onFocus={() => setModelTarget('vision')}
                          onChange={e => setAiVisionModel(e.target.value)}
                          placeholder={L(locale, '选中此处后点击下方列表即可填入', 'Focus here & pick from list below')}
                        />
                      </label>
                    </div>

                    <div className="field-block">
                      <div className="section-head">
                        <span className="field-title">{L(locale, '常用模型（可在聊天框一键切换）', 'Favorite Models (Quick Switch in Chat)')}</span>
                        <span className="mono muted">{aiFavoriteModels.length}</span>
                      </div>
                      {aiFavoriteModels.length === 0 ? (
                        <div className="field-hint">{L(locale, '点击下方模型列表右侧星标，或点击上方「加入常用」，即可在聊天框快速切换模型。', 'Star models from the list below or click Favorite above to switch quickly in Chat.')}</div>
                      ) : (
                        <div className="fav-model-chips">
                          {aiFavoriteModels.map(fav => (
                            <div key={fav.id} className={`fav-model-chip${aiModel === fav.id ? ' active' : ''}`}>
                              <button
                                type="button"
                                className="fav-chip-select"
                                onClick={() => (modelTarget === 'vision' ? setAiVisionModel(fav.id) : setAiModel(fav.id))}
                                title={fav.id}
                              >
                                {fav.capabilities?.vision && <ImageIcon size={12} />}
                                {fav.capabilities?.reasoning && <Brain size={12} />}
                                <span>{fav.label || fav.id}</span>
                              </button>
                              <button
                                type="button"
                                className="fav-chip-del"
                                onClick={() => setAiFavoriteModels(prev => prev.filter(item => item.id !== fav.id))}
                                aria-label={L(locale, `移除常用模型 ${fav.id}`, `Remove favorite ${fav.id}`)}
                              >
                                <X size={11} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {effortLevels && <div className="setting-row">
                      <div>
                        <div className="field-title">{L(locale, '默认思考强度', 'Default Reasoning Effort')}</div>
                        <div className="field-hint">{L(locale, '可在问答中随时切换', 'Can be adjusted anytime in Chat')}</div>
                      </div>
                      <select aria-label={L(locale, '默认思考强度', 'Default reasoning effort')} value={effortLevels.includes(aiReasoningEffort) ? aiReasoningEffort : 'auto'}
                        onChange={event => setAiReasoningEffort(event.target.value as ReasoningEffort)}>
                        {(['auto', ...effortLevels] as const).map(level => (
                          <option key={level} value={level}>{locale === 'en' ? REASONING_EN[level] : REASONING_LABELS[level]}</option>
                        ))}
                      </select>
                    </div>}

                    {modelPickerOpen && models.length > 0 && (
                      <div className="model-picker">
                        <div className="model-picker-head">
                          <div className="seg-group" role="group" aria-label={L(locale, '点选填入目标', 'Selection target')}>
                            <button
                              type="button"
                              className="seg-btn"
                              aria-pressed={modelTarget === 'primary'}
                              onClick={() => setModelTarget('primary')}
                            >
                              {L(locale, '主模型', 'Primary')}
                            </button>
                            <button
                              type="button"
                              className="seg-btn"
                              aria-pressed={modelTarget === 'vision'}
                              onClick={() => setModelTarget('vision')}
                            >
                              {L(locale, '图片模型', 'Vision')}
                            </button>
                          </div>
                          <div className="model-search-box">
                            <Search size={14} />
                            <input
                              value={modelFilter}
                              onChange={e => setModelFilter(e.target.value)}
                              placeholder={L(locale, `筛选 ${models.length} 个模型…`, `Filter ${models.length} models…`)}
                            />
                            {modelFilter && (
                              <button type="button" className="icon-btn xs" onClick={() => setModelFilter('')} aria-label={L(locale, '清空筛选', 'Clear filter')}>
                                <X size={12} />
                              </button>
                            )}
                          </div>
                          {modelTarget === 'vision' && (
                            <button
                              type="button"
                              className="tool-btn"
                              aria-pressed={visionOnly}
                              onClick={() => setVisionOnly(v => !v)}
                              title={L(locale, '仅显示标注了视觉能力的模型', 'Filter to models advertising vision support')}
                            >
                              <Eye size={13} /> {L(locale, '仅视觉', 'Vision')}
                            </button>
                          )}
                          <button type="button" className="icon-btn sm" onClick={() => { setModelPickerOpen(false); setCapHover(null); }} aria-label={L(locale, '收起模型列表', 'Collapse model list')}>
                            <X size={14} />
                          </button>
                        </div>
                        <div className="model-list" onScroll={() => setCapHover(null)}>
                          {filteredModels.slice(0, 120).map(m => {
                            const caps = m.capabilities ?? { text: true };
                            const activeIcons: Array<{ key: string; icon: typeof Brain; label: string }> = [];
                            if (caps.reasoning) activeIcons.push({ key: 'reasoning', icon: Brain, label: 'Reasoning' });
                            if (caps.vision) activeIcons.push({ key: 'vision', icon: ImageIcon, label: 'Image' });
                            if (caps.pdf) activeIcons.push({ key: 'pdf', icon: FileText, label: 'PDF' });
                            if (caps.tools) activeIcons.push({ key: 'tools', icon: Terminal, label: 'Tools' });
                            if (caps.text !== false) activeIcons.push({ key: 'text', icon: Type, label: 'Text' });
                            const shown = activeIcons.slice(0, 2);
                            const restCount = Math.max(0, activeIcons.length - shown.length);
                            const isPrimary = aiModel === m.id;
                            const isVision = aiVisionModel === m.id;
                            const isRowSelected = modelTarget === 'vision' ? isVision : isPrimary;
                            return (
                              <div key={m.id} className={`model-row${isRowSelected ? ' selected' : ''}`}>
                                <button
                                  type="button"
                                  className="model-pick-main"
                                  onClick={() => {
                                    if (modelTarget === 'vision') setAiVisionModel(m.id);
                                    else setAiModel(m.id);
                                  }}
                                  title={modelTarget === 'vision' ? L(locale, '设为图片/视觉模型', 'Set as Vision Model') : L(locale, '设为对话主模型', 'Set as Primary Model')}
                                >
                                  <span className="model-row-title">
                                    {m.label || m.id}
                                    {isPrimary && <span className="model-role-tag primary">{L(locale, '主', 'Main')}</span>}
                                    {isVision && <span className="model-role-tag vision">{L(locale, '图', 'Img')}</span>}
                                  </span>
                                  <span className="mono model-row-id">{m.id}</span>
                                </button>
                                <div className="model-row-right">
                                  <button
                                    type="button"
                                    className={`model-vision-btn${aiFavoriteModels.some(f => f.id === m.id) ? ' active star' : ''}`}
                                    onClick={() => setAiFavoriteModels(prev => (
                                      prev.some(f => f.id === m.id)
                                        ? prev.filter(f => f.id !== m.id)
                                        : [...prev, m]
                                    ))}
                                    title={aiFavoriteModels.some(f => f.id === m.id) ? L(locale, '移出常用模型', 'Remove from Favorites') : L(locale, '加入常用模型（聊天框快速切换）', 'Add to Favorites')}
                                  >
                                    <Star size={13} fill={aiFavoriteModels.some(f => f.id === m.id) ? 'currentColor' : 'none'} />
                                  </button>
                                  <button
                                    type="button"
                                    className={`model-vision-btn${isVision ? ' active' : ''}`}
                                    onClick={() => setAiVisionModel(cur => (cur === m.id ? '' : m.id))}
                                    title={isVision ? L(locale, '取消设为图片/视觉模型', 'Unset Vision Model') : L(locale, '设为图片/视觉模型', 'Set as Vision Model')}
                                  >
                                    <Eye size={13} />
                                  </button>
                                  <div
                                    className="model-cap-group"
                                    onMouseEnter={e => setCapHover({ model: m, rect: e.currentTarget.getBoundingClientRect() })}
                                    onMouseLeave={() => setCapHover(null)}
                                  >
                                    {shown.map(item => {
                                      const Icon = item.icon;
                                      return (
                                        <span key={item.key} className="cap-badge" aria-label={item.label}>
                                          <Icon size={13} strokeWidth={1.8} />
                                        </span>
                                      );
                                    })}
                                    {restCount > 0 && <span className="cap-badge cap-more mono">+{restCount}</span>}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                          {filteredModels.length === 0 && (
                            <div className="empty-pad field-hint">{L(locale, `没有匹配「${modelFilter}」的模型`, `No models matching "${modelFilter}"`)}</div>
                          )}
                        </div>
                      </div>
                    )}
                    {capHover && <CapabilityPopover model={capHover.model} rect={capHover.rect} />}

                    <div className="setting-slider">
                      <div className="section-head">
                        <span className="field-title">{L(locale, '单次上下文上限', 'Context Window Budget')}</span>
                        <span className="mono tabular pill-readout">{aiContextChars.toLocaleString()} {L(locale, '字符', 'chars')}</span>
                      </div>
                      <input
                        type="range" min={4_000} max={120_000} step={2_000} value={aiContextChars}
                        onChange={e => setAiContextChars(Number(e.target.value))}
                      />
                    </div>
                    <label className="setting-row">
                      <span className="field-title">{L(locale, '每次发送前审阅', 'Review every send')}</span>
                      <input type="checkbox" checked={reviewEachSend} onChange={event => {
                        setReviewEachSend(event.target.checked);
                        localStorage.setItem(REVIEW_EVERY_SEND_KEY, event.target.checked ? '1' : '0');
                      }} />
                    </label>
                  </div>

                  <div className="settings-footer-actions">
                    {!hasDesktopBridge && <span className="field-hint">{L(locale, '请在桌面应用中保存服务设置', 'Save service settings in the Desktop app')}</span>}
                    <button className="primary" disabled={saving || !hasDesktopBridge}>
                      {saving ? L(locale, '保存中…', 'Saving…') : t(locale, 'settings.saveModel')}
                    </button>
                  </div>
                </form>
              )}

              {tab === 'local' && (
                <div className="settings-stack">
                  <div className="settings-card section-head">
                    <div>
                      <div className="field-title">{L(locale, '本机已登录 AI 与本地推理服务', 'Local AI CLIs & Inference Servers')}</div>
                      <div className="field-hint">{L(locale, '自动扫描 Codex CLI、Claude Code、Ollama、LM Studio 与 OpenCode，点击即可免 Key 一键接入', 'Auto-detect Codex CLI, Claude Code, Ollama, LM Studio & OpenCode for one-click setup')}</div>
                    </div>
                    <button type="button" disabled={scanningLocal || !hasDesktopBridge} onClick={() => void scanLocal()}>
                      <RefreshCw size={13} className={scanningLocal ? 'spin' : ''} />
                      {scanningLocal ? L(locale, '扫描中…', 'Scanning…') : L(locale, '重新扫描', 'Rescan')}
                    </button>
                  </div>

                  <div className="local-provider-list">
                    {localProviders.map(provider => {
                      const isCurrent = status.aiEnabled
                        && status.aiProtocol === provider.protocol
                        && (!provider.baseUrl || aiBaseUrl.replace(/\/+$/, '') === provider.baseUrl.replace(/\/+$/, ''));
                      const canOneClick = provider.available && (provider.loggedIn || provider.kind === 'cli') && provider.id !== 'opencode';
                      return (
                        <article key={provider.id} className={`local-provider-card${provider.available ? ' ready' : ''}`}>
                          <div className="local-provider-head">
                            <div className="local-provider-title">
                              <span className={`dot${provider.available && provider.loggedIn ? ' online' : ''}`} />
                              <strong>{provider.name}</strong>
                              <span className="mono badge-soft">{provider.kind === 'cli' ? L(locale, '本地登录态', 'Local CLI') : L(locale, '本机服务', 'Local Server')}</span>
                              {isCurrent && <span className="mono status-tag-ok">{L(locale, '当前使用中', 'Active')}</span>}
                            </div>
                            {canOneClick ? (
                              <button
                                type="button"
                                className="primary"
                                disabled={saving || !hasDesktopBridge}
                                onClick={() => void savePatch({
                                  aiProtocol: provider.protocol,
                                  ...(provider.baseUrl ? { aiBaseUrl: provider.baseUrl } : {}),
                                  aiModel: provider.defaultModel || provider.models[0] || '',
                                }, L(locale, `已接入 ${provider.name}`, `Connected to ${provider.name}`))}
                              >
                                <Zap size={13} /> {L(locale, '一键接入', 'Connect')}
                              </button>
                            ) : provider.id === 'opencode' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setAiProtocol('openai');
                                  setAiBaseUrl('https://opencode.ai/zen/v1');
                                  setTab('model');
                                }}
                              >
                                {L(locale, '去配置', 'Configure')}
                              </button>
                            ) : (
                              <span className="field-hint">{L(locale, '未就绪', 'Unavailable')}</span>
                            )}
                          </div>
                          <p className="field-hint">{provider.detail}</p>
                          {provider.models.length > 0 && (
                            <div className="local-model-chips">
                              {provider.models.slice(0, 8).map(modelId => (
                                <button
                                  key={modelId}
                                  type="button"
                                  className="preset-pill mono"
                                  disabled={saving || !hasDesktopBridge || !provider.available}
                                  onClick={() => void savePatch({
                                    aiProtocol: provider.protocol,
                                    ...(provider.baseUrl ? { aiBaseUrl: provider.baseUrl } : {}),
                                    aiModel: modelId,
                                  }, L(locale, `已切换至 ${provider.name} · ${modelId}`, `Switched to ${provider.name} · ${modelId}`))}
                                >
                                  {modelId}
                                </button>
                              ))}
                            </div>
                          )}
                        </article>
                      );
                    })}
                    {!scanningLocal && localProviders.length === 0 && (
                      <div className="settings-card empty-pad field-hint">{L(locale, '点击右上角「重新扫描」检测本机可用的 AI 工具与服务', 'Click Rescan above to detect local AI tools and services')}</div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'export' && (
                <form
                  className="settings-stack"
                  onSubmit={e => {
                    e.preventDefault();
                    void savePatch({
                      vault,
                      parserUrl,
                      notionParentId,
                      notionParentType,
                      ...(clearNotionToken ? { notionToken: '' } : notionToken.trim() ? { notionToken: notionToken.trim() } : {}),
                    });
                  }}
                >
                  <div className="settings-card settings-stack">
                    <label className="field-block">
                      <span className="field-title">{L(locale, 'Obsidian Vault 导出目录', 'Obsidian Vault Export Folder')}</span>
                      <span className="field-hint">{L(locale, '留空则导出至本地 .pellucid/exports 目录', 'Leave blank to export into local .pellucid/exports')}</span>
                      <div className="inline-form">
                        <input value={vault} onChange={e => setVault(e.target.value)} placeholder={L(locale, '例如 D:\\Notes\\MyVault', 'e.g. D:\\Notes\\MyVault')} />
                        {onPickDirectory && (
                          <button type="button" onClick={() => void onPickDirectory().then(dir => { if (dir) setVault(dir); })}>
                            <FolderOpen size={14} /> {L(locale, '选择', 'Browse')}
                          </button>
                        )}
                      </div>
                    </label>

                    <label className="field-block">
                      <span className="field-title">{L(locale, '外部 PDF 深度解析服务（可选）', 'External PDF Deep Parser (Optional)')}</span>
                      <span className="field-hint">{L(locale, '兼容 MinerU / Docling 等 HTTP 解析接口，用于双栏论文与复杂公式重构', 'Compatible with MinerU / Docling HTTP APIs for multi-column & equation parsing')}</span>
                      <input value={parserUrl} onChange={e => setParserUrl(e.target.value)} placeholder="http://127.0.0.1:8000/parse" />
                    </label>
                  </div>

                  <div className="settings-card settings-stack">
                    <div className="field-title">{L(locale, 'Notion 增量同步', 'Notion Incremental Sync')}</div>
                    <div className="field-grid">
                      <label className="field-block">
                        <span>{L(locale, '目标 ID', 'Target ID')}</span>
                        <input value={notionParentId} onChange={e => setNotionParentId(e.target.value)} placeholder={L(locale, 'Page ID 或 Database ID', 'Page ID or Database ID')} />
                      </label>
                      <div className="field-block">
                        <span>{L(locale, '目标类型', 'Target Type')}</span>
                        <AnimatedSegment
                          value={notionParentType}
                          onChange={setNotionParentType}
                          options={[
                            { value: 'page', label: L(locale, '页面', 'Page') },
                            { value: 'database', label: L(locale, '数据库', 'Database') },
                          ]}
                        />
                      </div>
                    </div>

                    <label className="field-block">
                      <div className="section-head">
                        <span>Notion Integration Token</span>
                        {hasNotionToken && !clearNotionToken && <span className="mono status-tag-ok">{L(locale, '已保存 · 留空保持不变', 'Saved · leave blank to keep')}</span>}
                      </div>
                      <div className="inline-form">
                        <input
                          type="password"
                          autoComplete="off"
                          value={notionToken}
                          onChange={e => { setNotionToken(e.target.value); setClearNotionToken(false); }}
                          placeholder={hasNotionToken ? L(locale, '输入新 Token 覆盖，或留空保持不变', 'Enter new token to replace, or leave blank') : 'ntn_... / secret_...'}
                        />
                        {hasNotionToken && (
                          <button type="button" className="danger" onClick={() => { setNotionToken(''); setClearNotionToken(true); }}>
                            {clearNotionToken ? L(locale, '待清除', 'Clearing') : L(locale, '清除', 'Clear')}
                          </button>
                        )}
                      </div>
                    </label>
                  </div>

                  <div className="settings-footer-actions">
                    {!hasDesktopBridge && <span className="field-hint">{L(locale, '请在桌面应用中保存服务设置', 'Save service settings in the Desktop app')}</span>}
                    <button className="primary" disabled={saving || !hasDesktopBridge}>
                      {saving ? L(locale, '保存中…', 'Saving…') : L(locale, '保存解析与导出配置', 'Save Export Settings')}
                    </button>
                  </div>
                </form>
              )}

              {tab === 'connection' && (
                <div className="settings-stack">
                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <div>
                        <div className="field-title">{L(locale, '本地核心服务（Hub）', 'Local Core Service (Hub)')}</div>
                        <div className="field-hint">{L(locale, '127.0.0.1:37741 · 已通过双向令牌身份验证', '127.0.0.1:37741 · Authenticated via mutual token')}</div>
                      </div>
                      <span className="status-pill"><span className="dot online" /> {L(locale, '运行正常', 'Online')}</span>
                    </div>

                    <div className="status-grid">
                      <div className="status-tile">
                        <span className="field-hint">{L(locale, 'AI 对话引擎', 'AI Chat Engine')}</span>
                        <strong className="mono">{status.aiEnabled ? (status.aiModel || L(locale, '已启用', 'Enabled')) : L(locale, '未配置', 'Not configured')}</strong>
                      </div>
                      <div className="status-tile">
                        <span className="field-hint">{L(locale, '公式 / 表格 OCR', 'Formula / Table OCR')}</span>
                        <strong className="mono">{status.ocrEnabled ? L(locale, '已启用', 'Enabled') : L(locale, '未配置', 'Not configured')}</strong>
                      </div>
                      <div className="status-tile">
                        <span className="field-hint">{L(locale, 'PDF 解析管线', 'PDF Parser')}</span>
                        <strong className="mono">{status.parserEnabled ? L(locale, '外部深度解析', 'External Deep Parser') : L(locale, '内置文本索引', 'Built-in Index')}</strong>
                      </div>
                      <div className="status-tile">
                        <span className="field-hint">{L(locale, 'Notion 同步', 'Notion Sync')}</span>
                        <strong className="mono">{status.notionEnabled ? L(locale, '已连接', 'Connected') : L(locale, '未配置', 'Not configured')}</strong>
                      </div>
                    </div>
                  </div>

                  <div className="settings-card settings-stack">
                    <div className="field-title">{L(locale, 'Chrome 扩展配对', 'Chrome Extension Pairing')}</div>
                    <div className="field-hint">{L(locale, '配对令牌仅授予网页归档、批注与问答权限，无法修改桌面端模型密钥与服务设置。', 'Pairing token only grants webpage capture, highlighting, and Q&A — it cannot edit desktop API keys or settings.')}</div>
                    {hasDesktopBridge ? (
                      <div className="actions">
                        {onCopyToken && (
                          <button type="button" onClick={() => {
                            void onCopyToken().then(ok => {
                              if (ok) { setCopiedToken(true); setTimeout(() => setCopiedToken(false), 1600); }
                            });
                          }}>
                            {copiedToken ? <><Check size={14} /> {L(locale, '已复制配对令牌', 'Token Copied')}</> : <><Copy size={14} /> {L(locale, '复制配对令牌', 'Copy Pairing Token')}</>}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="inline-form">
                        <input type="password" value={tokenInput} onChange={e => setTokenInput(e.target.value)} aria-label={L(locale, '配对令牌', 'Pairing token')} />
                        <button type="button" onClick={() => void onReconnect(tokenInput.trim())}>{L(locale, '重连', 'Reconnect')}</button>
                      </div>
                    )}
                    {authError && <p className="error">{authError}</p>}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

function formatContextWindow(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function CapabilityPopover({ model, rect }: { model: ModelOption; rect: DOMRect }) {
  const caps: ModelCapabilities = model.capabilities ?? { text: true };
  const rows: Array<{ icon: typeof Brain; label: string; value: string; enabled: boolean }> = [
    { icon: Brain, label: 'Reasoning', value: '✓', enabled: Boolean(caps.reasoning) },
    { icon: ImageIcon, label: 'Image', value: 'Input', enabled: Boolean(caps.vision) },
    { icon: FileText, label: 'PDF', value: 'Input', enabled: Boolean(caps.pdf) },
    { icon: Terminal, label: 'Tools', value: '✓', enabled: Boolean(caps.tools) },
    { icon: Type, label: 'Text', value: 'Input & Output', enabled: caps.text !== false },
  ];
  const ctx = formatContextWindow(caps.contextWindow);
  const popWidth = 236;
  const estHeight = rows.filter(r => r.enabled).length * 32 + (ctx ? 34 : 0) + 18;
  const left = Math.max(12, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 12));
  const preferTop = rect.top - estHeight - 8;
  const top = preferTop >= 12 ? preferTop : Math.min(window.innerHeight - estHeight - 12, rect.bottom + 8);

  return createPortal(
    <div className="cap-popover" style={{ left, top, width: popWidth }} role="tooltip">
      {rows.filter(r => r.enabled).map(row => {
        const Icon = row.icon;
        return (
          <div key={row.label} className="cap-popover-row">
            <span className="cap-popover-left">
              <span className="cap-popover-icon"><Icon size={13} strokeWidth={1.85} /></span>
              <span>{row.label}</span>
            </span>
            <span className="cap-popover-val">{row.value}</span>
          </div>
        );
      })}
      {ctx && (
        <div className="cap-popover-row cap-popover-ctx">
          <span className="cap-popover-left">Context</span>
          <span className="mono cap-popover-val">{ctx}</span>
        </div>
      )}
    </div>,
    document.body,
  );
}
