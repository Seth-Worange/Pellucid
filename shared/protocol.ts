import { mapOutsideFences } from './markdown-utils.ts';

export const HUB_URL = 'http://127.0.0.1:37741';
export const PREVIEW_HUB_URL = 'http://127.0.0.1:37742';
export const MAX_ARCHIVE_CHARS = 400_000;
export const PDF_PENDING_ARCHIVE = '[PDF 正在建立全文索引]';
export const WEB_LIVE_ARCHIVE = '[网页在线精读 · 仅收录链接]';
export const MAX_NOTE_CHARS = 60_000;
// The card provenance schema has its own limit, independent of chat memory.
export const MAX_CARD_TURNS = 6;
export const MAX_QUOTE_CHARS = 3_000;
export const PDF_INDEX_BATCH = 8;
export const MAX_PDF_INDEX_PAGES = 20_000;
export const HIGHLIGHT_COLORS = ['amber', 'sage', 'sky', 'rose'] as const;

export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];
export type SourceKind = 'web' | 'pdf' | 'markdown';
export type ParseStatus = 'native' | 'parsing' | 'parsed' | 'failed';

export type ThemeMode = 'system' | 'light' | 'dark';

export interface AppearanceSettings {
  translateSelection?: boolean;
  interactiveVisuals?: boolean;
  opacity: number;
  blur: number;
  theme?: ThemeMode;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  interactiveVisuals: true,
  opacity: 0.38,
  blur: 3,
  theme: 'system',
};

export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfTextRun {
  start: number;
  end: number;
  bold?: boolean;
  textColor?: string;
  fontSize?: number;
}

export interface PageDrawing {
  id: string;
  page: number;
  kind: 'underline' | 'strike' | 'rect' | 'ellipse' | 'arrow' | 'draw' | 'note';
  color: string;
  strokeWidth?: number;
  fontSize?: number;
  textColor?: string;
  framed?: boolean;
  bold?: boolean;
  runs?: PdfTextRun[];
  rect?: PdfRect;
  line?: { x0: number; y0: number; x1: number; y1: number };
  points?: Array<{ x: number; y: number }>;
  pos?: { x: number; y: number };
  text?: string;
  imageAsset?: string;
  comment?: string;
}

export interface PdfDrawingEdit {
  id: string;
  upsert: PageDrawing[];
  remove: string[];
  legacy?: PageDrawing[];
}

export interface ChatLocation {
  turnId: string;
  part: 'question' | 'answer';
  version: string;
}

function textChecksum(content: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) h = Math.imul(h ^ content.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

export const chatVersion = (content: string) => textChecksum(content) + '-' + content.length;
export const anchorPageHash = (text: string) => textChecksum(text).padStart(8, '0') + text.length.toString(16).padStart(8, '0');

export type ChatSelection = Anchor & { additional?: Anchor[] };

export interface Anchor {
  note?: true;
  chat?: ChatLocation;
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  pageHash: string;
  page?: number;
  pageUrl?: string;
  shape?: { kind: 'rect' | 'ellipse'; stroke: string; width?: number };
  rects?: PdfRect[];
  imageAsset?: string;
}

export interface Annotation {
  id: string;
  versionId: string;
  anchor: Anchor;
  color: HighlightColor;
  comment: string;
}

export const SHAPE_COLORS: Record<HighlightColor, string> = {
  amber: '#f0b429', sage: '#28a96e', sky: '#2b88eb', rose: '#e45c70',
};

export function shapeAnnotation(d: PageDrawing, versionId: string): Annotation | undefined {
  if (!d.rect || (d.kind !== 'rect' && d.kind !== 'ellipse')) return;
  const color = HIGHLIGHT_COLORS.find(key => SHAPE_COLORS[key] === d.color) ?? 'rose';
  return { id: d.id, versionId, color, comment: d.comment ?? '', anchor: {
    exact: d.text || (d.kind === 'rect' ? '矩形标注' : '椭圆标注'), prefix: '', suffix: '', start: d.page,
    pageHash: d.id.replaceAll('-', '').slice(0, 16), page: d.page, rects: [d.rect],
    shape: { kind: d.kind, stroke: d.color, width: d.strokeWidth }, imageAsset: d.imageAsset,
  } };
}

export function annotationDrawing(a: Annotation): PageDrawing | undefined {
  const { shape, page, rects, imageAsset, exact } = a.anchor;
  if (!shape || !page || !rects?.[0]) return;
  return { id: a.id, page, kind: shape.kind, color: shape.stroke, strokeWidth: shape.width,
    rect: rects[0], text: exact, imageAsset, comment: a.comment };
}

export interface Source {
  id: string;
  kind: SourceKind;
  versionId: string;
  url: string;
  title: string;
  parseStatus?: ParseStatus;
  noteTitleOverride?: string | null;
  pdfMetadataTitle?: string | null;
  pinned?: boolean;
  collection?: string;
  extraCollections?: string[];
}

export interface PdfIndexHeading {
  page: number;
  title: string;
  level: number;
}

export interface PdfIndexStatus {
  versionId: string;
  digest: string | null;
  totalPages: number;
  indexedPages: number;
  textPages: number;
  textChars: number;
  headings: PdfIndexHeading[];
}

export function isStandaloneNote(item?: Pick<Source, 'url'> | null) {
  return !!item?.url.startsWith('local://note/');
}

export interface SourceSummary extends Source {
  noteTitle?: string;
  notePreview?: string;
  noteRevision?: number;
  remoteId?: string;
  zoteroLocal?: boolean;
  annotationCount: number;
  insightCount: number;
  turnCount?: number;
  lastQuestion?: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface CatalogResult {
  revision: string;
  hits: SearchHit[];
  snapshot?: {
    sources: SourceSummary[];
    collections: string[];
    collectionIds?: Record<string,string>;
    trash: SourceSummary[];
    trashSummary: { count: number; stamp: string };
  };
}

export interface LocalMarkdownImport {
  plainText?: boolean;
  path?: string;
  title?: string;
  markdown?: string;
}

export interface LocalPdfImport {
  path?: string;
  title?: string;
  base64?: string;
  origin?: 'zotero';
}

export interface SearchHit {
  sourceId: string;
  title: string;
  kind: SourceKind;
  hitKind: 'document' | 'annotation' | 'note';
  snippet: string;
  annotationId?: string;
  anchor?: Anchor;
}

export interface NotionExportResult {
  pageId: string;
  url: string;
  updated: boolean;
}

export interface NotionExportTarget {
  confirmation: string;
  parentId: string;
  parentType: 'page' | 'database';
  pageId: string | null;
  destinationTitle: string;
  noteTitle: string;
  imageSnapshot?: boolean;
}

export interface CreateAnnotation {
  id: string;
  anchor: Anchor;
  color?: HighlightColor;
  comment?: string;
}

export interface Capture {
  url: string;
  title: string;
  markdown: string;
  annotation?: { id: string; anchor: Anchor; color?: HighlightColor };
}

export interface Citation {
  id: string;
  sourceId?: string;
  versionId: string;
  kind: 'selection' | 'document' | 'annotation' | 'insight' | 'web';
  text: string;
  anchor?: Anchor;
  url?: string;
  title?: string;
}

export interface TurnRevision {
  durationMs?: number;
  // null records a question sent without a selection. Older turns did not record this field.
  selection?: ChatSelection | null;
  question: string;
  answer: string;
  thinking?: string;
  citations: Citation[];
  createdAt?: string;
}

export interface Turn extends TurnRevision {
  id: string;
  sessionId?: string;
  revisions?: TurnRevision[];
  activeRevision?: number;
}

export interface Insight {
  id: string;
  turnId?: string;
  text: string;
  provenance?: CardProvenance;
  answerSnapshot?: Pick<TurnRevision, 'question' | 'citations' | 'createdAt'>;
}

export interface CardProvenance {
  turnIds: string[];
  questions?: string[];
  revisionKeys?: string[];
  citations: Citation[];
}

export interface CardEvidence {
  turnId: string;
  question?: string;
  answer?: string;
  citations: Citation[];
}

export function cardQuestions(card: CardProvenance, turns: Turn[]) {
  return card.questions ?? card.turnIds.flatMap(id => {
    const turn = turns.find(t => t.id === id);
    return turn && !turn.revisions?.some(r => r.question !== turn.question) ? [turn.question] : [];
  });
}

export function insightMarkdown(item: Insight, turns: Turn[]) {
  if (!item.provenance) {
    return item.answerSnapshot ? '**' + item.answerSnapshot.question + '**\n\n' + item.text : item.text;
  }
  const questions = cardQuestions(item.provenance, turns).map(q => '- ' + q.replace(/\r?\n/g, ' '));
  const citations = item.provenance.citations.map(citation => {
    const location = citation.anchor?.page ? ' · 第 ' + citation.anchor.page + ' 页' : '';
    const excerpt = citation.text.length > 500 ? citation.text.slice(0, 500) + '…' : citation.text;
    const webUrl = citation.kind === 'web' && citation.url && !excerpt.includes(citation.url) ? '\n> ' + citation.url : '';
    return '> [' + citation.id + ']' + location + ' ' + excerpt.replace(/\r?\n/g, '\n> ') + webUrl;
  });
  return [
    item.text,
    ...(questions.length ? ['**依据问答**\n\n' + questions.join('\n')] : []),
    ...(citations.length ? ['**原文证据**\n\n' + citations.join('\n\n')] : []),
  ].join('\n\n');
}

export interface Reading {
  source: Source;
  annotations: Annotation[];
  turns: Turn[];
  chatSessionIds?: string[];
  insights: Insight[];
  note: string | null;
  noteRevision: number;
}

export interface ChatConversation {
  id?: string;
  title: string;
  updatedAt: string;
}

export interface ChatProject {
  sourceId: string;
  sourceTitle: string;
  title: string;
  kind: SourceKind;
  updatedAt: string;
  conversations: ChatConversation[];
}

export interface NoteVersion {
  body: string;
  revision: number;
}

export interface NoteSaveResult {
  saved: boolean;
  note: NoteVersion;
}

export interface ReadingMaterial {
  id: string;
  kind: 'excerpt' | 'annotation' | 'answer' | 'image' | 'thought';
  text: string;
  comment?: string;
  citation?: Citation;
  references?: Citation[];
  automatic?: boolean;
  dialogue?: { group: number; adjacent: boolean };
  answerVersion?: { turnId: string; createdAt?: string };
}

export interface ReadingOrganizer {
  undoRevision?: number;
  autoPrepare?: boolean;
  autoAfter?: number;
  excluded?: string[];
  basisKey?: string;
  preparedKey?: string;
  purpose: string;
  materials: ReadingMaterial[];
  proposal?: { id: string; body: string; baseRevision: number; noteTitle?: string; changes?: NoteChange[]; citations?: Citation[] };
  citations?: Citation[];
}

export interface NoteChange {
  isTitle?: boolean;
  insertBefore?: string;
  protected?: boolean;
  heading: string;
  before: string;
  after: string;
  evidenceIds?: string[];
}

export const REASONING_EFFORTS = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];
export const REASONING_LABELS: Record<ReasoningEffort, string> = {
  auto: '模型默认', off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};

export interface CliUsage {
  sampleId?: string;
  context?: { used: number; limit?: number };
  turnInput?: number;
  windows?: Array<{ remaining: number; minutes?: number; resetsAt?: number }>;
}

export interface Question {
  /** Fallback language for a message without a typed question. */
  attachmentLocale?: 'zh' | 'en';
  generateImage?: true;
  noteContext?: boolean;
  noteDraft?: {
    mode: import('./note-assist.ts').DraftMode;
    revision: number;
    /** Earlier pages explicitly included in this chapter edit, oldest first. */
    pages?: Array<NonNullable<Question['livePage']>>;
  };
  cliUsage?: boolean;
  id: string;
  sessionId?: string;
  organizer?: { materialIds: string[]; baseRevision: number; readingNote?: boolean; autoBasisKey?: string; wholePdf?: boolean; excludeMaterials?: string[]; locale?: 'zh' | 'en' };
  question: string;
  selection?: ChatSelection;
  livePage?: { url: string; title?: string; text: string };
  excludeCitationIds?: string[];
  includeHistory?: boolean;
  includeImages?: boolean;
  includeDocument?: boolean;
  includeNotes?: boolean;
  includeLibrary?: boolean;
  webSearch?: boolean;
  mode?: 'qa' | 'synthesize' | 'distill';
  presentation?: 'scene';
  interactiveVisuals?: boolean;
  sceneSource?: { version: string; temporaryExcerpt?: string };
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral?: boolean;
  temporaryHistory?: Array<Pick<Turn, 'question' | 'answer'> & { hasSelection?: boolean }>;
  replaceTurnId?: string;
}

export function imageAttachmentAnchor(asset: string, label: string, pageUrl?: string): Anchor {
  return {
    exact: label.slice(0, MAX_QUOTE_CHARS), prefix: '', suffix: '', start: 0,
    pageHash: asset.slice(0, 16), imageAsset: asset,
    ...(pageUrl && pageUrl.length <= 2048 ? { pageUrl } : {}),
  };
}

export const CLI_PROVIDER_LABELS = {
  'codex-cli': 'Codex CLI',
  'claude-cli': 'Claude CLI',
  'codebuddy-cli': 'WorkBuddy Code CLI',
  'doubao-cli': '豆包工作 CLI',
  'dsh-cli': 'DeepSeek Harness',
} as const;
export type CliProtocol = keyof typeof CLI_PROVIDER_LABELS;
export type AiProtocol = 'openai' | 'openai-responses' | 'anthropic' | 'gemini' | CliProtocol;
export const CLI_DEFAULT_MODEL_LABELS: Record<CliProtocol, string> = {
  'codex-cli': 'Codex 默认',
  'claude-cli': 'Claude 默认',
  'codebuddy-cli': 'WorkBuddy 默认',
  'doubao-cli': '豆包工作默认',
  'dsh-cli': 'DeepSeek Harness 默认',
};

export const AI_PROTOCOLS: readonly AiProtocol[] = [
  'openai', 'openai-responses', 'anthropic', 'gemini', 'codex-cli', 'claude-cli', 'codebuddy-cli', 'doubao-cli', 'dsh-cli',
];

export function isCliProtocol(protocol: AiProtocol | undefined): protocol is CliProtocol {
  return Boolean(protocol && Object.hasOwn(CLI_PROVIDER_LABELS, protocol));
}

const STANDARD_EFFORTS = ['low', 'medium', 'high'] as const;
type ReasoningProfile = {
  kind: 'openai' | 'deepseek' | 'anthropic-adaptive' | 'anthropic-budget' | 'gemini-level' | 'gemini-budget';
  levels: readonly ReasoningEffort[];
};

export function reasoningProfile(protocol: AiProtocol | undefined, model: string): ReasoningProfile | undefined {
  // Relay group labels are presentation metadata. Never rewrite the ID sent to the server.
  const raw = model.trim().toLowerCase().split('/').at(-1) ?? '';
  const id = protocol === 'openai' || protocol === 'openai-responses'
    ? raw.replace(/^(?:(?:\[[^\]]{1,48}\]|【[^】]{1,48}】)\s*|openai:)+/, '')
      .replace(/(?:\s*(?:\[[^\]]{1,48}\]|【[^】]{1,48}】)|:(?:free|online|extended))$/, '')
    : raw;
  if ((protocol === 'openai' || protocol === 'openai-responses') && /^deepseek-v4(?:\.1)?-(?:flash|pro)(?:-|$)/.test(id)) {
    return { kind: 'deepseek', levels: ['off', 'low', 'high', 'max'] };
  }
  if ((protocol === 'openai' || protocol === 'openai-responses') && /^glm-(?:4\.[567]|5(?:\.\d+)?)(?:-|$)/.test(id)) {
    return { kind: 'openai', levels: ['low', 'high', 'max'] };
  }
  if (protocol === 'anthropic') {
    if (/^claude-(?:sonnet|opus)-4-6(?:-|$)/.test(id) || /^claude-opus-4-5(?:-|$)/.test(id)) {
      return { kind: id.startsWith('claude-opus-4-5') ? 'anthropic-budget' : 'anthropic-adaptive', levels: [...STANDARD_EFFORTS, 'max'] };
    }
    if (/^claude-(?:opus-4-[78]|(?:opus|sonnet)-5)(?:[.-]|$)/.test(id)) {
      return { kind: 'anthropic-adaptive', levels: [...STANDARD_EFFORTS, 'xhigh', 'max'] };
    }
    if (/^claude-(?:3-7-sonnet|(?:sonnet|haiku)-4(?:-5)?|opus-4(?:-1)?)(?:-20\d{6}|$)/.test(id)) {
      return { kind: 'anthropic-budget', levels: ['off', ...STANDARD_EFFORTS] };
    }
  }
  if (protocol === 'gemini') {
    if (/^gemini-3(?:\.0)?-pro(?:-|$)/.test(id)) return { kind: 'gemini-level', levels: ['low', 'high'] };
    if (/^gemini-3\.\d+-pro(?:-|$)/.test(id)) return { kind: 'gemini-level', levels: STANDARD_EFFORTS };
    if (/^gemini-3(?:\.\d+)?-flash(?:-|$)/.test(id) && !/(image|tts)/.test(id)) {
      return { kind: 'gemini-level', levels: ['minimal', ...STANDARD_EFFORTS] };
    }
    if (/^gemini-2\.5-pro(?:-|$)/.test(id)) return { kind: 'gemini-budget', levels: STANDARD_EFFORTS };
    if (/^gemini-2\.5-flash(?:-|$)/.test(id) && !/(image|tts)/.test(id)) {
      return { kind: 'gemini-budget', levels: ['off', ...STANDARD_EFFORTS] };
    }
  }
  if (protocol === 'openai' || protocol === 'openai-responses' || protocol === 'codex-cli') {
    let levels: readonly ReasoningEffort[] | undefined;
    if (/^(?:o1|o3(?:-mini)?|o4-mini)(?:-20\d\d-|$)/.test(id)) levels = STANDARD_EFFORTS;
    if (/^gpt-5(?:-(?:mini|nano)|-20\d\d-|$)/.test(id)) levels = ['minimal', ...STANDARD_EFFORTS];
    if (/^gpt-5(?:-codex|\.1-codex(?:-mini)?)(?:-|$)/.test(id)) levels = STANDARD_EFFORTS;
    if (/^gpt-5\.1-codex-max(?:-|$)/.test(id)) levels = [...STANDARD_EFFORTS, 'xhigh'];
    if (/^gpt-5\.1(?:-20\d\d-|$)/.test(id)) levels = ['off', ...STANDARD_EFFORTS];
    if (/^gpt-5\.[234](?:-codex|-mini|-nano|-20\d\d-|$)/.test(id)) {
      levels = id.includes('codex') ? [...STANDARD_EFFORTS, 'xhigh'] : ['off', ...STANDARD_EFFORTS, 'xhigh'];
    }
    if (/^gpt-5\.5(?:-20\d\d-|$)/.test(id)) levels = ['off', ...STANDARD_EFFORTS, 'xhigh'];
    if (/^gpt-5\.[24]-pro(?:-20\d\d-|$)/.test(id)) levels = ['medium', 'high', 'xhigh'];
    if (/^gpt-5\.6(?:-(?:luna|sol|terra))?(?:-20\d\d-|$)/.test(id)) levels = ['off', ...STANDARD_EFFORTS, 'xhigh', 'max'];
    if (/^gpt-6(?:\.[12])?-(?:astra|sol|terra|luna)(?:-|$)/.test(id) || /^gpt-6\.3-astra(?:-|$)/.test(id)) {
      levels = [...STANDARD_EFFORTS, 'xhigh', 'max'];
      if (/^gpt-6(?:\.1-terra|-luna)(?:-|$)/.test(id)) levels = ['off', ...levels];
    }
    if (levels) return { kind: 'openai', levels: protocol === 'codex-cli' ? levels.filter(level => level !== 'off' && level !== 'minimal') : levels };
  }
}

export interface ModelReasoning {
  reasoningEfforts?: ReasoningEffort[];
  compatibleReasoning?: boolean;
}

export function reasoningLevels(protocol: AiProtocol | undefined, model: string, caps?: ModelCapabilities) {
  // An explicit empty list also matters. A model may reason without accepting an effort parameter.
  const advertised = caps?.reasoningEfforts;
  if (advertised) return REASONING_EFFORTS.filter(level => level !== 'auto' && advertised.includes(level));
  if (caps?.reasoning === false && !caps.compatibleReasoning) return;
  const profile = reasoningProfile(protocol, model);
  if (profile) return profile.levels;
  if (caps?.compatibleReasoning && (protocol === 'openai' || protocol === 'openai-responses')) return STANDARD_EFFORTS;
}

export interface ModelCapabilities extends ModelReasoning {
  reasoning?: boolean;
  vision?: boolean;
  pdf?: boolean;
  tools?: boolean;
  text?: boolean;
  contextWindow?: number;
}

export interface ModelOption {
  id: string;
  label?: string;
  capabilities?: ModelCapabilities;
}

export interface LocalAiProvider {
  id: string;
  name: string;
  kind: 'cli' | 'service';
  protocol: AiProtocol;
  available: boolean;
  loggedIn: boolean;
  detail: string;
  baseUrl?: string;
  models: string[];
  defaultModel?: string;
}

export const NOTE_DESTINATIONS = ['local', 'obsidian', 'typora', 'notion'] as const;
export type NoteDestination = typeof NOTE_DESTINATIONS[number];

export interface HubStatus {
  cloudConfigured?: boolean;
  autoSourceTitle?: boolean;
  zoteroEnabled?: boolean;
  aiEnabled: boolean;
  ocrEnabled: boolean;
  notionEnabled: boolean;
  parserEnabled?: boolean;
  noteDestination: NoteDestination;
  aiModel?: string;
  aiProtocol?: AiProtocol;
  aiModelCapabilities?: ModelCapabilities;
  aiReasoningEffort?: ReasoningEffort;
  aiVisionModel?: string;
  aiFavoriteModels?: ModelOption[];
  interactiveVisuals?: boolean;
}

export type WebSearchProvider = 'auto' | 'tavily' | 'brave';

export const WEB_TRANSLATORS = ['google-web', 'cnki', 'haici', 'youdao', 'iciba', 'bing', 'volcengine', 'transmart'] as const;
export type WebTranslator = typeof WEB_TRANSLATORS[number];
export const TRANSLATORS = [...WEB_TRANSLATORS, 'mymemory', 'microsoft', 'deepl', 'google', 'tencent'] as const;
export type TranslatorProvider = typeof TRANSLATORS[number];
export function isWebTranslator(provider: TranslatorProvider): provider is WebTranslator {
  return WEB_TRANSLATORS.some(candidate => candidate === provider);
}
export function translatorNeedsKey(provider: TranslatorProvider) {
  return provider !== 'mymemory' && !isWebTranslator(provider);
}
export type TranslationIssue = 'limited' | 'timeout' | 'unavailable' | 'no-entry' | 'verification';
export type TranslationResult = { translation: string } | { lookup: WebTranslator; reason?: TranslationIssue };

export interface ZoteroCatalog {
  collections: { id: number; parent: number | null; name: string }[];
  items: { id: number; title: string; collections: number[]; files: { name: string; path: string; activity?: Pick<SourceSummary, 'annotationCount' | 'turnCount'> }[] }[];
}

export interface HubSettingsView {
  autoSourceTitle?: boolean;
  translator: TranslatorProvider;
  translatorKeys: Partial<Record<TranslatorProvider, boolean>>;
  microsoftRegion: string;
  tencentId: string;
  zoteroDirectory: string;
  suggestedZoteroDirectory?: string;
  aiProtocol: AiProtocol;
  aiBaseUrl: string;
  aiModel: string;
  aiVisionModel: string;
  aiFavoriteModels: ModelOption[];
  aiModelReasoning?: ModelReasoning;
  aiOpenCodeModels?: import('./opencode.ts').OpenCodeModel[];
  aiReasoningEffort: ReasoningEffort;
  hasAiKey: boolean;
  vault: string;
  typoraDirectory: string;
  noteDestination: NoteDestination;
  notionParentId: string;
  notionParentType: 'page' | 'database';
  hasNotionToken: boolean;
  parserUrl: string;
  searchProvider?: WebSearchProvider;
  hasSearchApiKey?: boolean;
  interactiveVisuals: boolean;
}

export interface HubSettingsPatch {
  aiOpenCodeModels?: import('./opencode.ts').OpenCodeModel[];
  autoSourceTitle?: boolean;
  translator?: TranslatorProvider;
  translatorKey?: string;
  microsoftRegion?: string;
  tencentId?: string;
  zoteroDirectory?: string;
  aiProtocol?: AiProtocol;
  aiBaseUrl?: string;
  aiModel?: string;
  aiVisionModel?: string;
  aiFavoriteModels?: ModelOption[];
  aiReasoningEffort?: ReasoningEffort;
  aiModelContextWindow?: number | null;
  aiModelReasoning?: ModelReasoning | null;
  aiKey?: string;
  vault?: string;
  typoraDirectory?: string;
  noteDestination?: NoteDestination;
  notionParentId?: string;
  notionParentType?: 'page' | 'database';
  notionToken?: string;
  parserUrl?: string;
  searchProvider?: WebSearchProvider;
  searchApiKey?: string;
  interactiveVisuals?: boolean;
}

// Normalize LaTeX \(...\) and \[...\] into $...$ and $$...$$ while skipping code spans/fences.
export function normalizeMathDelimiters(input: string): string {
  if (!input.includes('\\(') && !input.includes('\\[')) return input;
  return mapOutsideFences(input, prose => prose.split(/(\x60[^\x60\n]+\x60)/g).map((part, idx) => {
    if (idx % 2 === 1) return part;
    return part
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, expr: string) => `$$\n${expr.trim()}\n$$`)
      .replace(/\\\((.+?)\\\)/g, (_m, expr: string) => `$${expr.trim()}$`);
  }).join(''));
}

export interface ContextPreview {
  sceneExcerpt?: string;
  previousNote?: string;
  basisKey?: string;
  hash: string;
  title: string;
  citations: Citation[];
  history: Pick<Turn, 'question' | 'answer'>[];
  earlierExcerpts?: Array<Pick<Turn, 'question' | 'answer'> & { turnsBack: number }>;
  imageAssets: string[];
  turnIds?: string[];
  toolScope?: { document: boolean; notes: boolean; library: boolean; web: boolean };
  delivery?: { key: string; label: string; external: boolean; livePageKey?: string };
}

export type AnswerEvent =
  | { type: 'usage'; usage: CliUsage }
  | { type: 'status'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; turn: Turn; note?: NoteVersion; noteWriteDeferred?: boolean; deliveryKey?: string }
  | { type: 'error'; message: string };

export type SynthesizeEvent =
  | Extract<AnswerEvent, { type: 'usage' | 'thinking' }>
  | { type: 'status'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; note: string; durationMs?: number; evidence?: import('./collection-research.ts').ResearchEvidence; provenance?: CardProvenance; proposal?: ReadingOrganizer['proposal'] }
  | { type: 'error'; message: string };

export type ReaderRequest =
  | { type: 'reader:status' }
  | { type: 'reader:detach' }
  | { type: 'reader:capture' }
  | { type: 'reader:refresh' }
  | { type: 'reader:locate'; anchor: Anchor }
  | { type: 'reader:appearance'; appearance: AppearanceSettings };

export type BackgroundRequest =
  | { type: 'page:translate'; text: string }
  | { type: 'page:annotations' }
  | { type: 'page:appearance' }
  | { type: 'page:ask'; url: string; selection: Anchor }
  | { type: 'page:capture'; capture: Capture; open?: 'comment' }
  | { type: 'page:annotation-action'; annotationId: string; action: 'color' | 'comment'; color?: HighlightColor }
  | { type: 'panel:sync' };

export type RequestResult<T> = { ok: true; data: T } | { ok: false; message: string };

export function sourceUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('只支持 HTTP 或 HTTPS 网页');
  }
  if (!/^#!?\//.test(url.hash)) url.hash = '';
  return url.href;
}
