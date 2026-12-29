import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AI_PROTOCOLS, CLI_DEFAULT_MODEL_LABELS, CLI_PROVIDER_LABELS, NOTE_DESTINATIONS, isCliProtocol, translatorNeedsKey,
  type TranslatorProvider, type AiProtocol, type HubSettingsPatch, type HubSettingsView, type HubStatus, type ModelOption, type NoteDestination, type ReasoningEffort, type WebSearchProvider,
} from '../../shared/protocol.ts';
import { answerModel, defaultBaseUrlForProtocol, inferModelCapabilities, modelFromConfig, ocrFromConfig, type Answer, type OcrFormula } from './ai.ts';
import { knownCodexContextWindow, knownCodexModels, knownDoubaoModels } from './local-ai.ts';
import type { NotionConfig } from './notion.ts';
import { zoteroRoot } from './zotero.ts';
import { HttpError, replaceFile } from './store.ts';
import { openCodePlan, openCodeRoute, sameOpenCodeService, type OpenCodeModel } from '../../shared/opencode.ts';

interface StoredSettings {
  autoSourceTitle?: boolean;
  translator?: TranslatorProvider;
  translatorKeys?: Partial<Record<TranslatorProvider, string>>;
  microsoftRegion?: string;
  tencentId?: string;
  zoteroDirectory?: string;
  aiProtocol?: AiProtocol;
  aiBaseUrl?: string;
  aiModel?: string;
  aiVisionModel?: string;
  aiFavoriteModels?: ModelOption[];
  aiOpenCodeModels?: OpenCodeModel[];
  aiReasoningEffort?: ReasoningEffort;
  aiKey?: string;
  aiKeyEndpoint?: string;
  aiModelContextWindow?: number;
  aiModelReasoning?: HubSettingsView['aiModelReasoning'];
  vault?: string;
  typoraDirectory?: string;
  noteDestination?: NoteDestination;
  notionToken?: string;
  notionParentId?: string;
  notionParentType?: 'page' | 'database';
  parserUrl?: string;
  searchProvider?: WebSearchProvider;
  searchApiKey?: string;
  interactiveVisuals?: boolean;
}

export interface RuntimeDefaults {
  dataDir: string;
  vault?: string;
  answer?: Answer;
  ocr?: OcrFormula;
  notion?: NotionConfig;
  parserUrl?: string;
  env?: NodeJS.ProcessEnv;
  aiFetch?: typeof fetch;
}

export function validateEndpointUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, `${label} 格式无效`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.username || parsed.password) throw new HttpError(400, label + '不能包含用户名或密码');
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new HttpError(400, `${label} 必须使用 HTTPS（本机地址除外）`);
  }
  return parsed.href;
}

const DEFAULT_AI_ENDPOINT = 'https://api.openai.com/v1';

function endpointKey(value: string) {
  try {
    const url = new URL(value || DEFAULT_AI_ENDPOINT);
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href;
  } catch {
    return value;
  }
}

function parseProtocol(raw: unknown): AiProtocol {
  return typeof raw === 'string' && (AI_PROTOCOLS as readonly string[]).includes(raw)
    ? raw as AiProtocol
    : 'openai';
}

export function createRuntimeConfig(defaults: RuntimeDefaults) {
  const filePath = join(defaults.dataDir, 'settings.json');
  const env = defaults.env ?? {};
  let stored: StoredSettings = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        // Drop the legacy manual budget on the next normal settings save.
        delete parsed.aiContextChars;
        stored = parsed as StoredSettings;
      }
    } catch {
      stored = {};
    }
  }

  const envProtocol = parseProtocol(env.PELLUCID_AI_PROTOCOL);
  const envEndpoint = (env.PELLUCID_AI_BASE_URL || defaultBaseUrlForProtocol(envProtocol)).trim();
  if (stored.aiKey && !stored.aiKeyEndpoint && stored.aiBaseUrl) {
    stored.aiKeyEndpoint = endpointKey(stored.aiBaseUrl);
  }

  function effective(settings = stored) {
    const aiProtocol = parseProtocol(settings.aiProtocol ?? envProtocol);
    const fallbackUrl = defaultBaseUrlForProtocol(aiProtocol);
    const aiBaseUrl = (settings.aiBaseUrl ?? (aiProtocol === envProtocol ? envEndpoint : fallbackUrl)).trim() || fallbackUrl;
    const aiModel = aiProtocol === 'dsh-cli' ? '' :
      (settings.aiModel ?? (aiProtocol === envProtocol ? env.PELLUCID_AI_MODEL : undefined) ?? '').trim();
    const aiVisionModel = isCliProtocol(aiProtocol) && aiProtocol !== 'codex-cli' ? '' :
      (settings.aiVisionModel ?? (aiProtocol === envProtocol ? env.PELLUCID_AI_VISION_MODEL : undefined) ?? '').trim();
    const aiFavoriteModels: ModelOption[] = Array.isArray(settings.aiFavoriteModels)
      ? settings.aiFavoriteModels.map(m => ({
          id: m.id,
          label: m.label,
          capabilities: m.capabilities ?? inferModelCapabilities(m.id),
        }))
      : [];
    const aiReasoningEffort: ReasoningEffort = settings.aiReasoningEffort ?? 'auto';
    const selectedEndpoint = endpointKey(aiBaseUrl);
    const aiKey = settings.aiKey !== undefined
      ? settings.aiKeyEndpoint === selectedEndpoint ? settings.aiKey.trim() : ''
      : selectedEndpoint === endpointKey(envEndpoint) || sameOpenCodeService(selectedEndpoint, envEndpoint) ? (env.PELLUCID_AI_KEY || '').trim() : '';
    const rawVault = (settings.vault ?? defaults.vault ?? env.PELLUCID_VAULT ?? '').trim();
    const rawTyporaDirectory = (settings.typoraDirectory ?? '').trim();
    const notionToken = (settings.notionToken ?? defaults.notion?.token ?? env.PELLUCID_NOTION_TOKEN ?? '').trim();
    const notionParentId = (settings.notionParentId ?? defaults.notion?.parentId ?? env.PELLUCID_NOTION_PARENT_ID ?? '').trim();
    const notionParentType: 'page' | 'database' =
      settings.notionParentType ?? defaults.notion?.parentType ?? (env.PELLUCID_NOTION_PARENT_TYPE === 'database' ? 'database' : 'page');
    const rawParser = (settings.parserUrl ?? defaults.parserUrl ?? env.PELLUCID_PARSER_URL ?? '').trim();
    const searchProvider: WebSearchProvider = settings.searchProvider === 'tavily' || settings.searchProvider === 'brave'
      ? settings.searchProvider
      : 'auto';
    const searchApiKey = (settings.searchApiKey ?? '').trim();
    const interactiveVisuals = settings.interactiveVisuals ?? true;
    return {
      aiProtocol, aiBaseUrl, aiModel, aiVisionModel, aiFavoriteModels, aiReasoningEffort, aiKey,
      rawVault, rawTyporaDirectory, notionToken, notionParentId, notionParentType, rawParser, searchProvider, searchApiKey,
      interactiveVisuals,
    };
  }

  function build(settings: StoredSettings, strict = false) {
    const cfg = effective(settings);
    const catalog = !isCliProtocol(cfg.aiProtocol) && openCodePlan(cfg.aiBaseUrl) ? settings.aiOpenCodeModels : undefined;
    const favorites = catalog ? cfg.aiFavoriteModels.flatMap(f => catalog.find(m => m.id === f.id) ?? []) : cfg.aiFavoriteModels;
    const listed = (model: string) => (catalog ?? favorites).find(m => m.id === model)?.capabilities;
    const capabilities = cfg.aiModel ? listed(cfg.aiModel) ?? inferModelCapabilities(cfg.aiModel) : undefined;
    const primary = capabilities && { ...capabilities };
    if (primary && !isCliProtocol(cfg.aiProtocol) && !catalog) {
      Object.assign(primary, settings.aiModelReasoning);
      if (primary.reasoningEfforts?.length || primary.compatibleReasoning) primary.reasoning = true;
      const size = settings.aiModelContextWindow;
      if (size && Number.isSafeInteger(size) && size > 0) primary.contextWindow = size;
    }
    let answer: Answer | undefined;
    let ocr: OcrFormula | undefined;
    let notion: NotionConfig | undefined;
    let parserUrl: string | undefined;
    const hasCustomAi = settings.aiProtocol !== undefined
      || settings.aiModel !== undefined
      || settings.aiBaseUrl !== undefined
      || settings.aiKey !== undefined
      || settings.aiVisionModel !== undefined
      || settings.aiReasoningEffort !== undefined;
    if (!hasCustomAi && defaults.answer) {
      answer = defaults.answer;
      ocr = defaults.ocr;
    } else if (isCliProtocol(cfg.aiProtocol)) {
      const modelConfig = {
        protocol: cfg.aiProtocol,
        model: cfg.aiModel,
        visionModel: cfg.aiVisionModel,
        reasoningEffort: cfg.aiReasoningEffort,
        interactiveVisuals: cfg.interactiveVisuals,
        fetchImpl: defaults.aiFetch,
      };
      answer = modelFromConfig(modelConfig);
      ocr = cfg.aiProtocol === 'codex-cli' ? ocrFromConfig(modelConfig) : undefined;
    } else if (cfg.aiModel) {
      try {
        const endpoint = new URL(validateEndpointUrl(cfg.aiBaseUrl, '模型服务地址'));
        if (cfg.aiKey || ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
          const modelConfig = {
            protocol: cfg.aiProtocol,
            baseUrl: cfg.aiBaseUrl,
            openCodeModels: catalog,
            modelCapabilities: (model: string) => model === cfg.aiModel ? primary : listed(model),
            contextWindow,
            model: cfg.aiModel,
            visionModel: cfg.aiVisionModel,
            reasoningEffort: cfg.aiReasoningEffort,
            interactiveVisuals: cfg.interactiveVisuals,
            apiKey: cfg.aiKey,
            fetchImpl: defaults.aiFetch,
          };
          answer = modelFromConfig(modelConfig);
          ocr = ocrFromConfig(modelConfig);
        }
      } catch (error) {
        if (strict) throw new HttpError(400, error instanceof Error ? error.message : '模型配置无效');
        answer = undefined;
        ocr = undefined;
      }
    } else {
      answer = undefined;
      ocr = defaults.ocr;
    }

    const hasCustomNotion = settings.notionToken !== undefined || settings.notionParentId !== undefined || settings.notionParentType !== undefined;
    if (!hasCustomNotion && defaults.notion) {
      notion = defaults.notion;
    } else if (cfg.notionToken && cfg.notionParentId) {
      notion = { token: cfg.notionToken, parentId: cfg.notionParentId, parentType: cfg.notionParentType, fetchImpl: defaults.notion?.fetchImpl };
    } else {
      notion = undefined;
    }

    const vault = cfg.rawVault ? resolve(cfg.rawVault) : undefined;
    const typoraDirectory = cfg.rawTyporaDirectory ? resolve(cfg.rawTyporaDirectory) : undefined;
    const noteDestination: NoteDestination = settings.noteDestination && NOTE_DESTINATIONS.includes(settings.noteDestination)
      ? settings.noteDestination
      : notion ? 'notion' : vault ? 'obsidian' : 'local';
    if (cfg.rawParser) {
      try {
        parserUrl = validateEndpointUrl(cfg.rawParser, '外部解析服务地址');
      } catch (error) {
        if (strict) throw error;
        parserUrl = undefined;
      }
    } else {
      parserUrl = undefined;
    }
    const modelScope = JSON.stringify([cfg.aiProtocol, endpointKey(cfg.aiBaseUrl), cfg.aiModel, cfg.aiVisionModel, cfg.aiReasoningEffort]);
    const protocol = cfg.aiProtocol;
    const cli = isCliProtocol(protocol);
    const endpoint = new URL(URL.canParse(cfg.aiBaseUrl) ? endpointKey(cfg.aiBaseUrl) : defaultBaseUrlForProtocol(cfg.aiProtocol));
    const delivery = {
      key: JSON.stringify([cfg.aiProtocol, cli ? '' : endpoint.href]),
      label: cli ? CLI_PROVIDER_LABELS[protocol] : endpoint.origin + endpoint.pathname.replace(/\/$/, ''),
      external: cli || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname),
    };
    const activeModelId = cfg.aiModel || (cli ? CLI_DEFAULT_MODEL_LABELS[protocol] : '');
    return {
      answer, ocr, notion, vault, typoraDirectory, noteDestination, parserUrl, modelScope, delivery,
      aiModel: activeModelId, modelId: cfg.aiModel, catalog,
      aiProtocol: cfg.aiProtocol,
      aiModelCapabilities: primary,
      aiReasoningEffort: cfg.aiReasoningEffort,
      aiVisionModel: cfg.aiVisionModel,
      aiFavoriteModels: favorites,
      searchProvider: cfg.searchProvider,
      searchApiKey: cfg.searchApiKey,
      interactiveVisuals: cfg.interactiveVisuals,
    };
  }

  let active = build(stored);
  // Live CLI limits belong to one provider and model, never to another service.
  const observedWindows = new Map<string, { size: number; at: number }>();

  function contextWindow(requested?: string, images = false) {
    const id = answerModel({ model: active.modelId, visionModel: active.aiVisionModel, openCodeModels: active.catalog },
      requested?.trim() === active.aiModel ? undefined : requested, images);
    const observed = observedWindows.get(id);
    if (observed && Date.now() - observed.at < 10 * 60_000) return observed.size;
    if (active.aiProtocol === 'codex-cli') return knownCodexContextWindow(id);
    const model = active.catalog?.find(item => item.id === id)
      ?? (id === active.modelId ? undefined : active.aiFavoriteModels.find(item => item.id === id));
    return (id === active.modelId ? active.aiModelCapabilities : model?.capabilities)?.contextWindow;
  }

  function view(): HubSettingsView {
    const cfg = effective();
    return {
      autoSourceTitle: stored.autoSourceTitle,
      translator: stored.translator ?? 'bing',
      translatorKeys: Object.fromEntries(Object.entries(stored.translatorKeys ?? {}).map(([name,key]) => [name, Boolean(key)])),
      microsoftRegion: stored.microsoftRegion ?? '',
      tencentId: stored.tencentId ?? '',
      zoteroDirectory: stored.zoteroDirectory ?? '',
      suggestedZoteroDirectory: existsSync(join(homedir(), 'Zotero', 'zotero.sqlite')) ? join(homedir(), 'Zotero') : undefined,
      aiProtocol: cfg.aiProtocol,
      aiBaseUrl: cfg.aiBaseUrl,
      aiModel: cfg.aiModel,
      aiVisionModel: cfg.aiVisionModel,
      aiFavoriteModels: cfg.aiFavoriteModels,
      aiOpenCodeModels: stored.aiOpenCodeModels,
      aiModelReasoning: stored.aiModelReasoning,
      aiReasoningEffort: cfg.aiReasoningEffort,
      hasAiKey: Boolean(cfg.aiKey),
      vault: cfg.rawVault,
      typoraDirectory: cfg.rawTyporaDirectory,
      noteDestination: active.noteDestination,
      notionParentId: cfg.notionParentId,
      notionParentType: cfg.notionParentType,
      hasNotionToken: Boolean(cfg.notionToken),
      parserUrl: cfg.rawParser,
      searchProvider: cfg.searchProvider,
      hasSearchApiKey: Boolean(cfg.searchApiKey),
      interactiveVisuals: cfg.interactiveVisuals,
    };
  }

  function status(): HubStatus {
    const cliModels = active.aiProtocol === 'codex-cli' ? knownCodexModels()
      : active.aiProtocol === 'doubao-cli' ? knownDoubaoModels()
      : active.aiProtocol === 'codebuddy-cli' || active.aiProtocol === 'dsh-cli' ? [] : undefined;
    const currentCliModel = cliModels?.find(model => model.id === active.aiModel);
    const favorites = cliModels ? active.aiFavoriteModels.flatMap(favorite =>
      cliModels.find(model => model.id === favorite.id) ?? []) : active.aiFavoriteModels;
    return {
      zoteroEnabled: Boolean(stored.zoteroDirectory),
      aiEnabled: Boolean(active.answer),
      ocrEnabled: Boolean(active.ocr),
      notionEnabled: active.noteDestination === 'notion' && Boolean(active.notion),
      parserEnabled: Boolean(active.parserUrl),
      noteDestination: active.noteDestination,
      aiModel: active.answer ? active.aiModel : undefined,
      aiProtocol: active.answer ? active.aiProtocol : undefined,
      aiModelCapabilities: active.answer ? currentCliModel?.capabilities ?? active.aiModelCapabilities : undefined,
      aiReasoningEffort: active.aiReasoningEffort,
      aiVisionModel: active.aiVisionModel || undefined,
      aiFavoriteModels: favorites,
      autoSourceTitle: stored.autoSourceTitle,
      interactiveVisuals: active.interactiveVisuals,
    };
  }

  function resolveKeyForEndpoint(targetBaseUrl?: string): string {
    const cfg = effective();
    if (!targetBaseUrl) return cfg.aiKey;
    return endpointKey(targetBaseUrl) === endpointKey(cfg.aiBaseUrl) || sameOpenCodeService(targetBaseUrl, cfg.aiBaseUrl) ? cfg.aiKey : '';
  }

  function update(patch: HubSettingsPatch) {
    const next: StoredSettings = { ...stored };
    if (patch.zoteroDirectory !== undefined) next.zoteroDirectory = patch.zoteroDirectory.trim() ? zoteroRoot(patch.zoteroDirectory) : '';
    if (patch.autoSourceTitle !== undefined) next.autoSourceTitle = patch.autoSourceTitle;
    if (patch.translator) {
      next.translator = patch.translator;
      if (patch.translatorKey !== undefined) next.translatorKeys = { ...next.translatorKeys, [patch.translator]: patch.translatorKey.trim() };
      if (patch.translator === 'microsoft' && patch.microsoftRegion !== undefined) next.microsoftRegion = patch.microsoftRegion.trim();
      if (patch.translator === 'tencent' && patch.tencentId !== undefined) next.tencentId = patch.tencentId.trim();
      if (translatorNeedsKey(patch.translator) && !next.translatorKeys?.[patch.translator]) throw new HttpError(400, '请填写翻译服务密钥');
      if (patch.translator === 'tencent' && !next.tencentId) throw new HttpError(400, '请填写腾讯云 SecretId');
    }
    if (patch.aiProtocol !== undefined) next.aiProtocol = parseProtocol(patch.aiProtocol);
    if (patch.aiBaseUrl !== undefined) {
      const val = patch.aiBaseUrl.trim();
      if (val) validateEndpointUrl(val, '模型服务地址');
      next.aiBaseUrl = val || undefined;
    }
    if (patch.aiModel !== undefined) next.aiModel = patch.aiModel.trim();
    if (patch.aiVisionModel !== undefined) next.aiVisionModel = patch.aiVisionModel.trim();
    if (patch.aiFavoriteModels !== undefined) {
      const seen = new Set<string>();
      const deduped: ModelOption[] = [];
      for (const m of patch.aiFavoriteModels) {
        if (!m || typeof m.id !== 'string') continue;
        const id = m.id.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        deduped.push({ id, label: m.label?.trim() || undefined, capabilities: m.capabilities ?? inferModelCapabilities(id) });
        if (deduped.length >= 30) break;
      }
      next.aiFavoriteModels = deduped;
    }
    if (patch.aiReasoningEffort !== undefined) next.aiReasoningEffort = patch.aiReasoningEffort;
    const previousEndpoint = endpointKey(effective().aiBaseUrl);
    const draft = effective(next);
    const plan = !isCliProtocol(draft.aiProtocol) && openCodePlan(draft.aiBaseUrl);
    if (!plan || patch.aiKey !== undefined || plan !== openCodePlan(previousEndpoint)) delete next.aiOpenCodeModels;
    if (plan && patch.aiOpenCodeModels && patch.aiKey !== '') next.aiOpenCodeModels = patch.aiOpenCodeModels;
    if (plan && next.aiOpenCodeModels && (patch.aiModel !== undefined || patch.aiOpenCodeModels)) {
      const selected = next.aiOpenCodeModels.find(m => m.id === draft.aiModel);
      if (selected) {
        const route = openCodeRoute(draft.aiBaseUrl, draft.aiProtocol, selected);
        next.aiBaseUrl = route.baseUrl;
        next.aiProtocol = route.protocol;
      }
    }
    const nextEndpoint = endpointKey(effective(next).aiBaseUrl);
    if (patch.aiKey !== undefined) {
      next.aiKey = patch.aiKey.trim();
      next.aiKeyEndpoint = nextEndpoint;
    } else if (nextEndpoint !== previousEndpoint && sameOpenCodeService(previousEndpoint, nextEndpoint) && next.aiKeyEndpoint === previousEndpoint) {
      next.aiKeyEndpoint = nextEndpoint;
    } else if (nextEndpoint !== previousEndpoint) {
      delete next.aiKey;
      delete next.aiKeyEndpoint;
    }
    const serviceChanged = previousEndpoint !== nextEndpoint || patch.aiKey !== undefined || draft.aiProtocol !== active.aiProtocol;
    if (serviceChanged && !patch.aiFavoriteModels) {
      next.aiFavoriteModels = next.aiFavoriteModels?.map(({id, label}) => ({id, label}));
    }
    if (serviceChanged || patch.aiModelContextWindow === null || draft.aiModel !== active.modelId) delete next.aiModelContextWindow;
    if (patch.aiModelContextWindow && !plan && !isCliProtocol(draft.aiProtocol) && draft.aiModel) {
      next.aiModelContextWindow = patch.aiModelContextWindow;
    }
    if (serviceChanged || patch.aiModelReasoning === null || draft.aiModel !== active.modelId) delete next.aiModelReasoning;
    if (patch.aiModelReasoning && !plan && !isCliProtocol(draft.aiProtocol) && draft.aiModel) {
      next.aiModelReasoning = patch.aiModelReasoning;
    }
    if (patch.vault !== undefined) next.vault = patch.vault.trim();
    if (patch.typoraDirectory !== undefined) next.typoraDirectory = patch.typoraDirectory.trim();
    if (patch.noteDestination !== undefined) next.noteDestination = patch.noteDestination;
    if (patch.notionToken !== undefined) next.notionToken = patch.notionToken.trim();
    if (patch.notionParentId !== undefined) next.notionParentId = patch.notionParentId.trim();
    if (patch.notionParentType !== undefined) next.notionParentType = patch.notionParentType;
    if (patch.parserUrl !== undefined) {
      const val = patch.parserUrl.trim();
      if (val) validateEndpointUrl(val, '外部解析服务地址');
      next.parserUrl = val;
    }
    if (patch.searchProvider !== undefined) {
      next.searchProvider = patch.searchProvider === 'tavily' || patch.searchProvider === 'brave' ? patch.searchProvider : 'auto';
    }
    if (patch.searchApiKey !== undefined) next.searchApiKey = patch.searchApiKey.trim();
    if (patch.interactiveVisuals !== undefined) next.interactiveVisuals = patch.interactiveVisuals;

    const updated = build(next, true);
    if (patch.noteDestination === 'obsidian' || patch.noteDestination === 'typora') {
      const directory = patch.noteDestination === 'obsidian' ? updated.vault : updated.typoraDirectory;
      if (!directory || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        throw new HttpError(400, patch.noteDestination === 'obsidian' ? '请选择有效的 Obsidian 笔记库目录' : '请选择有效的 Typora 导出目录');
      }
    }
    if (patch.noteDestination === 'notion' && !updated.notion) throw new HttpError(400, '请填写 Notion 页面 ID 和令牌，或选择其他导出方式');
    replaceFile(filePath, JSON.stringify(next, null, 2));
    stored = next;
    if (active.modelScope !== updated.modelScope || patch.aiKey !== undefined) observedWindows.clear();
    active = updated;
    return { settings: view(), status: status() };
  }

  return {
    autoTitle: () => stored.autoSourceTitle !== false,
    get translation() {
      const provider = stored.translator ?? 'bing';
      return { provider, key: stored.translatorKeys?.[provider] ?? '', region: stored.microsoftRegion, secretId: stored.tencentId };
    },
    get zoteroDirectory() { return stored.zoteroDirectory; },
    get answer() { return active.answer; },
    get protocol() { return active.aiProtocol; },
    get configuredModel() { return stored.aiModel; },
    get ocr() { return active.ocr; },
    get notion() { return active.notion; },
    get vault() { return active.vault; },
    get typoraDirectory() { return active.typoraDirectory; },
    get noteDestination() { return active.noteDestination; },
    contextWindow,
    observeWindow(scope: string, requested: string | undefined, size: number | undefined) {
      if (scope !== active.modelScope || !isCliProtocol(active.aiProtocol) || !size || !Number.isSafeInteger(size) || size <= 0) return;
      // A usage event alone cannot establish which vision override actually ran.
      if (active.aiVisionModel && active.aiVisionModel !== active.modelId) return;
      const id = requested?.trim() || active.modelId;
      if (id !== active.modelId && !active.aiFavoriteModels.some(model => model.id === id)) return;
      observedWindows.set(id, { size, at: Date.now() });
    },
    get parserUrl() { return active.parserUrl; },
    get modelScope() { return active.modelScope; },
    get delivery() { return active.delivery; },
    get webSearchConfig() {
      return {
        provider: active.searchProvider,
        apiKey: active.searchApiKey,
        fetchImpl: defaults.aiFetch,
      };
    },
    view,
    status,
    resolveKeyForEndpoint,
    update,
  };
}
