import { ReasoningIcon } from '../../../shared/action-icons.ts';
import { CliUsageSetting } from './CliUsage.tsx';
import { GlassAdjustments } from '../../../shared/GlassAdjustments.tsx';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle, Cable, Check, ChevronDown, Cpu, Eye, FileOutput, FileText, FolderOpen,
  Globe, Image as ImageIcon, Layers, Monitor, Paintbrush, Palette, Plus, RotateCcw, Search, Sparkle, Star, Terminal, Type, X, Zap,
} from 'lucide-react';
import type {
  TranslatorProvider, AiProtocol, HubSettingsPatch, HubSettingsView, HubStatus, LocalAiProvider, ModelCapabilities, ModelOption, NoteDestination, ReasoningEffort, WebSearchProvider,
} from '../../../shared/protocol.ts';
import { CLI_PROVIDER_LABELS, HUB_URL, PREVIEW_HUB_URL, REASONING_LABELS, WEB_TRANSLATORS, isCliProtocol, reasoningLevels, reasoningProfile, translatorNeedsKey } from '../../../shared/protocol.ts';
import { WEB_TRANSLATOR_NAMES } from '../../../shared/translation-web.ts';
import { openCodeBase, openCodePlan, sameOpenCodeService, type OpenCodeCatalog, type OpenCodePlan } from '../../../shared/opencode.ts';
import { CustomSelect } from '../../../shared/CustomSelect.tsx';
import { ExtensionSetup } from './ExtensionSetup.tsx';
import { InfoTip } from './InfoTip.tsx';
import { UserGuide } from './UserGuide.tsx';
import { UpdateSettings, useUpdateGuard } from './Updates.tsx';
import { BookOpenCheck, CircleHelp, CircleUserRound, Cloud, HardDrive, Keyboard } from 'lucide-react';
import { CloudSettings } from './CloudSettings.tsx';
import { hubUnavailable } from './hub-client.ts';
import { hasStorage, StorageSettings } from './StorageSettings.tsx';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { L, t, type Locale } from './i18n.ts';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ColorPalette = 'codex' | 'midnight' | 'paper' | 'forest' | 'rosewood' | 'blossom';
type SettingsTab = 'general' | 'appearance' | 'model' | 'local' | 'export' | 'connection' | 'storage' | 'cloud' | 'help';

export const PALETTE_OPTIONS: Array<{ id: ColorPalette; label: string; labelEn: string; light: string; dark: string; accent: string }> = [
  { id: 'codex', label: '墨石', labelEn: 'Graphite', light: '#f8f8f8', dark: '#0d0d0d', accent: '#3b82f6' },
  { id: 'midnight', label: '午夜', labelEn: 'Midnight', light: '#f4f6fa', dark: '#111318', accent: '#2b88eb' },
  { id: 'paper', label: '暖纸', labelEn: 'Parchment', light: '#f7f3ea', dark: '#191613', accent: '#c57b2a' },
  { id: 'forest', label: '松烟', labelEn: 'Forest', light: '#f3f7f5', dark: '#101715', accent: '#22996a' },
  { id: 'rosewood', label: '暮霞', labelEn: 'Rosewood', light: '#f7f4f9', dark: '#15121b', accent: '#8b6be8' },
  { id: 'blossom', label: '樱粉', labelEn: 'Blossom', light: '#FFFFFF', dark: '#FFDBE9', accent: '#E8649E' },
];

interface Props {
  autoSourceTitle: boolean;
  translateSelection: boolean;
  quitOnClose?: boolean;
  setQuitOnClose: (value: boolean) => void;
  setTranslateSelection: (value: boolean) => void;
  setAutoSourceTitle: (automatic: boolean) => void;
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
  reviewNote?:string;
  signingIn:boolean;
  onSignIn:()=>void;
  onGuide: () => void;
  onCopyToken?: () => Promise<boolean>;
  onPickDirectory?: (title?: string) => Promise<string | null>;
  onReconnect: (value: string) => Promise<void>;
  onStatusChange: (status: HubStatus) => void;
  onClose: () => void;
  apiFetch: <T>(path: string, token: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>;
}

const NAV_ITEMS: Array<{ id: SettingsTab; label: string; labelEn: string; icon: typeof Palette }> = [
  { id: 'general', label: '常规', labelEn: 'General', icon: Globe },
  { id: 'cloud', label: '账户', labelEn: 'Account', icon: CircleUserRound },
  { id: 'appearance', label: '外观', labelEn: 'Appearance', icon: Paintbrush },
  { id: 'model', label: '模型接入', labelEn: 'Models', icon: Layers },
  { id: 'local', label: '本机服务', labelEn: 'Local AI', icon: Monitor },
  { id: 'export', label: '导出', labelEn: 'Export', icon: FileOutput },
  { id: 'storage', label: '存储', labelEn: 'Storage', icon: HardDrive },
  { id: 'connection', label: '连接', labelEn: 'Connection', icon: Cable },
  { id: 'help', label: '帮助', labelEn: 'Help', icon: CircleHelp },
];

const miSans = { value: 'misans', label: 'MiSans', labelEn: 'MiSans' };
const EN_FONT_OPTIONS = [
  { value: 'system', label: '系统默认', labelEn: 'System default' },
  { value: 'inter', label: 'Inter', labelEn: 'Inter' },
  miSans,
  { value: 'google', label: 'Google Sans / Roboto', labelEn: 'Google Sans / Roboto' },
  { value: 'sf', label: 'SF Pro / Helvetica', labelEn: 'SF Pro / Helvetica' },
  { value: 'arial', label: 'Arial', labelEn: 'Arial' },
  { value: 'verdana', label: 'Verdana', labelEn: 'Verdana' },
  { value: 'georgia', label: 'Georgia（衬线）', labelEn: 'Georgia (Serif)' },
  { value: 'mono', label: 'JetBrains Mono（等宽）', labelEn: 'JetBrains Mono (Mono)' },
];

const ZH_FONT_OPTIONS = [
  { value: 'yahei', label: '微软雅黑 UI', labelEn: 'Microsoft YaHei UI' },
  miSans,
  { value: 'dengxian', label: '等线', labelEn: 'DengXian' },
  { value: 'heiti', label: '黑体', labelEn: 'SimHei' },
  { value: 'pingfang', label: '苹方 / 鸿蒙黑体', labelEn: 'PingFang / HarmonyOS Sans' },
  { value: 'noto', label: '思源黑体（Noto Sans SC）', labelEn: 'Noto Sans SC' },
  { value: 'serif', label: '宋体 / 思源宋体', labelEn: 'SimSun / Noto Serif SC' },
  { value: 'kaiti', label: '楷体 / 霞鹜文楷', labelEn: 'KaiTi / LXGW WenKai' },
  { value: 'fangsong', label: '仿宋', labelEn: 'FangSong' },
];

const PROTOCOL_OPTIONS: Array<{ id: AiProtocol; label: string; labelEn: string; badge: string; badgeEn: string; defaultUrl?: string }> = [
  { id: 'openai', label: 'OpenAI 兼容', labelEn: 'OpenAI Compatible', badge: '/chat/completions', badgeEn: '/chat/completions', defaultUrl: 'https://api.openai.com/v1' },
  { id: 'openai-responses', label: 'OpenAI Responses', labelEn: 'OpenAI Responses', badge: '/responses', badgeEn: '/responses', defaultUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', labelEn: 'Anthropic', badge: '/messages', badgeEn: '/messages', defaultUrl: 'https://api.anthropic.com/v1' },
  { id: 'gemini', label: 'Google Gemini', labelEn: 'Google Gemini', badge: 'generateContent', badgeEn: 'generateContent', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'codex-cli', label: '本机 Codex 登录态', labelEn: 'Local Codex Login', badge: '免 Key CLI', badgeEn: 'No-key CLI' },
  { id: 'claude-cli', label: '本机 Claude CLI', labelEn: 'Local Claude CLI', badge: '免 Key CLI', badgeEn: 'No-key CLI' },
  { id: 'codebuddy-cli', label: 'WorkBuddy Code CLI', labelEn: 'WorkBuddy Code CLI', badge: '本机 CLI', badgeEn: 'Local CLI' },
  { id: 'dsh-cli', label: 'DeepSeek Harness', labelEn: 'DeepSeek Harness', badge: '本机 CLI', badgeEn: 'Local CLI' },
  { id: 'doubao-cli', label: '豆包工作 CLI', labelEn: 'Doubao Work CLI', badge: '本机 CLI', badgeEn: 'Local CLI' },
];

const REASONING_EN: Record<ReasoningEffort, string> = {
  auto: 'Auto', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max',
};

const EMPTY_MODELS: ModelOption[] = [];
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
  { label: 'OpenCode', protocol: 'openai', url: openCodeBase('opencode', 'openai'), model: '' },
  { label: 'OpenRouter', protocol: 'openai', url: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { label: 'Ollama', protocol: 'openai', url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { label: 'LM Studio', protocol: 'openai', url: 'http://127.0.0.1:1234/v1', model: '' },
];

function GlassControls({ locale, toolbar, alpha, blur, setAlpha, setBlur, reset }: {
  locale: Locale; toolbar?: boolean; alpha: number; blur: number;
  setAlpha: (value: number) => void; setBlur: (value: number) => void; reset: () => void;
}) {
  const title = toolbar ? L(locale, '划词悬浮框', 'Selection Popover') : L(locale, '界面液态玻璃', 'Interface Glass');
  const resetLabel = t(locale, 'settings.reset');
  return (
    <section className="settings-card settings-stack" aria-label={title}>
      <div className="section-head">
        <div className="field-title">{title}</div>
        <button type="button" className="icon-btn xs" onClick={reset} title={resetLabel} aria-label={`${resetLabel} · ${title}`}>
          <RotateCcw size={12} />
        </button>
      </div>
      <div className={`glass-preview-stage${toolbar ? '' : ' glass-preview-stage-modal'}`} aria-hidden="true"
        onPointerMove={e => {
          if (e.pointerType !== 'mouse') return;
          const stage = e.currentTarget;
          const rect = stage.getBoundingClientRect();
          stage.style.setProperty('--preview-x', `${((e.clientX - rect.left) / rect.width - 0.5) * 64}px`);
        }}
        onPointerLeave={e => e.currentTarget.style.removeProperty('--preview-x')}>
        <div className={`glass-preview-scene${toolbar ? ' is-pill' : ''}`} />
        {toolbar ? (
          <div data-liquid-glass="toolbar" className="glass-preview-pill" data-glass-auto-ink="off">
            <span className="preview-dot" style={{ background: 'var(--amber)' }} />
            <span className="preview-dot" style={{ background: 'var(--sage)' }} />
            <span className="preview-dot" style={{ background: 'var(--sky)' }} />
            <span className="preview-dot" style={{ background: 'var(--rose)' }} />
            <span className="preview-sep" />
            <span className="preview-label">{L(locale, '批注', 'Annotate')}</span>
            <Sparkle size={16} />
          </div>
        ) : (
          <div data-liquid-glass="modal" className="glass-preview-panel" data-glass-auto-ink="off">
            <strong>{L(locale, '阅读工作台', 'Reading Desk')}</strong>
          </div>
        )}
      </div>
      <GlassAdjustments opacity={alpha} blur={blur} onOpacity={setAlpha} onBlur={setBlur}
        opacityLabel={L(locale, '不透明度', 'Opacity')} blurLabel={L(locale, '模糊度', 'Blur')} />
    </section>
  );
}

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

// Keep discovery results in the paired renderer only. Simultaneous opens share one scan.
let localDiscovery: { token: string; providers?: LocalAiProvider[]; scanned?: number;
  pending?: Promise<{ providers:LocalAiProvider[] }> } | undefined;
export function SettingsModal({
  autoSourceTitle, setAutoSourceTitle, translateSelection, setTranslateSelection,
  quitOnClose, setQuitOnClose,
  token, tokenInput, setTokenInput, authError, status,
  locale, setLocale, theme, setTheme, palette, setPalette,
  glassAlpha, setGlassAlpha, glassBlur, setGlassBlur, onResetGlass,
  toolbarGlassAlpha, setToolbarGlassAlpha, toolbarGlassBlur, setToolbarGlassBlur, onResetToolbarGlass,
  fontEn, setFontEn, fontZh, setFontZh, uiFontSize, setUiFontSize, onResetFontSize,
  hasDesktopBridge, initialTab = 'general', reviewNote, signingIn, onSignIn, onGuide, onCopyToken, onPickDirectory, onReconnect, onStatusChange, onClose, apiFetch,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const settingsFormId = useId();
  const [settingsReady, setSettingsReady] = useState(false);
  const needsSettings = tab === 'general' || tab === 'model' || tab === 'local' || tab === 'export';
  const loadingSettings = needsSettings && !settingsReady;
  const [loadError, setLoadError] = useState<Error>();
  const [slowRead, setSlowRead] = useState(false);
  const [reload, setReload] = useState(0);
  const showLoadStatus = loadingSettings && (slowRead || !!loadError);

  const [saving, setSaving] = useState(false);
  useUpdateGuard(() => saving);
  const [savedMsg, setSavedMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const [aiProtocol, setAiProtocol] = useState<AiProtocol>('openai');
  const [aiBaseUrl, setAiBaseUrl] = useState('https://api.openai.com/v1');
  const [savedSettings, setSavedSettings] = useState<HubSettingsView>();
  const savedBaseUrl = savedSettings?.aiBaseUrl ?? 'https://api.openai.com/v1';
  const [aiModel, setAiModel] = useState('');
  const [aiVisionModel, setAiVisionModel] = useState('');
  const [aiFavoriteModels, setAiFavoriteModels] = useState<ModelOption[]>([]);
  const [aiReasoningEffort, setAiReasoningEffort] = useState<ReasoningEffort>('auto');
  const [aiKey, setAiKey] = useState('');
  const [clearAiKey, setClearAiKey] = useState(false);
  const [hasAiKey, setHasAiKey] = useState(false);
  const [searchProvider, setSearchProvider] = useState<WebSearchProvider>('auto');
  const [searchApiKey, setSearchApiKey] = useState('');
  const [clearSearchApiKey, setClearSearchApiKey] = useState(false);
  const [hasSearchApiKey, setHasSearchApiKey] = useState(false);
  const [interactiveVisuals, setInteractiveVisuals] = useState(status.interactiveVisuals ?? true);


  const configuredPlan = !isCliProtocol(aiProtocol) ? openCodePlan(aiBaseUrl) : undefined;
  const [catalog, setCatalog] = useState<OpenCodeCatalog>();
  const [catalogPlan, setCatalogPlan] = useState<OpenCodePlan>('opencode');
  const [manualConnection, setManualConnection] = useState(true);
  const showProtocol = !configuredPlan || (manualConnection && !catalog);
  const [manualModels, setModels] = useState<ModelOption[]>();
  const group = catalog?.[catalogPlan];
  const available = group ?? (configuredPlan && configuredPlan === openCodePlan(savedBaseUrl) && !aiKey.trim() && !clearAiKey ? savedSettings?.aiOpenCodeModels : undefined);
  const models = group ?? manualModels ?? EMPTY_MODELS;
  const selectedEntry = available?.find(m => m.id === aiModel.trim());
  const visibleFavorites = available ? aiFavoriteModels.flatMap(f => available.find(m => m.id === f.id) ?? []) : aiFavoriteModels;
  const picker = useRef<HTMLDivElement>(null);
  const [compatibility, setCompatibility] = useState(() => new Map<string, boolean>());
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [modelLimit, setModelLimit] = useState(120);
  const modelRequest = useRef(0);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelTarget, setModelTarget] = useState<'primary' | 'vision'>('primary');
  const [capHover, setCapHover] = useState<{ model: ModelOption; rect: DOMRect } | null>(null);

  const [localProviders, setLocalProviders] = useState<LocalAiProvider[]>(() => localDiscovery?.token === token ? localDiscovery.providers ?? [] : []);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [scannedOnce, setScannedOnce] = useState(false);

  const [vault, setVault] = useState('');
  const [typoraDirectory, setTyporaDirectory] = useState('');
  const [noteDestination, setNoteDestination] = useState<NoteDestination>();
  const [notionParentId, setNotionParentId] = useState('');
  const [notionParentType, setNotionParentType] = useState<'page' | 'database'>('page');
  const [notionToken, setNotionToken] = useState('');
  const [clearNotionToken, setClearNotionToken] = useState(false);
  const [hasNotionToken, setHasNotionToken] = useState(false);

  const backdropDownRef = useRef(false);

  // Results belong to one connection only, including after a one-click switch.
  useLayoutEffect(() => {
    modelRequest.current++;
    setLoadingModels(false);
    setCatalog(undefined);
    setCatalogPlan(configuredPlan ?? 'opencode');
    setCompatibility(new Map());
    setModels(undefined);
    setModelPickerOpen(false);
    setCapHover(null);
    setModelFilter('');
    setModelLimit(120);
  }, [aiProtocol, aiBaseUrl, aiKey, clearAiKey, token]);

  const [provider, setProvider] = useState<TranslatorProvider>('bing');
  const [translatorKey, setTranslatorKey] = useState('');
  const [knownKeys, setKnownKeys] = useState<HubSettingsView['translatorKeys']>({});
  const [microsoftRegion, setMicrosoftRegion] = useState('');
  const [tencentId, setTencentId] = useState('');
  const [zoteroDir, setZoteroDir] = useState('');
  const [connectedZotero, setConnectedZotero] = useState('');

  const applyView = useCallback((settings: HubSettingsView) => {
    setProvider(settings.translator ?? 'bing');
    setKnownKeys(settings.translatorKeys ?? {});
    setTranslatorKey('');
    setMicrosoftRegion(settings.microsoftRegion ?? '');
    setTencentId(settings.tencentId ?? '');
    setConnectedZotero(settings.zoteroDirectory ?? '');
    setZoteroDir(settings.zoteroDirectory || settings.suggestedZoteroDirectory || '');
    setAiProtocol(settings.aiProtocol || 'openai');
    setAiBaseUrl(settings.aiBaseUrl);
    setManualConnection(!openCodePlan(settings.aiBaseUrl));
    setSavedSettings(settings);
    setCompatibility(new Map());
    setAiModel(settings.aiModel);
    setAiVisionModel(settings.aiVisionModel);
    setAiFavoriteModels(settings.aiFavoriteModels ?? []);
    setCatalog(undefined);
    setModelPickerOpen(false);
    setAiReasoningEffort(settings.aiReasoningEffort ?? 'auto');
    setHasAiKey(settings.hasAiKey);
    setVault(settings.vault);
    setTyporaDirectory(settings.typoraDirectory ?? '');
    setNoteDestination(settings.noteDestination ?? (settings.hasNotionToken && settings.notionParentId ? 'notion' : settings.vault ? 'obsidian' : 'local'));
    setNotionParentId(settings.notionParentId);
    setNotionParentType(settings.notionParentType);
    setHasNotionToken(settings.hasNotionToken);
    setSearchProvider(settings.searchProvider ?? 'auto');
    setHasSearchApiKey(Boolean(settings.hasSearchApiKey));
    setInteractiveVisuals(settings.interactiveVisuals ?? true);
  }, []);

  useEffect(() => {
    if (!loadingSettings) return;
    let active = true;
    let timer: number | undefined;
    let delay = 2000;
    // Avoid shifting the controls down and back up on a fast local read.
    setSlowRead(false);
    const controller = new AbortController();
    const hint = window.setTimeout(() => setSlowRead(true), 250);
    async function load() {
      try {
        const { settings } = await apiFetch<{ settings: HubSettingsView }>('/v1/settings', token, undefined, 'GET', controller.signal);
        if (!active) return;
        applyView(settings);
        setLoadError(undefined);
        setSettingsReady(true);
      } catch (err) {
        if (!active) return;
        setLoadError(err instanceof Error ? err : new Error());
        if (hubUnavailable(err)) {
          timer = window.setTimeout(load, delay);
          delay = Math.min(delay * 2, 30_000);
        }
      }
    }
    setLoadError(undefined);
    void load();
    return () => { active = false; controller.abort(); window.clearTimeout(timer); window.clearTimeout(hint); };
  }, [apiFetch, applyView, token, loadingSettings, reload]);

  const scanLocal = useCallback(async (force=true) => {
    if (!hasDesktopBridge) return;
    if (!localDiscovery || localDiscovery.token !== token) localDiscovery={token};
    const cache=localDiscovery;
    if (!force && cache.providers && Date.now()-(cache.scanned ?? 0)<300_000) {
      setLocalProviders(cache.providers);
      return;
    }
    setScanningLocal(true);
    setErrMsg('');
    try {
      const res = await (cache.pending ??= apiFetch<{ providers: LocalAiProvider[] }>('/v1/ai/local-scan', token)
        .finally(()=>{cache.pending=undefined;}));
      if (localDiscovery !== cache) return;
      cache.providers=res.providers;
      cache.scanned=Date.now();
      setLocalProviders(res.providers);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : L(locale, '扫描本机 AI 失败', 'Failed to scan local AI'));
    } finally {
      setScanningLocal(false);
    }
  }, [apiFetch, hasDesktopBridge, token]);

  useEffect(() => {
    if (tab === 'local' && !scannedOnce && settingsReady && hasDesktopBridge) {
      setScannedOnce(true);
      void scanLocal(false);
    }
  }, [hasDesktopBridge, scanLocal, scannedOnce, settingsReady, tab]);

  async function savePatch(patch: HubSettingsPatch, customNotice?: string) {
    if (!hasDesktopBridge || !settingsReady) return;
    setSaving(true);
    setErrMsg('');
    setSavedMsg('');
    try {
      const res = await apiFetch<{ settings: HubSettingsView; status: HubStatus }>('/v1/settings', token, patch, 'PUT');
      applyView(res.settings);
      if (patch.autoSourceTitle !== undefined) setAutoSourceTitle(patch.autoSourceTitle);
      setAiKey('');
      setClearAiKey(false);
      setNotionToken('');
      setClearNotionToken(false);
      setSearchApiKey('');
      setClearSearchApiKey(false);
      onStatusChange(res.status);
      setSavedMsg(customNotice || L(locale, '设置已保存并立即生效', 'Settings saved and applied'));
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : L(locale, '保存设置失败', 'Failed to save settings'));
    } finally {
      setSaving(false);
    }
  }

  function choosePlan(next: OpenCodePlan, entries: OpenCodeCatalog, previous: OpenCodePlan) {
    setCatalogPlan(next);
    setModelTarget('primary');
    setModelFilter('');
    setModelLimit(120);
    // A shared ID can have different billing on each plan. Require a new pick.
    if (previous !== next || !entries[next].some(m => m.id === aiModel.trim())) setAiModel('');
    if (previous !== next || !entries[next].some(m => m.id === aiVisionModel.trim() && m.capabilities?.vision)) setAiVisionModel('');
  }

  function configureOpenCode() {
    setManualConnection(false);
    if (configuredPlan) return;
    setAiKey('');
    setClearAiKey(false);
    setAiProtocol('openai');
    setAiBaseUrl(openCodeBase('opencode', 'openai'));
    setAiModel('');
    setAiVisionModel('');
    setAiReasoningEffort('auto');
  }

  async function fetchModels() {
    if (!hasDesktopBridge) return;
    const request = ++modelRequest.current;
    if (aiProtocol === 'doubao-cli' || aiProtocol === 'dsh-cli') setModelTarget('primary');
    setLoadingModels(true);
    setModelPickerOpen(false);
    setCapHover(null);
    setModels(undefined);
    setErrMsg('');
    setSavedMsg('');
    try {
      const res = await apiFetch<{ models: ModelOption[]; openCode?: OpenCodeCatalog }>('/v1/models/list', token, {
        aiProtocol,
        aiBaseUrl,
        ...(aiKey.trim() ? { aiKey: aiKey.trim() } : {}),
      });
      if (request !== modelRequest.current) return;
      if (configuredPlan && res.openCode) {
        const entries = res.openCode;
        const previous = catalog ? catalogPlan : configuredPlan;
        const next = entries[previous].length ? previous : previous === 'opencode' ? 'opencode-go' : 'opencode';
        setCatalog(entries);
        if (!entries[next].length) {
          setCatalogPlan(previous);
          return;
        }
        choosePlan(next, entries, previous);
        setModelPickerOpen(true);
        requestAnimationFrame(() => picker.current?.scrollIntoView({ block: 'nearest' }));
        return;
      }
      setModelFilter('');
      setModelLimit(120);
      setModels(res.models);
      setModelPickerOpen(res.models.length > 0);
      if (res.models.length === 0) {
        setSavedMsg(L(locale, '连接成功，但接口未返回模型列表，可直接手动输入模型 ID', 'Connected, but endpoint returned no models — enter a model ID manually'));
      }
    } catch (err) {
      if (request !== modelRequest.current) return;
      setErrMsg(err instanceof Error ? err.message : L(locale, '查询可用模型失败', 'Failed to fetch models'));
    } finally {
      if (request === modelRequest.current) setLoadingModels(false);
    }
  }

  const isCliMode = isCliProtocol(aiProtocol);
  const textOnlyCli = isCliMode && aiProtocol !== 'codex-cli';
  const endpointChanged = !isCliMode && !sameOpenCodeService(aiBaseUrl, savedBaseUrl) && aiBaseUrl.trim().replace(/\/+$/, '') !== savedBaseUrl.trim().replace(/\/+$/, '');
  const serviceChanged = endpointChanged || clearAiKey || !!aiKey.trim() || aiProtocol !== savedSettings?.aiProtocol;
  const modelId = aiModel.trim();
  const manualEffort = !configuredPlan && (aiProtocol === 'openai' || aiProtocol === 'openai-responses');
  function modelSettings(id: string) {
    const listed = !clearAiKey ? manualModels?.find(m => m.id === id)?.capabilities : undefined;
    const old = !serviceChanged ? savedSettings?.aiFavoriteModels?.find(m => m.id === id)?.capabilities : undefined;
    const previous = !serviceChanged && id === savedSettings?.aiModel ? savedSettings.aiModelReasoning ?? old : old;
    const reasoningEfforts = (listed ?? previous)?.reasoningEfforts;
    const compatibleReasoning = manualEffort && !reasoningEfforts && !reasoningProfile(aiProtocol, id)
      && (compatibility.get(id) ?? previous?.compatibleReasoning);
    const reasoning = reasoningEfforts ? { reasoningEfforts } : compatibleReasoning ? { compatibleReasoning } : null;
    const capabilities = listed || old || reasoning
      ? { ...(listed ?? old), reasoningEfforts, compatibleReasoning: compatibleReasoning || undefined } : undefined;
    return { reasoning, capabilities };
  }
  const primary = modelSettings(modelId);
  const caps = selectedEntry?.capabilities ?? (isCliMode
    ? models.find(model => model.id === modelId)?.capabilities ?? (status.aiProtocol === aiProtocol && status.aiModel === modelId ? status.aiModelCapabilities : undefined)
    : primary.capabilities);
  const effortLevels = reasoningLevels(selectedEntry?.protocol ?? aiProtocol, modelId, caps);
  function modelSettingsPatch() {
    if (isCliMode || configuredPlan) return { aiFavoriteModels };
    const keepWindow = !manualModels && !serviceChanged && modelId && modelId === savedSettings?.aiModel;
    return {
      ...(keepWindow ? {} : { aiModelContextWindow: primary.capabilities?.contextWindow ?? null }),
      aiModelReasoning: primary.reasoning,
      aiFavoriteModels: aiFavoriteModels.map(({ id, label }) => ({ id, label, capabilities: modelSettings(id).capabilities })),
    };
  }
  const cloudAvailable=hasDesktopBridge && !!status.cloudConfigured;
  const [cloudStorage,setCloudStorage]=useState(!!reviewNote);
  const tabs = NAV_ITEMS.filter(item => item.id==='storage' ? hasStorage || cloudAvailable : item.id!=='cloud' || cloudAvailable)
    .map(item=>item.id==='storage' && cloudAvailable ? {...item,label:'存储与同步',labelEn:'Storage & sync'} : item);
  const navIndex = Math.max(0, tabs.findIndex(n => n.id === tab));
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    navRef.current?.querySelector<HTMLButtonElement>('.settings-nav-item.active')?.focus({ preventScroll: true });
  }, []);
  const restoreAfterLogin = useRef(false);
  const [navIndicator, setNavIndicator] = useState<{ top: number; height: number } | null>(null);
  useLayoutEffect(() => {
    if (signingIn) { restoreAfterLogin.current = true; return; }
    const nav = navRef.current;
    const activeBtn = nav?.querySelector<HTMLElement>('.settings-nav-item.active');
    if (activeBtn) setNavIndicator({ top: activeBtn.offsetTop, height: activeBtn.offsetHeight });
    if (restoreAfterLogin.current) {
      activeBtn?.focus({preventScroll:true});
      restoreAfterLogin.current = false;
    }
  }, [tab, locale, uiFontSize, cloudAvailable, signingIn]);

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    return models.filter(m => {
      if (modelTarget === 'vision' && !m.capabilities?.vision) return false;
      if (!q) return true;
      return m.id.toLowerCase().includes(q) || (m.label?.toLowerCase().includes(q) ?? false);
    });
  }, [modelFilter, modelTarget, models]);

  return (
    <div
      className="modal-backdrop settings-backdrop"
      style={signingIn ? {display:'none'} : undefined}
      onPointerDown={e => { backdropDownRef.current = e.target === e.currentTarget; }}
      onClick={e => {
        if (backdropDownRef.current && e.target === e.currentTarget) onClose();
        backdropDownRef.current = false;
      }}
    >
      <section
        data-liquid-glass="modal" className="settings-shell glass-modal"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={L(locale, '设置', 'Settings')}
      >
        <aside className="settings-sidebar" aria-label={L(locale, '设置分类', 'Settings sections')}>
          <div className="settings-sidebar-head">
            <h2>{L(locale, '设置', 'Settings')}</h2>
          </div>

          <nav ref={navRef} className="settings-nav" role="tablist" aria-orientation="vertical">
            <div
              className="settings-nav-indicator"
              aria-hidden="true"
              style={{
                transform: `translateY(${navIndicator ? navIndicator.top : Math.max(0, navIndex) * 40}px)`,
                ...(navIndicator ? { height: `${navIndicator.height}px` } : {}),
              }}
            />
            {tabs.map(item => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  onKeyDown={event => {
                    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
                      event.key === 'ArrowUp' ? (navIndex + tabs.length - 1) % tabs.length :
                      event.key === 'ArrowDown' ? (navIndex + 1) % tabs.length : undefined;
                    if (index === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
                    event.preventDefault();
                    const next = navRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index];
                    next?.focus();
                    next?.click();
                  }}
                  className={`settings-nav-item${active ? ' active' : ''}`}
                  onClick={() => { setTab(item.id); setSavedMsg(''); if (settingsReady) setErrMsg(''); }}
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
            <h3>{locale === 'en' ? tabs[navIndex]?.labelEn : tabs[navIndex]?.label}</h3>
            <button type="button" className="icon-btn sm" onClick={onClose} aria-label={L(locale, '关闭设置', 'Close settings')}>
              <X size={16} />
            </button>
          </header>

          {(errMsg || savedMsg || showLoadStatus) && (
            <div className="settings-banners">
              {showLoadStatus && (loadError ? <div className="section-head">
                <span role="alert">{hubUnavailable(loadError)
                  ? L(locale, '本地服务暂未响应，正在重试…', 'Local service unavailable. Retrying…')
                  : loadError.message || L(locale, '读取设置失败', 'Could not load settings')}</span>
                <button type="button" className="tool-btn" onClick={() => setReload(n => n + 1)}>
                  <RefreshIcon/>{L(locale, '重试', 'Retry')}
                </button>
              </div> : <span className="field-hint" role="status">{L(locale, '正在读取设置…', 'Loading settings…')}</span>)}
              {errMsg && <p className="error" role="alert"><AlertCircle size={14} /> {errMsg}</p>}
              {savedMsg && <p className="notice" role="status"><Check size={14} /> {savedMsg}</p>}
            </div>
          )}

          <div className="settings-scroll" key={tab}>
            <div className="settings-pane" aria-busy={loadingSettings}
              inert={!settingsReady && hasDesktopBridge && (tab === 'model' || tab === 'local' || tab === 'export')}>
              {tab === 'storage' && <div className="settings-stack">
                {hasStorage && cloudAvailable && <div className="seg-group storage-pages" role="group" aria-label={L(locale,'存储位置','Storage location')}>
                  <button className="seg-btn" type="button" aria-pressed={!cloudStorage} onClick={()=>setCloudStorage(false)}>
                    <HardDrive size={15}/>{L(locale,'本机存储','On this device')}</button>
                  <button className="seg-btn" type="button" aria-pressed={cloudStorage} onClick={()=>setCloudStorage(true)}>
                    <Cloud size={15}/>{L(locale,'云端同步','Cloud sync')}</button>
                </div>}
                {cloudAvailable && (cloudStorage || !hasStorage)
                  ? !signingIn && <CloudSettings view="sync" reviewNote={reviewNote} locale={locale} token={token} api={apiFetch} onSignIn={onSignIn} navigate={()=>setTab('cloud')}/>
                  : hasStorage && <StorageSettings locale={locale} token={token} api={apiFetch} />}
              </div>}
              {tab === 'cloud' && !signingIn && <CloudSettings view="account" locale={locale} token={token} api={apiFetch} onSignIn={onSignIn}
                navigate={()=>{setCloudStorage(true);setTab('storage');}}/>}
              {tab === 'help' && <div className="settings-stack help-settings">
                <section className="settings-card settings-stack">
                  <div className="section-head">
                    <strong><BookOpenCheck size={17}/>{L(locale, '阅读入门', 'Reading guide')}</strong>
                    <button type="button" className="primary" onClick={onGuide}>{L(locale, '开始引导', 'Start walkthrough')}</button>
                  </div>
                  <UserGuide locale={locale} />
                  <details className="help-licenses">
                    <summary><FileText size={17}/>{L(locale,'许可与声明','Licenses and notices')}<ChevronDown size={14}/></summary>
                    <a className="tool-btn" href={new URL('./fonts/MiSans-License.pdf', import.meta.url).href} download="MiSans-License.pdf">
                      {L(locale,'MiSans 字体许可协议','MiSans font license')}<FileOutput size={14}/>
                    </a>
                  </details>
                </section>
                <section className="settings-card settings-stack">
                  <strong><Keyboard size={17}/>{L(locale,'常用快捷键','Keyboard shortcuts')}</strong>
                  {[[L(locale, '切换左侧栏', 'Toggle left pane'), 'B'], [L(locale, '切换右侧栏', 'Toggle right pane'), '\\'],
                    [L(locale, '文档内查找', 'Find in document'), 'F'],
                    [L(locale, '切换笔记 Markdown 源码', 'Toggle Markdown source in notes'), '/']].map(([label, key]) =>
                    <div className="section-head" key={key}>{label}<kbd>{navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'} + {key}</kbd></div>)}
                </section>
                <UpdateSettings locale={locale} />
              </div>}
              {tab === 'general' && <div className="settings-stack general-settings">
                  <div className="settings-card settings-rows">
                    <div className="setting-row">
                      <div className="field-title">{t(locale, 'settings.lang')}</div>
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
                    <div className="setting-row" role="group" aria-label={L(locale, '资料标题', 'Source titles')} inert={saving || (hasDesktopBridge && !settingsReady)}>
                      <span className="field-title">{L(locale, '资料标题', 'Source titles')}</span>
                      <div className="seg-fixed">
                        <AnimatedSegment
                          value={autoSourceTitle ? 'auto' : 'manual'}
                          onChange={value => hasDesktopBridge ? void savePatch({ autoSourceTitle: value === 'auto' }) : setAutoSourceTitle(value === 'auto')}
                          options={[
                            { value: 'auto', label: L(locale, '自动识别', 'Automatic') },
                            { value: 'manual', label: L(locale, '手动设置', 'Manual') },
                          ]}
                        />
                      </div>
                    </div>
                    {quitOnClose !== undefined && <div className="setting-row">
                      <span className="field-title-row">
                        <label className="field-title" htmlFor="quit-on-close">{L(locale, '关闭窗口时完全退出', 'Quit when closing the window')}</label>
                        <InfoTip text={L(locale, '关闭此选项时，Pellucid 会在系统托盘中继续运行。', 'When off, Pellucid keeps running in the system tray.')} />
                      </span>
                      <button id="quit-on-close" type="button" role="switch" className="toggle-switch" aria-checked={quitOnClose} onClick={() => setQuitOnClose(!quitOnClose)}><span className="toggle-knob" /></button>
                    </div>}
                    <div className="setting-row">
                      <span className="field-title-row">
                        <label className="field-title" htmlFor="translate-selection">{L(locale, '划词翻译 · 中英互译', 'Selection translation · EN ↔ ZH')}</label>
                        <InfoTip text={L(locale, '仅将选中文字发送给所选翻译服务。', 'Sends only the selected text to your chosen translation provider.')} />
                      </span>
                      <button id="translate-selection" type="button" role="switch" className="toggle-switch" aria-checked={translateSelection} onClick={() => setTranslateSelection(!translateSelection)}><span className="toggle-knob" /></button>
                    </div>
                    <div className="setting-row">
                      <span className="field-title-row">
                        <label className="field-title" htmlFor="interactive-visuals">{L(locale, '交互图解讲解', 'Interactive visual explanations')}</label>
                        <InfoTip text={L(locale, '让模型按问题选择图解。关闭后仅在明确要求时使用。', 'Uses visuals when helpful; when off, triggers only when requested.')} />
                      </span>
                      <button
                        id="interactive-visuals"
                        type="button"
                        role="switch"
                        className="toggle-switch"
                        aria-checked={interactiveVisuals}
                        disabled={saving || !settingsReady}
                        onClick={() => {
                          const next = !interactiveVisuals;
                          setInteractiveVisuals(next);
                          if (hasDesktopBridge) {
                            void savePatch(
                              { interactiveVisuals: next },
                              next
                                ? L(locale, '已开启自动图解', 'Interactive visual explanations enabled')
                                : L(locale, '已改为按需触发交互图解', 'Interactive visuals now trigger on demand'),
                            );
                          }
                        }}
                      ><span className="toggle-knob" /></button>
                    </div>
                  </div>

                  {hasDesktopBridge && <>
                    <form className="settings-card settings-stack" inert={!settingsReady} onSubmit={e => {
                      e.preventDefault();
                      void savePatch({ translator: provider, ...(translatorKey ? { translatorKey } : {}), microsoftRegion, tencentId });
                    }}>
                      <label className="field-block">{L(locale, '翻译服务商', 'Translation provider')}
                        <CustomSelect ariaLabel={L(locale, '翻译服务商', 'Translation provider')} value={settingsReady ? provider : ''}
                          options={!settingsReady ? [{value:'',label:'—'}] : [...WEB_TRANSLATORS.map(value => ({ value, label: WEB_TRANSLATOR_NAMES[value][locale === 'en' ? 1 : 0] })),
                            {value:'mymemory', label:'MyMemory'}, {value:'microsoft', label:'Microsoft Azure Translator'}, {value:'deepl',label:'DeepL API'}, {value:'google',label:'Google Cloud Translation'}, {value:'tencent',label:L(locale,'腾讯云机器翻译','Tencent Cloud Translation')}]}
                          onChange={value => { setProvider(value as TranslatorProvider); setTranslatorKey(''); }} />
                      </label>
                      {provider === 'tencent' && <label className="field-block">SecretId<input value={tencentId} onChange={e=>setTencentId(e.target.value)} required /></label>}
                      {translatorNeedsKey(provider) && <label className="field-block">{provider === 'tencent' ? 'SecretKey' : 'API Key'}<input type="password" autoComplete="new-password" value={translatorKey} onChange={e=>setTranslatorKey(e.target.value)} required={!knownKeys[provider]} placeholder={knownKeys[provider] ? L(locale,'已保存','Saved') : undefined} /></label>}
                      {provider === 'microsoft' && <label className="field-block">{L(locale,'资源区域（如 eastasia）','Resource region (e.g. eastasia)')}<input value={microsoftRegion} onChange={e=>setMicrosoftRegion(e.target.value)} /></label>}
                      <div><button className="primary" disabled={saving}>{L(locale,'保存服务商','Save provider')}</button></div>
                    </form>
                    <form className="settings-card settings-stack" inert={!settingsReady} onSubmit={e=>{ e.preventDefault(); void savePatch({ zoteroDirectory: zoteroDir }); }}>
                      <label className="field-block">{L(locale,'Zotero 数据目录','Zotero data directory')}<input value={zoteroDir} onChange={e=>setZoteroDir(e.target.value)} required /></label>
                      <div className="subbar-group">
                        {onPickDirectory && <button type="button" onClick={async()=>{ const path=await onPickDirectory(L(locale, '选择 Zotero 数据目录', 'Select Zotero Data Directory')); if (path) setZoteroDir(path); }}>{L(locale,'选择目录','Browse')}</button>}
                        <button className="primary" disabled={saving || !zoteroDir.trim() || zoteroDir===connectedZotero}>{connectedZotero===zoteroDir && connectedZotero ? L(locale,'已连接','Connected') : L(locale,'连接','Connect')}</button>
                        {connectedZotero && <button type="button" disabled={saving} onClick={()=>void savePatch({ zoteroDirectory:'' })}>{L(locale,'断开','Disconnect')}</button>}
                      </div>
                    </form>
                  </>}
                </div>}
              {tab === 'appearance' && (
                <div className="settings-stack">
                  <div className="settings-card settings-stack">
                    <div className="setting-row">
                      <div className="field-title">{t(locale, 'settings.themeMode')}</div>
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
                            aria-pressed={palette === opt.id}
                            onClick={() => setPalette(opt.id)}
                          >
                            <span className="palette-swatches" aria-hidden="true">
                              <span style={{ background: opt.light }} />
                              <span style={{ background: opt.dark }} />
                              <span style={{ background: opt.accent }} />
                            </span>
                            <span className="palette-name">{locale === 'en' ? opt.labelEn : opt.label}</span>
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
                        <CustomSelect
                          ariaLabel={L(locale, '英文字体', 'Latin Font')}
                          value={fontEn}
                          options={EN_FONT_OPTIONS.map(opt => ({ value: opt.value, label: locale === 'en' ? opt.labelEn : opt.label }))}
                          onChange={setFontEn}
                        />
                      </label>
                      <label className="field-block">
                        <span>{L(locale, '中文字体', 'CJK Font')}</span>
                        <CustomSelect
                          ariaLabel={L(locale, '中文字体', 'CJK Font')}
                          value={fontZh}
                          options={ZH_FONT_OPTIONS.map(opt => ({ value: opt.value, label: locale === 'en' ? opt.labelEn : opt.label }))}
                          onChange={setFontZh}
                        />
                      </label>
                    </div>
                    <div className="setting-slider">
                      <div className="section-head">
                        <label htmlFor="ui-font-size" className="field-title">{L(locale, '界面字号', 'UI Font Size')}</label>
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
                        id="ui-font-size" aria-valuetext={uiFontSize + ' px'}
                        type="range" min={12} max={18} step={1} value={Math.round(uiFontSize)}
                        onChange={e => setUiFontSize(Number(e.target.value))}
                      />
                    </div>
                    <div className="font-preview-box">
                      <span className="font-preview-line">阅读笔记 · Reading notes</span>
                      <span className="font-preview-sub">第 3 章　张量与内存 · Tensors and memory</span>
                    </div>
                  </div>

                  <GlassControls locale={locale} alpha={glassAlpha} blur={glassBlur}
                    setAlpha={setGlassAlpha} setBlur={setGlassBlur} reset={onResetGlass} />
                  <GlassControls locale={locale} toolbar alpha={toolbarGlassAlpha} blur={toolbarGlassBlur}
                    setAlpha={setToolbarGlassAlpha} setBlur={setToolbarGlassBlur} reset={onResetToolbarGlass} />
                </div>
              )}

              {tab === 'model' && (
                <form
                  id={settingsFormId}
                  className="settings-stack"
                  onSubmit={e => {
                    e.preventDefault();
                    const trimmedVision = textOnlyCli ? '' : aiVisionModel.trim();
                    if (group && !group.length) return;
                    if (group && !selectedEntry) {
                      setErrMsg(L(locale, '请先选择当前分组的主模型', 'Choose a primary model from the selected plan'));
                      return;
                    }
                    if (group && trimmedVision && !group.some(m => m.id === trimmedVision)) {
                      setErrMsg(L(locale, '请选择当前分组的图片模型，或清除图片模型', 'Pick a vision model from the selected plan or clear it'));
                      return;
                    }
                    if (trimmedVision) {
                      const known = models.find(m => m.id === trimmedVision) ?? aiFavoriteModels.find(m => m.id === trimmedVision);
                      if (known && !known.capabilities?.vision) {
                        setErrMsg(L(locale, `模型「${trimmedVision}」不支持视觉输入，请选择具备视觉能力的模型`, `Model "${trimmedVision}" does not support vision`));
                        return;
                      }
                    }
                    void savePatch({
                      aiProtocol: selectedEntry?.protocol ?? aiProtocol,
                      ...(!isCliMode ? { aiBaseUrl: group && selectedEntry ? openCodeBase(catalogPlan, selectedEntry.protocol) : aiBaseUrl } : {}),
                      ...(group ? { aiOpenCodeModels: group } : {}),
                      aiModel,
                      ...modelSettingsPatch(),
                      aiVisionModel: trimmedVision,
                      aiReasoningEffort: effortLevels?.includes(aiReasoningEffort) ? aiReasoningEffort : 'auto',
                      searchProvider,
                      ...(clearSearchApiKey ? { searchApiKey: '' } : searchApiKey.trim() ? { searchApiKey: searchApiKey.trim() } : {}),
                      ...(!isCliMode
                        ? (clearAiKey ? { aiKey: '' } : aiKey.trim() ? { aiKey: aiKey.trim() } : {})
                        : {}),
                    });
                  }}
                >
                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <div className="field-title">{L(locale, '服务商快速预设', 'Provider Presets')}</div>
                      <button type="button" className="tool-btn" onClick={() => setTab('local')}>
                        <Cpu size={13} /> {L(locale, '扫描本机 AI', 'Scan Local AI')}
                      </button>
                    </div>
                    <div className="preset-pills">
                      {PROVIDER_PRESETS.map(p => (
                        <button
                          key={p.label}
                          type="button"
                          className={`preset-pill${(p.label === 'OpenCode' ? configuredPlan : !isCliMode && aiBaseUrl.trim().replace(/\/+$/, '') === p.url && aiProtocol === p.protocol) ? ' active' : ''}`}
                          onClick={() => {
                            if (p.label === 'OpenCode') return configureOpenCode();
                            if (configuredPlan) {
                              setAiKey('');
                              setClearAiKey(false);
                              setAiModel(p.model);
                              setAiVisionModel('');
                            }
                            setManualConnection(true);
                            setAiProtocol(p.protocol);
                            setAiBaseUrl(p.url);
                            if (p.model && !aiModel.trim()) setAiModel(p.model);
                          }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>

                    {configuredPlan && !showProtocol && !catalog && (
                      <div className="section-head">
                        <strong>{configuredPlan === 'opencode-go' ? 'OpenCode Go' : 'OpenCode'}</strong>
                        <button type="button" className="inline-link-btn" onClick={() => setManualConnection(true)}>
                          {L(locale, '手动配置接口', 'Manual setup')}
                        </button>
                      </div>
                    )}
                    {showProtocol && <div className="field-block">
                      <span className="field-title">{L(locale, '接口协议', 'API Protocol')}</span>
                      <div className="protocol-grid">
                        {PROTOCOL_OPTIONS.map(opt => (
                          <button
                            key={opt.id}
                            type="button"
                            className={`protocol-chip${aiProtocol === opt.id ? ' active' : ''}`}
                            onClick={() => {
                              const prevDefaults = new Set(PROTOCOL_OPTIONS.map(o => o.defaultUrl).filter(Boolean));
                              if (opt.id !== aiProtocol && (isCliProtocol(opt.id) || isCliMode)) {
                                setAiModel('');
                                setAiVisionModel('');
                                setAiReasoningEffort('auto');
                                setModelTarget('primary');
                              }
                              setAiProtocol(opt.id);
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
                    </div>}

                    {!isCliMode && (
                      <>
                        {showProtocol && <label className="field-block">
                          <span className="field-title">{L(locale, '服务接口地址（Base URL）', 'Endpoint Base URL')}</span>
                          <input
                            value={aiBaseUrl}
                            onChange={e => setAiBaseUrl(e.target.value)}
                            placeholder={aiProtocol === 'anthropic'
                              ? 'https://api.anthropic.com/v1'
                              : aiProtocol === 'gemini'
                                ? 'https://generativelanguage.googleapis.com/v1beta'
                                : 'https://api.openai.com/v1'}
                          />
                        </label>}

                        <label className="field-block">
                          <div className="section-head">
                            <span className="field-title">API Key</span>
                            {hasAiKey && !clearAiKey && !endpointChanged && (
                              <span className="mono status-tag-ok">{L(locale, '已保存', 'Saved')}</span>
                            )}
                            {endpointChanged && (
                              <span className="mono status-tag-warn">{L(locale, '需填写密钥', 'Key required')}</span>
                            )}
                          </div>
                          <div className="inline-form">
                            <input
                              type="password"
                              autoComplete="off"
                              value={aiKey}
                              onChange={e => { setAiKey(e.target.value); setClearAiKey(false); }}
                              placeholder={
                                endpointChanged || !hasAiKey
                                  ? 'sk-...'
                                  : L(locale, '留空保持不变', 'Leave blank to keep')
                              }
                            />
                            {hasAiKey && !endpointChanged && (
                              <button
                                type="button"
                                className={clearAiKey ? undefined : 'danger'}
                                title={clearAiKey ? undefined : L(locale, '保存后清除已保存密钥，需重新填写才能调用模型', 'Saving clears the stored key; re-enter to resume AI calls')}
                                onClick={() => { setAiKey(''); setClearAiKey(v => !v); }}
                              >
                                {clearAiKey ? L(locale, '撤销清除', 'Undo clear') : L(locale, '清除', 'Clear')}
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
                      <div className="field-title-row">
                        <span className="field-title">
                          {locale === 'en' ? PROTOCOL_OPTIONS.find(item => item.id === aiProtocol)?.labelEn
                            : PROTOCOL_OPTIONS.find(item => item.id === aiProtocol)?.label}
                        </span>
                        <InfoTip text={aiProtocol === 'dsh-cli'
                          ? L(locale, '使用 dsh 已配置的账号或 DEEPSEEK_API_KEY，沿用 Harness 默认模型，仅支持文字。', 'Uses your dsh account or DEEPSEEK_API_KEY and the Harness default model. Text only.')
                          : L(locale, '使用已登录的官方 CLI。留空模型名可沿用 CLI 默认模型。', 'Uses the signed-in official CLI. Leave the model blank to use its default.')} />
                      </div>
                    </div>
                  )}

                  {aiProtocol !== 'dsh-cli' && <div className="settings-card settings-stack">
                    <div className="section-head">
                      <span className="field-title">{L(locale, '模型选择', 'Model Selection')}</span>
                      {aiProtocol !== 'codebuddy-cli' && <button
                        type="button"
                        disabled={loadingModels || !hasDesktopBridge || (!isCliMode && clearAiKey)}
                        onClick={() => void fetchModels()}
                      >
                        <RefreshIcon size={13} busy={loadingModels} />
                        {loadingModels ? L(locale, '查询中…', 'Fetching…') : L(locale, '查询可用模型', 'Fetch Models')}
                      </button>}
                    </div>

                    {catalog && !models.length && (
                      <div className="protocol-hint" role="status">
                        {catalog.restrictedFree
                          ? L(locale, '当前密钥仅列出 OpenCode 官方客户端专用的免费模型。请启用付费模型或检查 Go 订阅。', 'Only free models restricted to OpenCode are listed. Enable paid models or check your Go subscription.')
                          : L(locale, '此密钥没有可用的 OpenCode 聊天模型，请检查工作区权限。', 'No OpenCode chat models available. Check workspace access.')}
                        <button type="button" className="icon-btn sm" onClick={() => setCatalog(undefined)} aria-label={L(locale, '关闭', 'Close')}><X size={14} /></button>
                      </div>
                    )}
                    {catalog && models.length > 0 && (
                      <div className="section-head">
                        {catalog.opencode.length && catalog['opencode-go'].length ? (
                          <div className="seg-group" role="group" aria-label={L(locale, 'OpenCode 计费方式', 'OpenCode plan')}>
                            {(['opencode', 'opencode-go'] as const).map(plan => (
                              <button key={plan} type="button" className="seg-btn" aria-pressed={plan === catalogPlan}
                                onClick={() => choosePlan(plan, catalog, catalogPlan)}>
                                {plan === 'opencode' ? 'OpenCode' : 'Go'} · {catalog[plan].length}
                              </button>
                            ))}
                          </div>
                        ) : <strong>{catalogPlan === 'opencode' ? 'OpenCode' : 'OpenCode Go'} · {models.length}</strong>}
                        {configuredPlan === 'opencode-go' && !catalog['opencode-go'].length
                          ? <span className="status-tag-warn" role="status">{L(locale, 'Go 不可用，以下模型按量计费', 'Go unavailable. These models are metered.')}</span>
                          : <InfoTip text={L(locale, 'Go 使用订阅额度，普通 OpenCode 按量计费。', 'Go uses subscription quota. Standard OpenCode is metered.')} />}
                      </div>
                    )}
                    {group?.length !== 0 && <div className={textOnlyCli ? 'settings-stack' : 'field-grid'}>
                      <label
                        className={`field-block model-target-field${modelTarget === 'primary' ? ' active-target' : ''}`}
                        onClick={() => setModelTarget('primary')}
                      >
                        <div className="section-head">
                          <span className="target-label">
                            {L(locale, '主对话与笔记模型', 'Primary Chat Model')}
                            {modelTarget === 'primary' && <span className="target-pill">{L(locale, '当前选取', 'Active')}</span>}
                          </span>
                          {aiProtocol !== 'codebuddy-cli' && aiModel.trim() && !aiFavoriteModels.some(f => f.id === aiModel.trim()) && (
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
                      {!textOnlyCli && <label
                        className={`field-block model-target-field${modelTarget === 'vision' ? ' active-target' : ''}`}
                        onClick={() => setModelTarget('vision')}
                      >
                        <div className="section-head">
                          <span className="target-label">
                            {L(locale, '图片 / 视觉模型', 'Vision / Image Model')}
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
                      </label>}
                    </div>}

                    {group?.length !== 0 && aiProtocol !== 'codebuddy-cli' && <div className="field-block">
                      <div className="section-head">
                        <span className="field-title-row">
                          <span className="field-title">{L(locale, '常用模型', 'Favorite Models')}</span>
                          <InfoTip text={L(locale, '在聊天框左下角快速切换；点模型列表星标或上方「加入常用」添加', 'Quick-switch in Chat; star models below or click Favorite above')} />
                        </span>
                        <span className="mono muted">{visibleFavorites.length}</span>
                      </div>
                      {visibleFavorites.length > 0 && (
                        <div className="fav-model-chips">
                          {visibleFavorites.map(fav => {
                            const canPick = modelTarget !== 'vision' || Boolean(fav.capabilities?.vision);
                            return (
                              <div key={fav.id} className={`fav-model-chip${aiModel === fav.id ? ' active' : ''}`}>
                                <button
                                  type="button"
                                  className="fav-chip-select"
                                  disabled={!canPick}
                                  onClick={() => {
                                    if (!canPick) return;
                                    if (modelTarget === 'vision') setAiVisionModel(fav.id);
                                    else setAiModel(fav.id);
                                  }}
                                  title={canPick ? fav.id : L(locale, '该模型不支持视觉输入，无法设为图片模型', 'Model does not support vision')}
                                >
                                  {fav.capabilities?.vision && <ImageIcon size={12} />}
                                  {fav.capabilities?.reasoning && <ReasoningIcon size={15} strokeWidth={1.9} />}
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
                            );
                          })}
                        </div>
                      )}
                    </div>}

                    {manualEffort && modelId && !caps?.reasoningEfforts && !reasoningProfile(aiProtocol, modelId) && <div className="setting-row">
                      <span className="field-title-row">
                        <label className="field-title" htmlFor="compatible-reasoning">{L(locale, '思考强度兼容模式', 'Reasoning compatibility')}</label>
                        <InfoTip text={L(locale, '仅当服务支持自定义思考强度时开启。为此模型提供低、中、高三档，默认不传参数。', 'Enable only if the service supports reasoning effort. Adds Low, Medium and High for this model. Default omits the parameter.')} />
                      </span>
                      <button id="compatible-reasoning" type="button" role="switch" className="toggle-switch"
                        aria-checked={!!caps?.compatibleReasoning} onClick={() => {
                          setCompatibility(prev => new Map(prev).set(modelId, !caps?.compatibleReasoning));
                          setAiReasoningEffort('auto');
                        }}><span className="toggle-knob" /></button>
                    </div>}
                    {group?.length !== 0 && effortLevels && effortLevels.length > 0 && <div className="setting-row">
                      <div className="field-title">{L(locale, '默认思考强度', 'Default Reasoning Effort')}</div>
                      <CustomSelect
                        ariaLabel={L(locale, '默认思考强度', 'Default reasoning effort')}
                        value={effortLevels.includes(aiReasoningEffort) ? aiReasoningEffort : 'auto'}
                        options={(['auto', ...effortLevels] as const).map(level => ({
                          value: level,
                          label: locale === 'en' ? REASONING_EN[level] : REASONING_LABELS[level],
                        }))}
                        onChange={val => setAiReasoningEffort(val as ReasoningEffort)}
                      />
                    </div>}

                    {modelPickerOpen && models.length > 0 && (
                      <div className="model-picker" ref={picker}>
                        <div className="model-picker-head">
                          {!textOnlyCli && <div className="seg-group" role="group" aria-label={L(locale, '点选填入目标', 'Selection target')}>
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
                          </div>}
                          <div className="model-search-box">
                            <Search size={14} />
                            <input
                              value={modelFilter}
                              onChange={e => setModelFilter(e.target.value)}
                              placeholder={
                                modelTarget === 'vision'
                                  ? L(locale, '筛选具备视觉能力的模型…', 'Filter vision-capable models…')
                                  : L(locale, `筛选 ${models.length} 个模型…`, `Filter ${models.length} models…`)
                              }
                            />
                            {modelFilter && (
                              <button type="button" className="icon-btn xs" onClick={() => setModelFilter('')} aria-label={L(locale, '清空筛选', 'Clear filter')}>
                                <X size={12} />
                              </button>
                            )}
                          </div>
                          <button type="button" className="icon-btn sm" onClick={() => { setModelPickerOpen(false); setCapHover(null); }} aria-label={L(locale, '收起模型列表', 'Collapse model list')}>
                            <X size={14} />
                          </button>
                        </div>
                        <div className="model-list" onScroll={e => {
                          setCapHover(null);
                          const list = e.currentTarget;
                          if (modelLimit < filteredModels.length && list.scrollTop + list.clientHeight >= list.scrollHeight - 100) setModelLimit(modelLimit + 120);
                        }}>
                          {filteredModels.slice(0, modelLimit).map(m => {
                            const caps = m.capabilities ?? { text: true };
                            const activeIcons: Array<{ key: string; icon: typeof ReasoningIcon; label: string }> = [];
                            if (caps.reasoning) activeIcons.push({ key: 'reasoning', icon: ReasoningIcon, label: 'Reasoning' });
                            if (caps.vision) activeIcons.push({ key: 'vision', icon: ImageIcon, label: 'Image' });
                            if (caps.pdf) activeIcons.push({ key: 'pdf', icon: FileText, label: 'PDF' });
                            if (caps.tools) activeIcons.push({ key: 'tools', icon: Terminal, label: 'Tools' });
                            if (caps.text !== false) activeIcons.push({ key: 'text', icon: Type, label: 'Text' });
                            const shown = activeIcons.slice(0, 2);
                            const restCount = Math.max(0, activeIcons.length - shown.length);
                            const isPrimary = aiModel === m.id;
                            const isVision = aiVisionModel === m.id;
                            const isRowSelected = modelTarget === 'vision' ? isVision : isPrimary;
                            const canAssignVision = Boolean(caps.vision);
                            return (
                              <div key={m.id} className={`model-row${isRowSelected ? ' selected' : ''}`}>
                                <button
                                  type="button"
                                  className="model-pick-main"
                                  onClick={() => {
                                    if (modelTarget === 'vision') {
                                      if (canAssignVision) setAiVisionModel(m.id);
                                    } else {
                                      setAiModel(m.id);
                                    }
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
                                    disabled={!canAssignVision && !isVision}
                                    onClick={() => {
                                      if (isVision) setAiVisionModel('');
                                      else if (canAssignVision) setAiVisionModel(m.id);
                                    }}
                                    title={
                                      !canAssignVision && !isVision
                                        ? L(locale, '该模型不支持视觉输入', 'This model does not support vision')
                                        : isVision
                                          ? L(locale, '取消设为图片/视觉模型', 'Unset Vision Model')
                                          : L(locale, '设为图片/视觉模型', 'Set as Vision Model')
                                    }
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
                            <div className="empty-pad field-hint">
                              {modelTarget === 'vision' && !modelFilter.trim()
                                ? L(locale, '该接口未发现具备视觉能力的模型', 'No vision-capable models found for this endpoint')
                                : L(locale, `没有匹配「${modelFilter}」的模型`, `No models matching "${modelFilter}"`)}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {capHover && <CapabilityPopover model={capHover.model} rect={capHover.rect} locale={locale} />}
                  </div>}

                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <span className="field-title-row">
                        <span className="field-title"><Globe size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />{L(locale, '联网搜索引擎', 'Web Search Engine')}</span>
                        <InfoTip text={L(locale, 'Agent 会按需自主联网检索并标注 [W1] 引用；内置免 Key 检索开箱即用，也可配置 Tavily / Brave', 'Agent searches the web automatically with [W1] citations; built-in keyless search works out of the box or configure Tavily / Brave')} />
                      </span>
                    </div>
                    <div className="field-grid">
                      <label className="field-block">
                        <span>{L(locale, '检索模式', 'Search Provider')}</span>
                        <CustomSelect
                          ariaLabel={L(locale, '检索模式', 'Search Provider')}
                          value={searchProvider}
                          options={[
                            { value: 'auto', label: L(locale, '内置免 Key 检索（DuckDuckGo / Bing）', 'Built-in Keyless (DuckDuckGo / Bing)') },
                            { value: 'tavily', label: 'Tavily Search API' },
                            { value: 'brave', label: 'Brave Search API' },
                          ]}
                          onChange={val => setSearchProvider(val as WebSearchProvider)}
                        />
                      </label>
                      {searchProvider !== 'auto' && (
                        <label className="field-block">
                          <div className="section-head">
                            <span>{searchProvider === 'tavily' ? 'Tavily API Key' : 'Brave API Key'}</span>
                            {hasSearchApiKey && !clearSearchApiKey && <span className="mono status-tag-ok">{L(locale, '已保存', 'Saved')}</span>}
                          </div>
                          <div className="inline-form">
                            <input
                              type="password"
                              autoComplete="off"
                              value={searchApiKey}
                              onChange={e => { setSearchApiKey(e.target.value); setClearSearchApiKey(false); }}
                              placeholder={hasSearchApiKey ? L(locale, '输入新 Key 覆盖或留空', 'New key or leave blank') : (searchProvider === 'tavily' ? 'tvly-...' : 'BSA...')}
                            />
                            {hasSearchApiKey && (
                              <button
                                type="button"
                                className={clearSearchApiKey ? undefined : 'danger'}
                                title={clearSearchApiKey ? undefined : L(locale, '保存后清除已保存密钥', 'Saving clears the stored search key')}
                                onClick={() => { setSearchApiKey(''); setClearSearchApiKey(v => !v); }}
                              >
                                {clearSearchApiKey ? L(locale, '撤销清除', 'Undo clear') : L(locale, '清除', 'Clear')}
                              </button>
                            )}
                          </div>
                        </label>
                      )}
                    </div>
                  </div>
                  {hasDesktopBridge && <CliUsageSetting locale={locale} />}
                </form>
              )}

              {tab === 'local' && (
                <div className="settings-stack">
                  <div className="settings-card section-head">
                    <span className="field-title">{L(locale, '本机 AI 服务', 'Local AI Servers & CLIs')}</span>
                    <button type="button" disabled={scanningLocal || !hasDesktopBridge} onClick={() => void scanLocal()}>
                      <RefreshIcon size={13} busy={scanningLocal} />
                      {scanningLocal ? L(locale, '扫描中…', 'Scanning…') : L(locale, '重新扫描', 'Rescan')}
                    </button>
                  </div>

                  <CliUsageSetting locale={locale} />
                  <div className="local-provider-list">
                    {localProviders.length===0 && status.aiEnabled && isCliProtocol(status.aiProtocol) && (
                      <article className="local-provider-card ready">
                        <div className="local-provider-title"><strong>{CLI_PROVIDER_LABELS[status.aiProtocol]}</strong>
                          <span className="mono status-tag-ok">{L(locale,'当前使用中','Active')}</span>
                        </div>
                        {status.aiModel && <p className="field-hint">{status.aiModel}</p>}
                      </article>
                    )}
                    {localProviders.map(provider => {
                      const isCurrent = status.aiEnabled && (provider.id === 'opencode'
                        ? !isCliProtocol(status.aiProtocol) && !!openCodePlan(savedBaseUrl)
                        : status.aiProtocol === provider.protocol
                        && (!provider.baseUrl || aiBaseUrl.replace(/\/+$/, '') === provider.baseUrl.replace(/\/+$/, '')));
                      const canOneClick = provider.available && provider.id !== 'opencode'
                        && (provider.loggedIn || (provider.kind === 'cli' && provider.protocol !== 'doubao-cli' && provider.protocol !== 'codex-cli'));
                      const switchProvider = isCliProtocol(provider.protocol) && status.aiProtocol !== provider.protocol
                        ? { aiVisionModel: '', aiReasoningEffort: 'auto' as const } : {};
                      return (
                        <article key={provider.id} className={`local-provider-card${provider.available ? ' ready' : ''}`}>
                          <div className="local-provider-head">
                            <div className="local-provider-title">
                              <span className={`dot${provider.available && provider.loggedIn ? ' online' : ''}`} />
                              <strong>{provider.name}</strong>
                              <span className="mono badge-soft">{provider.kind === 'cli' ? L(locale, '本机 CLI', 'Local CLI') : L(locale, '本机服务', 'Local Server')}</span>
                              {isCurrent && <span className="mono status-tag-ok">{L(locale, '当前使用中', 'Active')}</span>}
                            </div>
                            {isCurrent ? null : canOneClick ? (
                              <button
                                type="button"
                                className="primary"
                                disabled={saving || !hasDesktopBridge}
                                onClick={() => void savePatch({
                                  aiProtocol: provider.protocol,
                                  ...(provider.baseUrl ? { aiBaseUrl: provider.baseUrl } : {}),
                                  ...switchProvider,
                                  aiModel: isCliProtocol(provider.protocol) && provider.protocol !== 'claude-cli'
                                    ? '' : provider.defaultModel || provider.models[0] || '',
                                }, L(locale, `已选择 ${provider.name}`, `Selected ${provider.name}`))}
                              >
                                <Zap size={13} /> {L(locale, '一键接入', 'Connect')}
                              </button>
                            ) : provider.id === 'opencode' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  configureOpenCode();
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
                              {provider.models.map(modelId => (
                                <button
                                  key={modelId}
                                  type="button"
                                  className={`preset-pill mono${isCurrent && status.aiModel === modelId ? ' active' : ''}`}
                                  aria-pressed={isCurrent && status.aiModel === modelId}
                                  disabled={saving || !hasDesktopBridge || !provider.available || !provider.loggedIn}
                                  onClick={() => void savePatch({
                                    aiProtocol: provider.protocol,
                                    ...(provider.baseUrl ? { aiBaseUrl: provider.baseUrl } : {}),
                                    ...switchProvider,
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
                    {!scanningLocal && scannedOnce && localProviders.length === 0 && (
                      <div className="settings-card empty-pad field-hint">{L(locale, '未检测到本机 AI 服务', 'No local AI services detected')}</div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'export' && (
                <form
                  id={settingsFormId}
                  className="settings-stack"
                  onSubmit={e => {
                    e.preventDefault();
                    if (!noteDestination) return;
                    void savePatch({
                      noteDestination,
                      ...(noteDestination === 'obsidian' ? { vault } : {}),
                      ...(noteDestination === 'typora' ? { typoraDirectory } : {}),
                      ...(noteDestination === 'notion' ? { notionParentId, notionParentType } : {}),
                      ...(noteDestination === 'notion' && (clearNotionToken || notionToken.trim())
                        ? { notionToken: clearNotionToken ? '' : notionToken.trim() } : {}),
                    });
                  }}
                >
                  <div className="settings-card settings-stack">
                    <div className="field-title">{L(locale, '导出到', 'Export to')}</div>
                    <CustomSelect ariaLabel={L(locale, '导出到', 'Export to')}
                      value={noteDestination ?? ''} disabled={!noteDestination || saving}
                      options={[
                        { value: 'local', label: L(locale, '本地 Markdown', 'Local Markdown') },
                        { value: 'obsidian', label: 'Obsidian' },
                        { value: 'typora', label: 'Typora' },
                        { value: 'notion', label: 'Notion' },
                      ]}
                      onChange={value => { setNoteDestination(value as NoteDestination); setSavedMsg(''); setErrMsg(''); }} />
                  </div>
                  {(noteDestination === 'obsidian' || noteDestination === 'typora') && <div className="settings-card">
                    <div className="field-block" key={noteDestination}>
                      <span className="field-title-row">
                        <label className="field-title" htmlFor="note-export-directory">{noteDestination === 'obsidian'
                          ? L(locale, 'Obsidian 笔记库', 'Obsidian vault') : L(locale, 'Typora 导出目录', 'Typora export folder')}</label>
                        {noteDestination === 'obsidian' && <InfoTip text={L(locale, '选择包含 .obsidian 文件夹的笔记库目录', 'Select the vault folder containing .obsidian')} />}
                      </span>
                      <span className="inline-form">
                        <input id="note-export-directory" value={noteDestination === 'obsidian' ? vault : typoraDirectory}
                          onChange={e => (noteDestination === 'obsidian' ? setVault : setTyporaDirectory)(e.target.value)} required />
                        {onPickDirectory && <button type="button" onClick={() => void onPickDirectory(
                          noteDestination === 'obsidian'
                            ? L(locale, '选择 Obsidian Vault 导出目录', 'Select Obsidian Vault Folder')
                            : L(locale, '选择 Typora 导出目录', 'Select Typora Export Folder'),
                        ).then(dir => {
                          if (dir) (noteDestination === 'obsidian' ? setVault : setTyporaDirectory)(dir);
                        })}><FolderOpen size={14} /> {L(locale, '选择', 'Browse')}</button>}
                      </span>
                    </div>
                  </div>}

                  {noteDestination === 'notion' && <div className="settings-card settings-stack">
                    <div className="field-grid">
                      <label className="field-block">
                        <span>{L(locale, '目标 ID', 'Target ID')}</span>
                        <input value={notionParentId} onChange={e => setNotionParentId(e.target.value)} placeholder={L(locale, 'Page ID 或 Database ID', 'Page ID or Database ID')} required />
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
                        {hasNotionToken && !clearNotionToken && <span className="mono status-tag-ok">{L(locale, '已保存', 'Saved')}</span>}
                      </div>
                      <div className="inline-form">
                        <input
                          type="password"
                          autoComplete="off"
                          value={notionToken}
                          required={!hasNotionToken && !clearNotionToken}
                          onChange={e => { setNotionToken(e.target.value); setClearNotionToken(false); }}
                          placeholder={hasNotionToken ? L(locale, '留空保持不变', 'Leave blank to keep') : 'ntn_... / secret_...'}
                        />
                        {hasNotionToken && (
                          <button type="button" className={clearNotionToken ? undefined : 'danger'}
                            title={clearNotionToken ? undefined : L(locale, '保存后清除令牌，需要重新填写才能同步', 'Saving removes the token. Re-enter it to sync again.')}
                            onClick={() => { setNotionToken(''); setClearNotionToken(value => !value); }}>
                            {clearNotionToken ? L(locale, '撤销清除', 'Undo removal') : L(locale, '清除', 'Clear')}
                          </button>
                        )}
                      </div>
                    </label>
                  </div>}
                </form>
              )}

              {tab === 'connection' && (
                <div className="settings-stack">
                  <div className="settings-card settings-stack">
                    <div className="section-head">
                      <div>
                        <div className="field-title">{L(locale, '本地核心服务（Hub）', 'Local Core Service (Hub)')}</div>
                        <div className="field-hint mono">{new URL(import.meta.env.MODE === 'preview' ? PREVIEW_HUB_URL : HUB_URL).host}</div>
                      </div>
                      <span className="status-pill">
                        <span className={`dot${authError ? '' : ' online'}`} />
                        {' '}
                        {authError ? L(locale, '连接异常', 'Disconnected') : L(locale, '运行正常', 'Online')}
                      </span>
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
                    </div>
                  </div>

                  <div className="settings-card settings-stack extension-setup">
                    <span className="field-title-row">
                      <span className="field-title">{L(locale, '浏览器扩展', 'Browser extension')}</span>
                      <InfoTip text={L(locale, '仅向你信任的扩展提供令牌。它可以读写资料库并调用模型。', 'Only share the token with trusted extensions. It grants library access and model usage.')} />
                    </span>
                    {hasDesktopBridge ? (
                      <ExtensionSetup locale={locale} copy={onCopyToken} />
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
          {(tab === 'model' || tab === 'export') && (
            <footer className="settings-footer-actions">
              {!hasDesktopBridge && <span className="field-hint">{L(locale, '请在桌面应用中保存服务设置', 'Save service settings in the Desktop app')}</span>}
              <button type="submit" form={settingsFormId} className="primary"
                disabled={saving || !settingsReady || !hasDesktopBridge ||
                  (tab === 'model' ? loadingModels || (!!group && !selectedEntry) : !noteDestination)}>
                {saving ? L(locale, '保存中…', 'Saving…') : tab === 'model' ? t(locale, 'settings.saveModel') : L(locale, '保存', 'Save')}
              </button>
            </footer>
          )}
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

function CapabilityPopover({ model, rect, locale }: { model: ModelOption; rect: DOMRect; locale: Locale }) {
  const caps: ModelCapabilities = model.capabilities ?? { text: true };
  const rows: Array<{ icon: typeof ReasoningIcon; label: string; value: string; enabled: boolean }> = [
    { icon: ReasoningIcon, label: L(locale, '深度推理', 'Reasoning'), value: '✓', enabled: Boolean(caps.reasoning) },
    { icon: ImageIcon, label: L(locale, '图像理解', 'Image'), value: L(locale, '输入', 'Input'), enabled: Boolean(caps.vision) },
    { icon: FileText, label: 'PDF', value: L(locale, '输入', 'Input'), enabled: Boolean(caps.pdf) },
    { icon: Terminal, label: L(locale, '工具调用', 'Tools'), value: '✓', enabled: Boolean(caps.tools) },
    { icon: Type, label: L(locale, '文本对话', 'Text'), value: L(locale, '输入与输出', 'Input & Output'), enabled: caps.text !== false },
  ];
  const ctx = formatContextWindow(caps.contextWindow);
  const popWidth = 236;
  const estHeight = rows.filter(r => r.enabled).length * 32 + (ctx ? 34 : 0) + 18;
  const left = Math.max(12, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 12));
  const preferTop = rect.top - estHeight - 8;
  const top = preferTop >= 12 ? preferTop : Math.min(window.innerHeight - estHeight - 12, rect.bottom + 8);

  return createPortal(
    <div data-liquid-glass="popover" className="cap-popover" style={{ left, top, width: popWidth }} role="tooltip">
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
