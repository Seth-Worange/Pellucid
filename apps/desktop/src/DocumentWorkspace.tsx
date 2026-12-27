import { useChatAttachments } from '../../../shared/use-chat-attachments.ts';
import { attachments, imageQuestion, temporaryHistory } from '../../../shared/chat-attachments.ts';
import type { ChatSelection } from '../../../shared/protocol.ts';
import { generatedAsset, imageIntent, selectionOnly, requestsNoteAddition, type NoteSuggestion } from '../../../shared/note-assist.ts';
import { useChatModel } from './useChatModel.ts';
import { chatPageContext, chatRequestOptions, matchesRetryDraft, preferredChatSession, readChatTarget, visibleChatTurns, withChatHistory } from './chat-session.ts';
import { parseChatNoteCommand, runChatNoteCommand, type ChatNoteResult } from './chat-note-command.ts';
import { canUseChapterPage, chapterRetry, draftQuestion, editedReview, planNote, reviewNote, reviewStatus, type ChapterRetry, type ChatNoteReview, type NoteTarget } from './chat-note-review.ts';
import { ChatNoteIntent, ChatNoteReviewBar, MissingChapterBar } from './ChatNoteReview.tsx';
import { NoteNameInput } from './WorkspaceControls.tsx';
import { Studio, useStudio, type Inspector } from './Studio.tsx';
import type { Section } from './studio-layout.ts';
import { desktopBridge } from './desktop-bridge.ts';
import { api, readHub, hubRequest, consumeSSE, MissingChaptersError } from './hub-client.ts';
import { useWorkspaceRefresh } from './useWorkspaceRefresh.ts';
import { NoteLibrary } from './note-library.ts';
import { sourceLinkId } from '../../../shared/note-links.ts';
import { AnnotationCard } from './AnnotationCard.tsx';
import { PaneGrip } from './PaneLayout.tsx';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { createChatPreview } from '../../../shared/chat-preview.ts';
import { sceneSource } from '../../../shared/chat-recovery.ts';
import { ReaderFind } from './ReaderFind.tsx';
import { createReaderLocator, locateFuzzyTextInRoot, locateInReader, makeAnchor } from '../../../shared/text-anchor.ts';
import { ChatPassages, confirmChatAnnotationRemoval, saveChatAnnotation } from '../../../shared/chat-passage.tsx';
import { cleanGeneratedNote, cleanNoteReferences, defaultOmissions, hasNoteSelection } from '../../../shared/note-sections.ts';
import { NoteSources } from '../../../shared/NoteSources.tsx';
import { NoteUpdateView, type NoteUpdateRenderers } from '../../../shared/NoteUpdateView.tsx';
import { AutoNoteSettings } from '../../../shared/AutoNoteSettings.tsx';
import { useAutoNote } from '../../../shared/use-auto-note.ts';
import { refineChatExcerpt, acceptNoteUpdate, generateReadingNote } from '../../../shared/reading-note-client.ts';
import {
  lazy, memo, Suspense, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
  useSyncExternalStore,
} from 'react';
import {
  Bookmark, BookOpen, ChevronDown, ChevronRight, Code2, CopyPlus, Crop, Link2, ExternalLink, Eye, FileText, Globe,
  ListTree, Minus, PanelLeft, PenLine, Plus, RefreshCw, Save, Search, Trash2,
  X,
} from 'lucide-react';
import {
  isStandaloneNote, HIGHLIGHT_COLORS, chatVersion, WEB_LIVE_ARCHIVE, imageAttachmentAnchor,
  insightMarkdown, isCliProtocol,
} from '../../../shared/protocol.ts';
import { createAnnotationEdits } from '../../../shared/annotation-edits.ts';
import { appendNoteText, createNoteEditor, insertNoteAnnotation } from '../../../shared/note-editor.ts';
import { useNoteAccess } from '../../../shared/NoteAccess.tsx';
import type {
  Anchor, Annotation, AnswerEvent, CardEvidence, CardProvenance, ChatProject, Citation, ContextPreview,
  HighlightColor, HubStatus, NoteSaveResult, NotionExportResult, NotionExportTarget, PdfIndexStatus, Question,
  Reading, ReadingOrganizer, Source, SynthesizeEvent, Turn,
} from '../../../shared/protocol.ts';
import { ChatPanel, SavedInsightCard, type QueuedQuestion } from './ChatPanel.tsx';
import { CopyLinkButton } from './CopyLinkButton.tsx';
import { FloatingToolbar, type FloatingToolbarState } from './FloatingToolbar.tsx';
import { NoteActions } from './NoteActions.tsx';
import { useUpdateGuard } from './Updates.tsx';
import { DocumentMarkdown, MathBlock } from './MarkdownView.tsx';
import { AssetImage } from './AssetImage.tsx';
import type { PdfCiteFlash } from './PdfViewer.tsx';
import { NotionPublishDialog } from './NotionPublishDialog.tsx';
import { Presence, readerScrollBehavior } from '../../../shared/motion.tsx';
import { lastSavedPageVersion, WebLiveViewer, type LivePageSnapshot, type WebLiveViewerHandle } from './WebLiveViewer.tsx';
import { RegionCaptureOverlay, type CaptureViewportRect } from './RegionCaptureOverlay.tsx';
import { blobToUploadableDataUrl, remoteUrlToDataUrl, uploadImageAsset, type DraggedImagePayload } from './imageUtils.ts';
import { LiveNoteEditor } from './workspace-views.tsx';
import { L, t, type Locale } from './i18n.ts';

const ReadingGuide = lazy(() => import('./ReadingGuide.tsx'));
const PdfViewer = lazy(() => import('./PdfViewer.tsx').then(m => ({ default: m.PdfViewer })));

export type ChatNoteTarget = ChatNoteResult & Pick<Question, 'model' | 'reasoningEffort'> & { created: boolean };
export type WorkspaceReveal = {revision:number;from:number} | {citation:Citation} | {chatNote:ChatNoteTarget};
export type OpenSection = { section: Section; seq: number; conversation?: { id?: string } };
export type ChatRemoval = { sourceId: string; sessionId?: string; reading: Reading };
type ChatError = { message: string; retryItem?: QueuedQuestion; chapters?:ChapterRetry };
type ChatComposerDraft = {
  imageChoice?: boolean; noteChoice?: boolean; question: string; selection?: ChatSelection; queue: QueuedQuestion[];
  review?: ChatNoteReview & {requestId:string}; chapterError?: ChatError;
};

function tightRect(range: Range) {
  const list = Array.from(range.getClientRects()).filter(r => r.width >= 2 && r.height >= 2);
  if (!list.length) {
    const r = range.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }
  let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
  for (const r of list) {
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  return { left, right, top, bottom };
}

function extractHeadings(markdown: string) {
  const items: Array<{ id: string; level: number; text: string }> = [];
  let inFence = false;
  markdown.split(/\r?\n/).forEach((line, index) => {
    if (line.trim().startsWith('```')) { inFence = !inFence; return; }
    if (inFence) return;
    const match = line.match(/^(#{1,3})\s+(.+)$/);
    if (match) items.push({ id: `h-${index}`, level: match[1]!.length, text: match[2]!.trim() });
  });
  return items;
}

export const DocumentWorkspace = memo(function DocumentWorkspace({ created, guideId, endGuide, splitHeader, sideBySide, sourceId, noteTab, noteTabOpen, sourceTabOpen, onRemoveNote, onToggleNote, revealTarget, zoteroLocal, libraryTitle, noteTitle, onRenameNote, inspector, showReader, autoSourceTitle, translateSelection, active, token, locale, hubStatus, chatProject, chatRemoval, openSectionHint, onOpenRight, onOpenHistory, onOpenSource, onChatProjectsChanged, onOpenSettings, onReviewNote, onStatusChange, onChanged, onImportWebUrl }: {
  created?: Reading;
  onReviewNote: (id:string) => void;
  guideId?: number;
  endGuide: () => void;
  translateSelection: boolean;
  libraryTitle?: string;
  noteTitle?: string;
  onRenameNote: (id: string, title: string) => Promise<void>;
  splitHeader?: React.ReactNode;
  sideBySide?: boolean;
  showReader: boolean;
  autoSourceTitle: boolean;
  sourceId: string; active: boolean; token: string; locale: Locale; hubStatus: HubStatus;
  revealTarget?:WorkspaceReveal & {handled:()=>void};
  zoteroLocal?:boolean;
  noteTabOpen: boolean; sourceTabOpen: boolean; onRemoveNote: (id: string) => void;
  noteTab: boolean; onToggleNote: (id: string, show: boolean) => void;
  chatProject?: ChatProject; chatRemoval?: ChatRemoval; openSectionHint?: OpenSection;
  inspector?: Inspector;
  onOpenRight: () => void; onOpenHistory: (sourceId: string, id?: string) => void; onChatProjectsChanged: () => Promise<void>;
  onOpenSource: (id: string, chatNote?: ChatNoteTarget) => void;
  onOpenSettings: () => void; onStatusChange: (s: HubStatus) => void; onChanged: () => void; onImportWebUrl: (url: string) => void;
}) {
  const showRight = !!inspector?.showRight;
  const ai = hubStatus.aiEnabled;
  const noteDestination = hubStatus.noteDestination ?? (hubStatus.notionEnabled ? 'notion' : 'local');
  const [reading, setReading] = useState<Reading | null>(created ?? null);
  const skipInitialRead = useRef(!!created);
  const [loadError, setLoadError] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [editBody, setEditBody] = useState('');
  const [archiveVersion, setArchiveVersion] = useState(created?.source.versionId);
  const [readerMode, setReaderMode] = useState<'read' | 'source'>('read');
  const [showOutline, setShowOutline] = useState(false);
  const [fontSize, setFontSize] = useState(() => Number(localStorage.getItem('pellucid-font-size')) || 15);

  const [showMdFind, setShowMdFind] = useState(false);
  const mdFindInputRef = useRef<HTMLInputElement>(null);

  const standalone = isStandaloneNote(reading?.source);
  const centerNote = standalone || noteTab;
  const studio = useStudio(inspector, centerNote, !guideId && !splitHeader, openSectionHint?.section);
  const { section, detached, setSection } = studio;
  const showClips = section === 'annotations' || detached === 'annotations';
  const showNote = section === 'note' || detached === 'note';
  const showChat = section === 'questions' || detached === 'questions';
  const [chatOpened, setChatOpened] = useState(showChat);
  // Mount the composer during idle time. History stays virtualized while hidden.
  useEffect(() => {
    if (chatOpened) return;
    if (showChat) { setChatOpened(true); return; }
    if (!reading || !active || !showRight) return;
    const task = requestIdleCallback(() => setChatOpened(true), { timeout: 900 });
    return () => cancelIdleCallback(task);
  }, [active, showRight, chatOpened, showChat, !!reading]);
  useEffect(() => {
    if (openSectionHint) setSection(openSectionHint.section);
  }, [openSectionHint, setSection]);
  const [studySubTab, setStudySubTab] = useState<'highlights' | 'saved'>('highlights');
  const [savedFilter, setSavedFilter] = useState<'all' | 'cards' | 'answers'>('all');
  const savedItems = showClips && studySubTab === 'saved' ? reading?.insights : undefined;
  const savedInsights = useMemo(() => {
    const list: Reading['insights'] = [];
    let cards = 0;
    if (savedItems) {
      for (let i = savedItems.length - 1; i >= 0; i--) {
        const item = savedItems[i]!;
        if (item.provenance) cards++;
        if (savedFilter === 'all' || savedFilter === (item.provenance ? 'cards' : 'answers')) list.push(item);
      }
    }
    return { list, cards };
  }, [savedItems, savedFilter]);
  const [ephemeralMode, setEphemeralMode] = useState(false);
  const [ephemeralTurns, setEphemeralTurns] = useState<Reading['turns']>([]);
  const temporaryTurns = useRef(ephemeralTurns);
  temporaryTurns.current = ephemeralTurns;
  const [focusComposerSeq, setFocusComposerSeq] = useState(0);
  const models = useChatModel(hubStatus, token, onStatusChange);
  const { requestModel, requestEffort, usageEnabled, clearUsage } = models;
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const excerptRequest = useRef<AbortController | null>(null);
  useEffect(() => () => excerptRequest.current?.abort(), [sourceId]);
  const [noteTarget, setNoteTarget] = useState<Anchor>();
  const [imageChoice, setImageChoice] = useState<boolean>();
  const [chatTarget, setChatTarget] = useState<Anchor>();
  const openAnnotation = useCallback((id: string) => {
    setToolbar(null);
    onOpenRight();
    setSection('annotations');
    setStudySubTab('highlights');
    setFocusAnnotationId(id);
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(() => document.getElementById('annotation-' + id)?.scrollIntoView({ block: 'center' }));
  }, [onOpenRight]);
  const [error, setError] = useState('');
  const { selection, setSelection, attach, attaching, removeAttachment, hasAttachments } = useChatAttachments(setError, locale === 'en');
  const [toolbar, setToolbar] = useState<FloatingToolbarState | null>(null);
  const [pdfCiteFlash, setPdfCiteFlash] = useState<PdfCiteFlash | null>(null);

  const [question, setQuestion] = useState('');
  const [noteChoice,setNoteChoice]=useState<boolean>();
  const chatPreferenceKey = `pellucid-chat-session:${sourceId}`;
  const [chatSessionId, setChatSessionId] = useState(() => localStorage.getItem(chatPreferenceKey) || undefined);
  const chatDrafts = useRef(new Map<string | undefined, ChatComposerDraft>());
  const temporaryDraft = useRef<ChatComposerDraft>(undefined);
  const chatNavigation = useRef<OpenSection>(undefined);
  const lastChatRemoval = useRef(chatRemoval);
  const [omittedSections, setOmittedSections] = useState<Set<string>>(new Set());
  const noteGeneration = useRef<AbortController | null>(null);
  useEffect(() => () => noteGeneration.current?.abort(), []);
  const [organizer, setOrganizer] = useState<ReadingOrganizer>();
  const [materialsExpanded, setMaterialsExpanded] = useState(false);
  const [reviewingProposal, setReviewingProposal] = useState(false);
  const [renamingNote, setRenamingNote] = useState(false);
  const draftEditor = useRef<HTMLDivElement>(null);
  const [adoptingProposal, setAdoptingProposal] = useState(false);
  const [purpose, setPurpose] = useState('');
  function saveNotePreferences(patch: { autoPrepare: boolean }) {
    void perform(async () => setOrganizer(await api<ReadingOrganizer>(path + '/organizer/preferences', token, patch, 'PUT')));
  }
  const [distillCard, setDistillCard] = useState<{ text: string; provenance: CardProvenance }>();
  const [distillPartial, setDistillPartial] = useState<string>();
  const [showNotionPublish, setShowNotionPublish] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [replacingTurnId, setReplacingTurnId] = useState<string>();
  const [streamStatus, setStreamStatus] = useState('');
  const [streamSteps, setStreamSteps] = useState<string[]>([]);
  const [pendingQuestion, setPendingQuestion] = useState<string>();
  const [pendingSelection, setPendingSelection] = useState<ChatSelection>();
  const [chatPreview] = useState(createChatPreview);
  const [queuedQuestions, setQueuedQuestions] = useState<QueuedQuestion[]>([]);
  const queuedRef = useRef<QueuedQuestion[]>([]);
  const composerRef = useRef({ question, selection });
  composerRef.current = { question, selection };
  function updateQueue(update: (items: QueuedQuestion[]) => QueuedQuestion[]) {
    queuedRef.current = update(queuedRef.current);
    setQueuedQuestions(queuedRef.current);
  }
  const citationCleanup = useRef<() => void>(undefined);
  const [buildingCandidate, setBuildingCandidate] = useState(false);
  const [noteProgress, setNoteProgress] = useState('');
  const [pdfIndex, setPdfIndex] = useState<PdfIndexStatus | null>(null);
  const [evidence, setEvidence] = useState<Citation>();
  const [chatError, setChatError] = useState<ChatError | null>(null);
  const [notice, setNotice] = useState('');
  const busyCountRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const chatBusy = busy || streaming || distillPartial !== undefined;

  const articleRef = useRef<HTMLElement>(null);
  const archiveSelectionStarted = useRef(false);
  const webLiveRef = useRef<WebLiveViewerHandle>(null);
  const pendingWebLocateRef = useRef<{ anchor?: Anchor; text?: string } | null>(null);
  const [webViewMode, setWebViewMode] = useState<'live' | 'archive'>('archive');
  const [webLiveUrl, setWebLiveUrl] = useState<string>('');
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [mdCaptureMode, setMdCaptureMode] = useState(false);
  const pendingStream = useRef<AbortController | null>(null);
  const path = `/v1/sources/${sourceId}`;

  const attachImageToChat = useCallback((
    payload: DraggedImagePayload & { file?: File; label?: string; pageUrl?: string },
  ) => {
    setError('');
    onOpenRight();
    setSection('questions');
    setFocusComposerSeq(n => n + 1);
    attach(async () => {
      let asset = payload.asset;
      if (!asset) {
        const src = payload.dataUrl || payload.src;
        let dataUrl: string | undefined;
        if (payload.file) {
          dataUrl = await blobToUploadableDataUrl(payload.file);
        } else if (src) {
          dataUrl = await remoteUrlToDataUrl(src, token, payload.referer || reading?.source.url);
        }
        if (!dataUrl) throw new Error(L(locale, '未能读取图片内容', 'Could not read image'));
        asset = await uploadImageAsset(dataUrl, token);
      }
      const cleanLabel = (payload.label || payload.alt || '').trim();
      return imageAttachmentAnchor(asset, cleanLabel || L(locale, '图片', 'Image'), payload.pageUrl);
    });
  }, [attach, locale, onOpenRight, reading?.source.url, token]);

  const handleCaptureViewportRect = useCallback((rect: CaptureViewportRect, pageUrl?: string) => {
    if (!desktopBridge?.captureRect) return;
    void desktopBridge.captureRect(rect).then(dataUrl => {
      if (!dataUrl) {
        setError(L(locale, '区域截图失败，请重试', 'Region capture failed, please try again'));
        return;
      }
      void attachImageToChat({
        dataUrl,
        label: pageUrl
          ? L(locale, '网页区域截图', 'Web region snapshot')
          : L(locale, '文档区域截图', 'Document region snapshot'),
        pageUrl,
      });
    });
  }, [attachImageToChat, locale]);
  const annotationEdits = useMemo(() => createAnnotationEdits(), [sourceId]);
  const pendingEdits = useSyncExternalStore(annotationEdits.subscribePending, annotationEdits.hasPending);
  const [annotationActions, setAnnotationActions] = useState(0);
  const noteSourceId = sourceId;
  const noteEditor = useMemo(() => createNoteEditor(noteSourceId, localStorage, async draft => {
    const res = await hubRequest(`${path}/note`, token, { method: 'PUT', body: JSON.stringify(draft) }, true);
    const result = await res.json() as NoteSaveResult & {message?:string};
    if (!result.note) throw Error(result.message || L(locale,'无法确认笔记版本，请重试。','Could not confirm the note version. Try again.'));
    if (result.saved) notifyLibraryChanged();
    return result;
  }), [noteSourceId, path, token]);
  const library=useContext(NoteLibrary);
  useLayoutEffect(()=>{
    if (!library) return;
    library.editors.set(sourceId,noteEditor);
    return ()=>{if (library.editors.get(sourceId)===noteEditor) library.editors.delete(sourceId);};
  },[library,sourceId,noteEditor]);
  const noteView = useSyncExternalStore(noteEditor.subscribe, noteEditor.getSnapshot);
  const [suggestion,setSuggestion]=useState<ChatComposerDraft['review']>();
  const [acceptPending,setAcceptPending]=useState(false);
  const reviewedChange=useRef<{before:string;after:string} | null>(null);
  useUpdateGuard(() => {
    const unsent = (draft?: ChatComposerDraft) => !!(draft?.question.trim() || draft?.queue.length || draft?.selection || draft?.review || draft?.chapterError);
    return chatBusy || attaching || buildingCandidate || savingSnapshot || adoptingProposal || acceptPending || showNotionPublish ||
      !!pendingStream.current || unsent(saveChatComposer()) || (!ephemeralMode && unsent(temporaryDraft.current)) ||
      [...chatDrafts.current].some(([id, draft]) => (ephemeralMode || id !== chatSessionId) && unsent(draft)) ||
      editBody !== markdown || annotationEdits.hasPending() ||
      ['editing', 'saving', 'failed', 'conflict'].includes(noteEditor.getSnapshot().status);
  });
  const noteAnnotations = useMemo(() => reading?.annotations.filter(a => a.anchor.note) ?? [], [reading?.annotations]);
  const documentAnnotations = useMemo(() => reading?.annotations.filter(a => !a.anchor.note) ?? [], [reading?.annotations]);
  useEffect(() => { if (standalone && !openSectionHint) setSection('questions'); }, [standalone, setSection, openSectionHint]);
  useLayoutEffect(clearUsage,[clearUsage,chatSessionId,sourceId,ephemeralMode]);
  const note = noteView.body;
  const currentNoteName=noteTitle || libraryTitle || reading?.source.title || '';
  const reviewState=useMemo(()=>ephemeralMode ? reviewStatus(suggestion,ephemeralTurns)
    : reviewStatus(suggestion,reading?.turns,chatSessionId),[suggestion,ephemeralMode,ephemeralTurns,reading?.turns,chatSessionId]);
  useLayoutEffect(()=>{
    if (reviewState==='missing') setSuggestion(undefined);
  },[reviewState]);
  const noteVisible=!!reading && (centerNote || (active && showRight && showNote));
  const widthKey = 'pellucid-note-full-width:' + sourceId;
  const [fullWidth, setFullWidth] = useState(() => localStorage.getItem(widthKey) === '1');
  const noteAccess=useNoteAccess({editor:noteEditor,api,path,token,en:locale==='en',fresh:!!created,
    onReview:desktopBridge ? ()=>onReviewNote(sourceId) : undefined,
    visible:noteVisible || (!!reading && noteTabOpen), resume:noteVisible && active && (centerNote ? showReader : showRight)});
  const noteReady = noteView.status !== 'loading' && noteView.status !== 'unavailable';
  const canEditNote = noteReady && !noteAccess.readOnly;
  const [noteSource, setNoteSource] = useState(false);
  const staleSuggestion=!!suggestion && !acceptPending && (reviewState!=='current' || noteEditor.revision()!==suggestion.revision ||
    noteView.status!=='saved' || note!==suggestion.before || (suggestion.rename!==undefined && suggestion.rename.from!==currentNoteName));
  async function applyChatReview(body:string) {
    if (!suggestion || staleSuggestion || !active || acceptPending || adoptingProposal || noteAccess.starting)
      throw Error(L(locale,'请核对笔记的最新版本。','Review the latest note first.'));
    const {before,revision,rename}=suggestion;
    setAcceptPending(true);
    setReviewingProposal(false);
    // Match this exact update for undo in an already mounted editor. The
    // editor remains untouched until the Hub has checked the revision and lease.
    reviewedChange.current={before,after:body};
    try {
      const saved=await noteEditor.applyReviewed({body:before,revision},body,rename);
      setReading(cur=>!cur || cur.noteRevision>saved.revision ? cur : {
        ...cur, note:saved.body, noteRevision:saved.revision,
        source:rename ? {...cur.source,...(standalone ? {title:rename.to} : {noteTitleOverride:rename.to})} : cur.source,
      });
      setSuggestion(current=>current===suggestion ? undefined : current);
      setNotice(L(locale,'笔记已更新','Note updated'));
    } catch (err) {
      reviewedChange.current=null;
      onChanged();
      throw err;
    } finally {
      setAcceptPending(false);
    }
  }
  const canPublishDraft = !busy && noteReady && !noteView.conflict && !!note.trim();
  const proposal = organizer?.proposal;
  useLayoutEffect(() => {
    setOmittedSections(defaultOmissions(proposal?.changes));
  }, [proposal?.id]);
  const visibleProposal = reviewingProposal && !noteView.conflict ? proposal : undefined;


  const prepareNotion = useCallback(async () => {
    const revision = await noteEditor.publicationRevision();
    const { target } = await api<{ target: NotionExportTarget }>(`${path}/export/notion/target?revision=${revision}`, token);
    return { target, revision };
  }, [noteEditor, path, token]);

  async function publishNotion({ target, revision }: { target: NotionExportTarget; revision: number }) {
    if (await noteEditor.publicationRevision() !== revision) {
      throw new Error(L(locale, '笔记已经修改，请重新确认发布', 'Draft changed; please confirm again'));
    }
    return api<NotionExportResult>(`${path}/export/notion`, token, { revision, confirmation: target.confirmation });
  }

  function saveNoteAs(format: 'md' | 'pdf') {
    if (!canPublishDraft || !reading) return;
    const title = noteTitle || libraryTitle || reading.source.title;
    void perform(async () => {
      const body = noteEditor.getSnapshot().body;
      const revision = await noteEditor.publicationRevision();
      const save = async () => {
        if (desktopBridge?.saveNoteFile) return desktopBridge.saveNoteFile(format, title, body, locale === 'en');
        if (format === 'pdf') { window.print(); return null; }
        const res = await api<{ path: string }>(path + '/export', token, { revision, destination: 'local' });
        return res.path;
      };
      const file = format === 'pdf' ? await (await import('./print-note.tsx')).printNote(title, body, locale, token, save) : await save();
      if (file) setNotice(L(locale, '已导出到 ' + file, 'Exported to ' + file));
    });
  }

  function publishDraft() {
    if (noteDestination === 'local') return saveNoteAs('md');
    if (noteDestination === 'notion') {
      setShowNotionPublish(true);
      return;
    }
    void perform(async () => {
      const revision = await noteEditor.publicationRevision();
      const res = await api<{ path: string }>(`${path}/export`, token, { revision, destination: noteDestination });
      setNotice(L(locale, `已导出到 ${res.path}`, `Exported to ${res.path}`));
    });
  }

  const publishLabel = {
    local: L(locale, '导出 Markdown', 'Export Markdown'),
    obsidian: L(locale, '导出到 Obsidian', 'Export to Obsidian'),
    typora: L(locale, '导出到 Typora', 'Export to Typora'),
    notion: L(locale, '同步到 Notion', 'Sync to Notion'),
  }[noteDestination];

  useEffect(() => noteEditor.activate(), [noteEditor]);
  useLayoutEffect(() => {
    if (reading) noteEditor.load({ body: reading.note ?? '', revision: reading.noteRevision });
  }, [noteEditor, reading?.note, reading?.noteRevision]);

  useEffect(() => {
    localStorage.setItem('pellucid-font-size', String(fontSize));
  }, [fontSize]);

  const loadReadingSeqRef = useRef(0);
  // Opening the note index should not depend on its source archive being readable.
  const deferArchive = useRef(noteTab);
  const load = useCallback(async (signal?: AbortSignal, cached?: { version?: string; markdown: string }) => {
    const seq = ++loadReadingSeqRef.current;
    const { reading: r } = await readHub<{ reading: Reading }>(path, token, signal);
    if (signal?.aborted || seq !== loadReadingSeqRef.current) return;
    const needsArchive = r.source.kind !== 'pdf' && !isStandaloneNote(r.source);
    const skip = deferArchive.current && needsArchive;
    let md = '';
    if (needsArchive && !skip) {
      // A link-only version can acquire offline content without changing its ID.
      md = cached && cached.version === r.source.versionId && cached.markdown !== WEB_LIVE_ARCHIVE
        ? cached.markdown
        : (await readHub<{ markdown: string }>(`${path}/archive?version=${r.source.versionId}`, token, signal)).markdown;
    }
    if (signal?.aborted || seq !== loadReadingSeqRef.current) return;
    setReading(r);
    setMarkdown(md);
    setEditBody(md);
    setArchiveVersion(skip ? undefined : r.source.versionId);
    if (r.source.kind === 'web') {
      setWebLiveUrl(cur => cur || r.source.url);
      if (md === WEB_LIVE_ARCHIVE && desktopBridge) setWebViewMode('live');
    }
  }, [path, token]);

  useEffect(() => {
    setWebLiveUrl('');
    setWebViewMode('archive');
  }, [sourceId]);

  const opening = useRef<AbortController>(undefined);
  const openReading = useCallback(() => {
    opening.current?.abort();
    const controller = new AbortController();
    opening.current = controller;
    setLoadError('');
    void load(controller.signal).catch(err => {
      if (!controller.signal.aborted) setLoadError(err instanceof Error ? err.message : String(err));
    }).finally(() => {
      if (opening.current === controller) opening.current = undefined;
    });
  }, [load]);

  useEffect(() => {
    if (skipInitialRead.current) skipInitialRead.current=false;
    else openReading();
    return () => {
      opening.current?.abort();
      pendingStream.current?.abort();
    };
  }, [openReading]);

  const canRefresh = (active || !!splitHeader) && !chatBusy && !buildingCandidate && !adoptingProposal &&
    !savingSnapshot && !pendingEdits && !annotationActions && readerMode === 'read' && editBody === markdown &&
    noteView.status === 'saved';
  const refreshError = useRef('');
  useWorkspaceRefresh(canRefresh, async signal => {
    try {
      await load(signal, { version: archiveVersion, markdown });
      if (!signal.aborted && refreshError.current) {
        const previous = refreshError.current;
        refreshError.current = '';
        setError(current => current === previous ? '' : current);
      }
    } catch (err) {
      if (!signal.aborted) {
        refreshError.current = err instanceof Error ? err.message : String(err);
        setError(refreshError.current);
      }
      return false as const;
    }
  });

  useEffect(() => {
    if (!noteTab && deferArchive.current) {
      deferArchive.current = false;
      if (reading && !archiveVersion) openReading();
    }
  }, [noteTab, openReading, reading, archiveVersion]);

  useEffect(() => {
    // The creation response has no materials. Later reads may include citations.
    if (!reading || reading===created) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readHub<ReadingOrganizer>(`${path}/organizer/basis`, token, signal).then(value => {
      if (signal.aborted) return;
      setOrganizer(value);
      if (!organizer) setPurpose(value.purpose);
    }).catch(err => { if (!signal.aborted) setError(err instanceof Error ? err.message : '整理素材加载失败'); });
    return () => controller.abort();
  }, [path, token, reading?.annotations, reading?.insights, reading?.turns, reading?.noteRevision, reading?.source.versionId]);

  const isPdf = reading?.source.kind === 'pdf';
  const isWeb = reading?.source.kind === 'web';
  const isLinkOnlyWeb = isWeb && markdown === WEB_LIVE_ARCHIVE;
  const savedWebVersion = useMemo(() => reading && isLinkOnlyWeb ? lastSavedPageVersion(reading) : undefined, [reading, isLinkOnlyWeb]);
  const inLiveWeb = Boolean(isWeb && desktopBridge && webViewMode === 'live');
  const readingArticle = active && showReader && !centerNote && !!reading && !isPdf && !inLiveWeb && readerMode === 'read';

  useEffect(() => {
    if (!active) {
      setNoteTarget(undefined);
      setToolbar(null);
      setMdCaptureMode(false);
    }
    return () => citationCleanup.current?.();
  }, [active]);

  const archiveMouseUp = useEffectEvent(handleArticleMouseUp);
  useEffect(() => {
    if (!readingArticle) return;
    const finish = (event: MouseEvent) => {
      if (event.button !== 0 || !archiveSelectionStarted.current) return;
      archiveSelectionStarted.current = false;
      archiveMouseUp(event);
    };
    const cancel = () => { archiveSelectionStarted.current = false; };
    window.addEventListener('mouseup', finish, true);
    window.addEventListener('blur', cancel);
    return () => {
      cancel();
      window.removeEventListener('mouseup', finish, true);
      window.removeEventListener('blur', cancel);
    };
  }, [readingArticle]);

  // Ctrl+F for Markdown/Web reader
  useEffect(() => {
    if (!readingArticle) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowMdFind(true);
        requestAnimationFrame(() => mdFindInputRef.current?.focus());
      } else if (e.key === 'Escape' && showMdFind) {
        setShowMdFind(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readingArticle, showMdFind]);

  // Paint 4-color CSS Custom Highlights inside Markdown/Web reader
  useEffect(() => {
    if (!readingArticle || !articleRef.current || !reading?.annotations.length || typeof CSS === 'undefined' || !('highlights' in CSS)) return;
    const root = articleRef.current;
    const sets = new Map<HighlightColor, Highlight>();
    for (const color of HIGHLIGHT_COLORS) {
      const set = new Highlight();
      CSS.highlights.set(`pellucid-${color}`, set);
      sets.set(color, set);
    }
    const locate = createReaderLocator(root);
    for (const ann of reading.annotations) {
      if (ann.anchor.chat || ann.anchor.note) continue;
      const range = locate(ann.anchor);
      if (range) sets.get(ann.color || 'amber')?.add(range);
    }
    return () => {
      for (const [color, set] of sets) {
        const key = `pellucid-${color}`;
        if (CSS.highlights.get(key) === set) CSS.highlights.delete(key);
      }
    };
  }, [readingArticle, markdown, reading?.annotations]);

  useEffect(() => {
    if (!inLiveWeb || !pendingWebLocateRef.current || !webLiveRef.current) return;
    const queued = pendingWebLocateRef.current;
    pendingWebLocateRef.current = null;
    webLiveRef.current.locate(queued);
  }, [inLiveWeb, webLiveUrl]);

  const headings = useMemo(() => extractHeadings(markdown), [markdown]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    busyCountRef.current += 1;
    setBusy(true);
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed')); }
    finally {
      busyCountRef.current = Math.max(0, busyCountRef.current - 1);
      if (busyCountRef.current === 0) setBusy(false);
    }
  }

  async function runAnnotationAction(action: () => Promise<unknown>) {
    setError('');
    setAnnotationActions(n => n + 1);
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed')); }
    finally { setAnnotationActions(n => n - 1); }
  }

  function handleArticleMouseUp(event: MouseEvent) {
    if (!active || readerMode !== 'read' || mdCaptureMode || !articleRef.current || !reading) return;
    const sel = window.getSelection();
    const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;

    // 1. Clean click: hit-test existing Markdown highlights to open Edit/Delete Liquid Glass toolbar!
    if (!range || event.detail >= 2) {
      const { clientX, clientY } = event;
      const root = articleRef.current;
      const locate = createReaderLocator(root);
      for (const ann of reading.annotations) {
        if (ann.anchor.chat || ann.anchor.note) continue;
        const located = locate(ann.anchor);
        if (!located) continue;
        const hit = Array.from(located.getClientRects()).some(
          r => clientX >= r.left - 2 && clientX <= r.right + 2 && clientY >= r.top - 2 && clientY <= r.bottom + 2,
        );
        if (hit) {
          if (event.detail >= 2) { openAnnotation(ann.id); return; }
          setToolbar({ mode: 'edit', rect: tightRect(located), annotation: ann });
          return;
        }
      }
      if (!range) return;
    }

    // 2. Text selection
    const anchor = makeAnchor(range, articleRef.current);
    if (!anchor) { setToolbar(null); return; }
    const article = document.createRange();
    article.selectNodeContents(articleRef.current);
    const clipped = range.cloneRange();
    if (range.compareBoundaryPoints(Range.START_TO_START, article) < 0) clipped.setStart(article.startContainer, article.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, article) > 0) clipped.setEnd(article.endContainer, article.endOffset);
    setToolbar({ mode: 'create', rect: tightRect(clipped), anchor });
  }

  function handleToolbarHighlight(color: HighlightColor) {
    if (!toolbar) return;
    if (toolbar.mode === 'edit') {
      const targetId = toolbar.annotation.id;
      setToolbar(null);
      void runAnnotationAction(async () => {
        const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${targetId}`, token, { color }, 'PUT');
        setReading(cur => cur && { ...cur, annotations });
        onChanged();
      });
      return;
    }
    const { anchor } = toolbar;
    const id = crypto.randomUUID();
    setToolbar(null);
    window.getSelection()?.removeAllRanges();
    webLiveRef.current?.clearNativeSelection();
    void runAnnotationAction(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
    });
  }

  // A sidebar note shares its pane with chat and clippings. Keep the
  // selected passage visible when the destination takes over that pane.
  function revealNoteSelection(anchor: Anchor, destination: Section) {
    if (!anchor.note) return;
    if (!centerNote && detached !== 'note' && !(showNote && detached === destination)) {
      onToggleNote(sourceId, true);
      setNoteTarget({ ...anchor });
    }
  }

  function handleToolbarComment() {
    if (!toolbar) return;
    onOpenRight();
    revealNoteSelection(toolbar.mode === 'edit' ? toolbar.annotation.anchor : toolbar.anchor, 'annotations');
    if (toolbar.mode === 'edit') {
      openAnnotation(toolbar.annotation.id);
      setToolbar(null);
      return;
    }
    const draft = toolbar;
    const id = crypto.randomUUID();
    setToolbar(null);
    window.getSelection()?.removeAllRanges();
    webLiveRef.current?.clearNativeSelection();
    void runAnnotationAction(async () => {
      const anchor = draft.resolveImage ? await draft.resolveImage() : draft.anchor;
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color: 'amber' });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
      openAnnotation(id);
    });
  }

  function handleToolbarAskAI() {
    if (!toolbar) return;
    onOpenRight();
    const draft = toolbar;
    setToolbar(null);
    revealNoteSelection(draft.mode === 'edit' ? draft.annotation.anchor : draft.anchor, 'questions');
    setSection('questions');
    setFocusComposerSeq(n => n + 1);
    if (draft.mode === 'create' && draft.resolveImage) {
      attach(draft.resolveImage);
    } else attach(draft.mode === 'edit' ? draft.annotation.anchor : draft.anchor);
  }

  function insertAnnotation(anchor: Anchor, comment: string) {
    if (busyCountRef.current) return;
    void perform(async () => {
      if (noteView.conflict) throw Error(L(locale,'请先在笔记中核对两个版本，再插入批注。','Review the conflicting note versions before inserting.'));
      if (!noteReady) throw Error(L(locale,'笔记尚未加载完成，请稍后重试。','The note is not ready. Try again shortly.'));
      // A saved note in the reader can use the Hub's one-shot write lease.
      if (!canEditNote && !(noteAccess.begin && noteView.status === 'saved'))
        throw Error(noteAccess.message || L(locale,'笔记暂不可编辑，请稍后重试。','The note is not editable yet. Try again shortly.'));
      await insertNoteAnnotation(noteEditor, anchor, comment, locale === 'en');
      setReviewingProposal(false);
      if (!centerNote) setSection('note');
      setNotice(L(locale, '已插入笔记', 'Inserted into note'));
    });
  }

  function collectMaterial(input: Record<string, unknown>, onSaved?: () => void) {
    void runAnnotationAction(async () => {
      await api(`${path}/organizer/materials`, token, input);
      setOrganizer(await api<ReadingOrganizer>(`${path}/organizer/basis`, token));
      onSaved?.();
      setNotice(L(locale, '已加入整理', 'Added to materials'));
    });
  }

  function collectToolbarMaterial() {
    if (!toolbar || toolbar.mode === 'edit') return;
    collectMaterial({ kind: 'selection', anchor: toolbar.anchor });
    setToolbar(null);
  }

  function handleToolbarDelete() {
    if (!toolbar || toolbar.mode !== 'edit') return;
    const targetId = toolbar.annotation.id;
    setToolbar(null);
    if (toolbar.removeDrawing) { toolbar.removeDrawing(); return; }
    void runAnnotationAction(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${targetId}`, token, undefined, 'DELETE');
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
    });
  }

  function flashReaderRange(range: Range) {
    range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: readerScrollBehavior() });
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
      citationCleanup.current?.();
      const highlight = new Highlight(range);
      CSS.highlights.set('pellucid-cite', highlight);
      const clear = () => {
        clearTimeout(timer);
        if (CSS.highlights.get('pellucid-cite') === highlight) CSS.highlights.delete('pellucid-cite');
        citationCleanup.current = undefined;
      };
      const timer = setTimeout(clear, 4200);
      citationCleanup.current = clear;
    }
  }

  function locateAnchor(anchor: Anchor) {
    if (anchor.note) {
      setReviewingProposal(false);
      if (!centerNote) { onOpenRight(); setSection('note'); }
      setNoteTarget({ ...anchor });
      return;
    }
    const chat = anchor.chat;
    if (chat) {
      const turn = reading?.turns.find(t => t.id === chat.turnId);
      const revision = turn?.revisions?.findIndex(r => chatVersion(r[chat.part]) === chat.version) ?? -1;
      if (!turn || (chatVersion(turn[chat.part]) !== chat.version && revision < 0)) {
        setNotice(L(locale, '原对话或回答版本已移除，摘录已保留', 'The original conversation or version was removed. The excerpt is saved.'));
        return;
      }
      const needsSwitch = ephemeralMode || turn.sessionId !== chatSessionId || chatVersion(turn[chat.part]) !== chat.version;
      if (needsSwitch && (chatBusy || pendingStream.current)) { setNotice(L(locale, '请在当前操作完成后定位对话', 'Finish the current operation to locate this passage')); return; }
      if (ephemeralMode || turn.sessionId !== chatSessionId) switchChatSession(turn.sessionId);
      setChatTarget({ ...anchor });
      setSection('questions');
      if (chatVersion(turn[chat.part]) !== chat.version) void perform(async () => {
        setReading((await api<{ reading: Reading }>(path + '/turns/' + turn.id + '/revision', token, { index: revision }, 'PUT')).reading);
      });
      return;
    }
    if (!showReader) onOpenSource(sourceId);
    if (noteTab && !standalone) onToggleNote(sourceId, false);
    if (reading?.source.kind === 'pdf') {
      if (anchor.page) {
        setPdfCiteFlash({ page: anchor.page, rects: anchor.rects, text: anchor.exact, seq: Date.now() });
      }
      return;
    }
    if (!inLiveWeb && isWeb && anchor.pageUrl && articleRef.current && reading?.source.url.split('#')[0] === anchor.pageUrl.split('#')[0]) {
      const range = locateInReader(anchor, articleRef.current);
      if (range) { flashReaderRange(range); return; }
    }
    if (inLiveWeb || (isWeb && desktopBridge && anchor.pageUrl)) {
      if (!inLiveWeb) {
        pendingWebLocateRef.current = { anchor };
        setWebLiveUrl(anchor.pageUrl || reading?.source.url || '');
        setWebViewMode('live');
      } else {
        webLiveRef.current?.locate({ anchor });
      }
      return;
    }
    setReaderMode('read');
    requestAnimationFrame(() => {
      if (!articleRef.current) return;
      const range = locateInReader(anchor, articleRef.current);
      if (!range) { setNotice(L(locale, '正文中未找到该段定位（可能已编辑）', 'Passage not found in document (it may have been edited)')); return; }
      flashReaderRange(range);
    });
  }

  const inserted=revealTarget && 'revision' in revealTarget ? revealTarget : undefined;
  useEffect(()=>{
    if (!active || !reading || !revealTarget || !('citation' in revealTarget)) return;
    locateCitation(revealTarget.citation);
    revealTarget.handled();
  },[active,reading,revealTarget]);

  function locateCitation(citation: Citation) {
    if (citation.sourceId && citation.sourceId !== sourceId) return;
    if (citation.anchor?.chat || citation.anchor?.note) { locateAnchor(citation.anchor); return; }
    if (citation.kind === 'web') return;
    if (!showReader) onOpenSource(sourceId);
    if (noteTab && !standalone) onToggleNote(sourceId, false);
    if (reading?.source.kind === 'pdf') {
      setPdfCiteFlash({
        page: citation.anchor?.page,
        rects: citation.anchor?.rects,
        text: citation.anchor?.exact || citation.text,
        seq: Date.now(),
      });
      return;
    }
    if (inLiveWeb || (isWeb && desktopBridge && citation.anchor?.pageUrl)) {
      if (!inLiveWeb) {
        pendingWebLocateRef.current = { anchor: citation.anchor, text: citation.text };
        setWebLiveUrl(citation.anchor?.pageUrl || reading?.source.url || '');
        setWebViewMode('live');
      } else {
        webLiveRef.current?.locate({ anchor: citation.anchor, text: citation.text });
      }
      return;
    }
    setReaderMode('read');
    requestAnimationFrame(() => {
      if (!articleRef.current) return;
      if (citation.anchor) {
        const exactRange = locateInReader(citation.anchor, articleRef.current);
        if (exactRange) { flashReaderRange(exactRange); return; }
      }
      const range = locateFuzzyTextInRoot(articleRef.current, citation.text || citation.anchor?.exact || '');
      if (range) { flashReaderRange(range); return; }
      setNotice(L(locale, '正文中未找到该段定位（可能原网页内容已变动）', 'Passage not found in document'));
    });
  }

  function handleSelectCitation(citation: Citation) {
    setEvidence(citation);
    locateCitation(citation);
  }

  function openCitationSource(citation: Citation) {
    const targetId = citation.sourceId;
    if (targetId && targetId !== sourceId) {
      void perform(async () => { await api(`/v1/sources/${targetId}`, token); onOpenSource(targetId); });
    } else if (citation.kind === 'web' && citation.url) {
      openExternalHref(citation.url);
    } else {
      locateCitation(citation);
    }
  }

  async function runAskStream(input: Question, signal: AbortSignal, snapshot?:NoteTarget) {
    setStreamStatus(input.generateImage ? L(locale,'正在生成图片…','Generating image…')
      : input.noteDraft ? L(locale,'正在起草笔记修改…','Drafting changes…') : '');
    setStreamSteps([]);
    const recordUsage=models.beginUsage();
    let deliveryKey: string | undefined;
    let showingStatus = false;
    let finished = false;
    const res = await hubRequest(`${path}/ask`, token, {
      method: 'POST', signal, headers: { ...(usageEnabled && { 'X-Pellucid-Cli-Usage': '1' }), ...(input.noteDraft && { 'X-Pellucid-Note-Draft': '1' }),
        ...(input.generateImage && { 'X-Pellucid-Generate-Image': '1' }) },
      body: JSON.stringify(usageEnabled ? { ...input, cliUsage: usageEnabled } : input),
    });
    await consumeSSE<AnswerEvent>(res, event => {
      signal.throwIfAborted();
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'status') {
        showingStatus = Boolean(event.text);
        setStreamStatus(event.text);
        if (event.text && event.text !== '正在结合检索结果生成回答…') {
          setStreamSteps(prev => (prev.at(-1) === event.text ? prev : [...prev, event.text].slice(-8)));
        }
      }
      if (event.type === 'usage') recordUsage(event.usage);
      if (event.type === 'thinking' || event.type === 'delta') {
        if (input.generateImage) return;
        if (showingStatus) { showingStatus = false; setStreamStatus(''); }
        chatPreview.append(event.type, event.text);
      }
      if (event.type === 'done') {
        recordUsage();
        setStreamStatus('');
        setStreamSteps([]);
        deliveryKey = event.deliveryKey;
        if (event.noteWriteDeferred) setNotice(L(locale,'回答已保存，未写入笔记。请核对后重试。','Answer saved. The note was unchanged. Review and retry.'));
        if (event.note) {
          const saved = event.note;
          noteEditor.load(saved);
          const current = noteEditor.getSnapshot();
          setReading(cur => cur && cur.source.id === sourceId && cur.noteRevision < saved.revision
            ? { ...cur, note: saved.body, noteRevision: saved.revision } : cur);
          if (current.conflict) {
            setNotice(L(locale, '本机草稿已保留，请在笔记中核对两个版本。', 'Local draft kept. Review both versions in the note.'));
          } else if (current.status === 'saved' && noteEditor.revision() === saved.revision && current.body === saved.body) {
            setNotice(L(locale, '已加入阅读笔记', 'Added to reading note'));
          } else {
            setNotice(L(locale, '笔记有其他修改，请核对追加结果。', 'The note has other edits. Check the appended text.'));
          }
        }
        const doneTurn = event.turn.createdAt
          ? event.turn
          : { ...event.turn, createdAt: new Date().toISOString() };
        const mode=input.noteDraft?.mode ?? (input.generateImage && generatedAsset(doneTurn.answer) ? 'append' : undefined);
        if (mode && snapshot) {
          const preview=reviewNote(snapshot,mode,{id:input.replaceTurnId ?? doneTurn.id,answer:doneTurn.answer,selection:input.selection});
          setSuggestion(preview && {...preview,requestId:input.id});
          if (!preview && input.noteDraft) setNotice(L(locale,'没有可应用的修改，笔记已保留。','No applicable changes. Your note is unchanged.'));
        }
        if (input.replaceTurnId) {
          const targetId = input.replaceTurnId;
          if (input.ephemeral) {
            setEphemeralTurns(cur => cur.map(t => {
              if (t.id !== targetId) return t;
              const prevRevs = t.revisions?.length
                ? t.revisions
                : [{ question: t.question, answer: t.answer, selection: t.selection, thinking: t.thinking, durationMs: t.durationMs, citations: t.citations, createdAt: t.createdAt }];
              const nextRev = {
                selection: doneTurn.selection,
                question: doneTurn.question,
                answer: doneTurn.answer,
                durationMs: doneTurn.durationMs,
                ...(doneTurn.thinking ? { thinking: doneTurn.thinking } : {}),
                citations: doneTurn.citations,
                createdAt: doneTurn.createdAt,
              };
              const nextRevisions = [...prevRevs, nextRev].slice(-20);
              return {
                ...doneTurn,
                id: targetId,
                revisions: nextRevisions,
                activeRevision: nextRevisions.length - 1,
              };
            }));
          } else {
            setReading(cur => cur && {
              ...cur,
              turns: cur.turns.map(t => (t.id === doneTurn.id ? doneTurn : t)),
            });
          }
        } else if (input.ephemeral) {
          const next = [...temporaryTurns.current.filter(t => t.id !== doneTurn.id), doneTurn];
          temporaryTurns.current = next;
          setEphemeralTurns(next);
        } else {
          setReading(cur => cur && { ...cur, turns: [...cur.turns.filter(t => t.id !== doneTurn.id), doneTurn] });
        }
        finished = true;
        return false;
      }
    });
    if (!finished) throw new Error(L(locale, '连接中断，请重试', 'Connection interrupted, please retry'));
    if (!input.ephemeral) {
      void onChatProjectsChanged();
      if (deliveryKey && !input.replaceTurnId
        && !signal.aborted
        && !reading?.turns.some(turn => turn.sessionId === input.sessionId)) {
        const { id, sessionId, model } = input;
        const metadata = { sessionId, model, automaticFor: id, deliveryKey };
        const kinds = reading?.turns.length ? ['conversation'] : ['conversation', 'project'];
        const title = (kind: string) => api(`${path}/chat-title`, token, { ...metadata, kind })
          .then(() => onChatProjectsChanged()).catch(() => {});
        if (isCliProtocol(activeProtocol)) {
          // Keep automatic titles out of the foreground and avoid spinning up two CLIs together.
          void (async () => {
            for (const kind of kinds) {
              if (signal.aborted) break;
              await title(kind);
            }
          })();
        } else kinds.forEach(title);
      }
    }
  }

  function restoreQuestion(item: QueuedQuestion) {
    if (!composerRef.current.question.trim() && !hasAttachments()) {
      composerRef.current = { question: item.input.question, selection: item.input.selection };
      setQuestion(item.input.question);
      setNoteChoice(item.noteChoice);
      setImageChoice(!!item.input.generateImage);
      setSelection(item.input.selection);
      return true;
    }
    updateQueue(items => [{ ...item, retry: true }, ...items]);
    return false;
  }

  const advanceQueue=useRef(false);
  // A lookup must not navigate back to a tab the user has left. Once a
  // preview starts it belongs to the destination and can finish in background.
  const pendingNoteCommand = useRef<AbortController>(undefined);
  useLayoutEffect(() => () => pendingNoteCommand.current?.abort(), [active, centerNote, sourceId]);
  useEffect(() => {
    if (streaming || !advanceQueue.current || pendingStream.current) return;
    advanceQueue.current=false;
    const next=queuedRef.current.find(entry=>!entry.retry);
    if (next) startQueuedQuestion(next);
  }, [streaming,queuedQuestions]);

  async function sendQuestionNow(item: QueuedQuestion, retryDraft?: NoteSuggestion['mode'], previous?:ChapterRetry) {
    if (pendingStream.current) return;
    if (item.input.replaceTurnId && item.input.replaceTurnId===suggestion?.turnId && editedReview(suggestion) &&
        !window.confirm(L(locale,'重新生成会替换手动编辑的笔记修改稿，继续吗？','Regenerate and replace your edited note draft?'))) return;
    let effectiveInput = item.input;
    const controller = new AbortController();
    pendingStream.current = controller;
    setChatError(null);
    setNotice('');
    chatPreview.finish();
    setStreaming(true);
    setReplacingTurnId(effectiveInput.replaceTurnId);
    setStreamStatus('');
    setStreamSteps([]);
    setPendingQuestion(effectiveInput.question);
    setPendingSelection(effectiveInput.selection);
    setError('');
    let ok = false;
    try {
      // A named-note preview already resolved its destination. A retry must
      // keep that revision and must never re-run the original creation command.
      if (effectiveInput.noteDraft) {
        const { revision } = effectiveInput.noteDraft;
        const snapshot = noteEditor.getSnapshot();
        if (!active || !centerNote || ephemeralMode || suggestion || acceptPending || adoptingProposal ||
          reviewingProposal || buildingCandidate || snapshot.status !== 'saved' || noteEditor.revision() !== revision)
          throw Error(L(locale, '请核对目标笔记的最新版本后重试。', 'Check the latest version of this note and try again.'));
        await runAskStream(effectiveInput, controller.signal, { revision, body:snapshot.body, name:currentNoteName });
        ok = true;
        return;
      }
      const command = desktopBridge && !effectiveInput.replaceTurnId && !effectiveInput.generateImage &&
        !effectiveInput.presentation && parseChatNoteCommand(effectiveInput.question);
      if (command) {
        if (!active) throw Error(L(locale, '请回到发起操作的标签页重试。', 'Return to the original tab and try again.'));
        if (effectiveInput.selection) throw Error(L(locale, '请先移除选文和图片，再操作其他笔记。', 'Remove attachments before working with another note.'));
        pendingNoteCommand.current = controller;
        const result = await runChatNoteCommand(command, { token, locale, ephemeral:!!effectiveInput.ephemeral, signal:controller.signal });
        controller.signal.throwIfAborted();
        const { model, reasoningEffort } = effectiveInput;
        const created = command.kind === 'create';
        onOpenSource(result.reading.source.id, { ...result, model, reasoningEffort, created });
        if (created) onChanged();
        ok = true;
        return;
      }
      const plan=desktopBridge ? planNote(effectiveInput,!note.trim(),item.noteChoice,retryDraft) : undefined;
      if ((plan || (effectiveInput.generateImage && centerNote)) && suggestion &&
          (!suggestion.turnId || suggestion.turnId!==effectiveInput.replaceTurnId))
        throw Error(L(locale,'请先核对或放弃上一次笔记修改。','Review or discard the previous note changes first.'));
      if (effectiveInput.generateImage) {
        const saved=centerNote ? await noteEditor.save() : undefined;
        controller.signal.throwIfAborted();
        await runAskStream(effectiveInput,controller.signal,saved && {...saved,name:currentNoteName});
        ok=true;
        return;
      }
      if (item.noteChoice===false && requestsNoteAddition(effectiveInput.question)) effectiveInput={...effectiveInput,includeNotes:false};
      const mayAppend=(effectiveInput.mode ?? 'qa')==='qa' && !effectiveInput.ephemeral && !effectiveInput.replaceTurnId &&
        effectiveInput.includeNotes!==false && !effectiveInput.excludeCitationIds?.length && requestsNoteAddition(effectiveInput.question);
      const saved=effectiveInput.noteContext || plan || mayAppend ? await noteEditor.save() : undefined;
      controller.signal.throwIfAborted();
      const target=saved && {...saved,name:currentNoteName,title:plan?.title};
      if (target && plan) {
        setReviewingProposal(false);
        effectiveInput=draftQuestion(effectiveInput,plan.mode,target.revision,standalone);
        if (plan.titleOnly) {
          const preview=reviewNote(target,plan.mode);
          if (preview) setSuggestion({...preview,requestId:effectiveInput.id});
          else setNotice(L(locale,'笔记已使用这个标题','This note already has that title'));
          ok=true;
          return;
        }
      }
      if (effectiveInput.ephemeral) {
        effectiveInput = { ...effectiveInput, temporaryHistory: temporaryHistory(temporaryTurns.current, effectiveInput.replaceTurnId) };
      }
      if (isWeb && reading && (!effectiveInput.noteContext || plan) && !selectionOnly(effectiveInput) &&
          effectiveInput.includeDocument !== false && !effectiveInput.livePage && !effectiveInput.selection?.note) {
        const page = await chatPageContext(effectiveInput.selection, reading.source.url, item.liveUrl, webLiveRef.current);
        if (!page) throw Error(L(locale, '无法读取提问时的网页，请回到原页后重试', 'Return to the original page and try again.'));
        effectiveInput = { ...effectiveInput, ...page };
      }
      if (previous) {
        if (effectiveInput.noteDraft?.mode!=='replace' || effectiveInput.noteDraft.revision!==previous.revision)
          throw Error(L(locale,'笔记已更改，请重新发送。','The note changed. Send the request again.'));
        if (!canUseChapterPage(previous,effectiveInput.livePage?.url))
          throw Error(L(locale,'请在原网站打开对应章节。','Open the chapter on the original website.'));
        effectiveInput.noteDraft={...effectiveInput.noteDraft,pages:previous.pages};
      }
      controller.signal.throwIfAborted();
      await runAskStream(effectiveInput, controller.signal, target);
      ok = true;
    } catch (err) {
      const returnedToComposer = item.input.replaceTurnId ? false : restoreQuestion(item);
      if (controller.signal.aborted && returnedToComposer) setFocusComposerSeq(n => n + 1);
      if (!controller.signal.aborted) {
        const chapters=returnedToComposer && err instanceof MissingChaptersError
          ? chapterRetry(effectiveInput,err.chapters,previous) : undefined;
        if (chapters && chapters===previous)
          setNotice(L(locale,'当前页没有所需的章节正文。','The requested chapter text was not found on this page.'));
        setChatError({
          message: err instanceof Error ? err.message : L(locale, '请求失败，请重试', 'Request failed, please retry'),
          retryItem: returnedToComposer ? item : undefined,
          chapters,
        });
      }
    } finally {
      pendingStream.current = null;
      setStreaming(false);
      setReplacingTurnId(undefined);
      setStreamStatus('');
      setStreamSteps([]);
      setPendingQuestion(undefined);
      setPendingSelection(undefined);
      chatPreview.finish(!ok && !controller.signal.aborted);
      // Keep subsequent questions in their original queue. Automatically
      // sending one here could navigate again or discard the review prompt.
      advanceQueue.current=ok && pendingNoteCommand.current !== controller && !effectiveInput.noteDraft;
      pendingNoteCommand.current = undefined;
    }
  }

  // Resolve the session and edit state in the destination workspace. Keep its
  // composer, pending edits and previous suggestions intact.
  const openChatNote = useEffectEvent(({ reading: target, draft, created, model, reasoningEffort }: ChatNoteTarget) => {
    if (created) setNotice(L(locale, '已新建笔记', 'Note created'));
    else if (!draft) setNotice(L(locale, '已打开笔记', 'Note opened'));
    if (!draft) return;
    if (ephemeralMode || chatBusy || pendingStream.current || attaching ||
      buildingCandidate || adoptingProposal || reviewingProposal || acceptPending || suggestion) {
      setError(L(locale, '请先结束目标笔记中的当前操作或临时对话，再重试。', 'Finish the current task or leave temporary chat in this note, then retry.'));
      return;
    }
    const snapshot = noteEditor.getSnapshot();
    if (snapshot.status !== 'saved' || noteEditor.revision() !== draft.revision || snapshot.body !== (target.note ?? '')) {
      setError(L(locale, '目标笔记有其他修改，请核对后重试。', 'The target note has other edits. Review them and try again.'));
      return;
    }
    void sendQuestionNow({input:{
      id:crypto.randomUUID(), question:draft.question, mode:'qa', model, reasoningEffort, sessionId:chatSessionId,
      noteDraft:{mode:draft.mode, revision:draft.revision}, noteContext:true, includeNotes:true,
      includeHistory:false, includeDocument:false, includeLibrary:false, webSearch:false,
    }});
  });
  const handledChatNote = useRef<() => void>(undefined);
  useEffect(() => {
    if (!active || !centerNote || !reading || noteView.status === 'loading' || !revealTarget ||
      !('chatNote' in revealTarget) || revealTarget.handled === handledChatNote.current) return;
    handledChatNote.current = revealTarget.handled;
    revealTarget.handled();
    openChatNote(revealTarget.chatNote);
  }, [active, centerNote, reading, noteView.status, revealTarget]);

  function saveChatComposer(): ChatComposerDraft {
    const draft = composerRef.current;
    return { ...draft, imageChoice, noteChoice, queue: queuedRef.current, review: suggestion,
      chapterError: chatError?.chapters ? chatError : undefined };
  }

  function loadChatComposer(next?: ChatComposerDraft) {
    composerRef.current = { question: next?.question ?? '', selection: next?.selection };
    setImageChoice(next?.imageChoice);
    setNoteChoice(next?.noteChoice);
    setQuestion(composerRef.current.question);
    setSelection(composerRef.current.selection);
    updateQueue(() => next?.queue ?? []);
    setDistillCard(undefined);
    setEvidence(undefined);
    setSuggestion(next?.review);
    setChatError(next?.chapterError ?? null);
    chatPreview.finish();
    setFocusComposerSeq(n => n + 1);
  }

  // Only inactive sessions have an in-memory snapshot. Never replay a
  // discarded review or a previously supplied web page on the next visit.
  function restoreChatComposer(id?: string) {
    loadChatComposer(chatDrafts.current.get(id));
    chatDrafts.current.delete(id);
  }

  function switchChatSession(nextId?: string) {
    if (pendingStream.current || acceptPending) return;
    chatNavigation.current = openSectionHint;
    localStorage.setItem(chatPreferenceKey, nextId ?? '');
    if (nextId === chatSessionId && !ephemeralMode) return;
    if (ephemeralMode) {
      temporaryDraft.current = saveChatComposer();
      setEphemeralMode(false);
    } else {
      chatDrafts.current.set(chatSessionId, saveChatComposer());
    }
    restoreChatComposer(nextId);
    setChatSessionId(nextId);
  }

  function toggleTemporaryChat() {
    if (pendingStream.current || acceptPending || queuedRef.current.length) return;
    if (ephemeralMode) {
      const saved=chatDrafts.current.get(chatSessionId);
      const unsent=(question.trim() && question!==saved?.question) || (selection && selection!==saved?.selection);
      if ((unsent || suggestion || chatError?.chapters) && !window.confirm(L(locale,'退出临时对话将丢弃未发送的内容和笔记修改稿，继续吗？',
        'Leave temporary chat and discard unsent content and pending note changes?'))) return;
    }
    chatNavigation.current = openSectionHint;
    if (ephemeralMode) {
      setEphemeralTurns([]);
      temporaryDraft.current = undefined;
      restoreChatComposer(chatSessionId);
    } else {
      chatDrafts.current.set(chatSessionId, saveChatComposer());
      const draft = temporaryDraft.current;
      temporaryDraft.current = undefined;
      const current = composerRef.current;
      loadChatComposer(draft ?? (chatError?.chapters ? undefined : { ...current, imageChoice, noteChoice, queue: [] }));
    }
    setEphemeralMode(!ephemeralMode);
  }

  const turns = reading?.turns;
  const sessionIds = reading?.chatSessionIds;
  // A refresh must not move a draft or a queued question into a different chat.
  const canRestoreChat = active && !ephemeralMode && !chatBusy && !attaching && !question && !selection && !queuedQuestions.length &&
    !suggestion && !acceptPending && !chatError?.chapters;
  useLayoutEffect(() => {
    if (!canRestoreChat || !turns) return;
    const saved = localStorage.getItem(chatPreferenceKey);
    const id = preferredChatSession({ turns, chatSessionIds: sessionIds }, saved);
    if (id!==chatSessionId) {
      restoreChatComposer(id);
      setChatSessionId(id);
    }
    if (id && id !== saved) localStorage.setItem(chatPreferenceKey, id);
  }, [canRestoreChat, turns, sessionIds, chatPreferenceKey, chatSessionId]);

  const finishNavigation = useEffectEvent((hint: OpenSection, fresh?: Reading | null, error?: string) => {
    if (hint !== openSectionHint || chatNavigation.current === hint || pendingStream.current) return;
    if (fresh === null) {
      chatNavigation.current = hint;
      setError(error || L(locale, '找不到此会话，请重新打开历史会话', 'Conversation unavailable. Reopen history and try again.'));
      void onChatProjectsChanged();
      return;
    }
    if (fresh) setReading(current => current && withChatHistory(current, fresh));
    switchChatSession(hint.conversation?.id);
  });
  const targetTime = openSectionHint?.conversation &&
    chatProject?.conversations.find(item => item.id === openSectionHint.conversation?.id)?.updatedAt;
  useEffect(() => {
    if (!active || !turns || chatBusy || acceptPending || !openSectionHint?.conversation || chatNavigation.current === openSectionHint) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readChatTarget({ turns, chatSessionIds: sessionIds }, openSectionHint.conversation.id, targetTime,
      async () => (await readHub<{ reading: Reading }>(path, token, signal)).reading,
    ).then(fresh => {
      if (!signal.aborted) finishNavigation(openSectionHint, fresh);
    }, error => {
      if (!signal.aborted) finishNavigation(openSectionHint, null, error instanceof Error ? error.message : String(error));
    });
    return () => controller.abort();
  }, [active, turns, sessionIds, chatBusy, acceptPending, openSectionHint, targetTime, path, token]);

  useEffect(() => {
    if (!chatRemoval || lastChatRemoval.current === chatRemoval || acceptPending || streaming) return;
    lastChatRemoval.current = chatRemoval;
    const { sessionId, reading: current } = chatRemoval;
    if (sessionId === chatSessionId) {
      if (ephemeralMode) {
        const nextId = current.chatSessionIds?.[0];
        setChatSessionId(nextId);
        localStorage.setItem(chatPreferenceKey, nextId ?? '');
      } else if (sessionId === undefined && !current.chatSessionIds?.length) loadChatComposer(undefined);
      else switchChatSession(current.chatSessionIds?.[0]);
    }
    chatDrafts.current.delete(sessionId);
    setReading(previous => previous && withChatHistory(previous, current));
  }, [chatRemoval, chatSessionId, ephemeralMode, acceptPending, streaming]);

  function createChatSession() {
    if (chatBusy || pendingStream.current || ephemeralMode || acceptPending) return;
    void perform(async () => {
      const { sessionId } = await api<{ sessionId: string }>(`${path}/chat-sessions`, token, {});
      setReading(cur => cur && { ...cur, chatSessionIds: [sessionId, ...(cur.chatSessionIds ?? [])] });
      switchChatSession(sessionId);
      void onChatProjectsChanged();
    });
  }

  function startQueuedQuestion(item: QueuedQuestion) {
    if (pendingStream.current) return;
    updateQueue(items => items.filter(entry => entry.input.id !== item.input.id));
    void sendQuestionNow(item);
  }

  const activeProtocol = hubStatus.aiProtocol;

  const modelOptions = { model: requestModel || undefined, reasoningEffort: requestEffort };
  const chatOptions = chatRequestOptions(chatSessionId, ephemeralMode, modelOptions);
  const aiOptions = ai ? { path, token, locale, ...modelOptions } : undefined;
  const canGenerate = !!desktopBridge && !!ai && activeProtocol === 'codex-cli';
  const wantsImage=(text:string)=>canGenerate && !selection && (imageChoice ?? imageIntent(text));
  useEffect(()=>{if (!canGenerate || selection) setImageChoice(undefined);},[canGenerate,selection]);
  function startImage(description:string) {
    if (selection) { setError(L(locale,'请先移除提问中的附件','Remove the current attachment first')); return; }
    if (!question.trim() && description) setQuestion(description);
    setImageChoice(true);
    onOpenRight();
    setSection('questions');
    setFocusComposerSeq(n=>n+1);
  }

  function targetsNote(text:string, anchor?:ChatSelection|null) {
    if (standalone) return true;
    const items = attachments(anchor);
    if (items.some(item => !item.note && !item.chat && !item.imageAsset)) return false;
    return (centerNote || items.some(item => item.note)) && !/(?:根据|对照|结合|查阅|参考|查看|回到|检索|引用|阅读)(?:这篇)?(?:原文|论文|文章)|原文(?:中|里|是|怎么|如何)|\b(?:refer to|according to|check|compare with|cite) (?:the )?(?:original|article|paper)\b/i.test(text);
  }

  function chatItem(input: Question): QueuedQuestion {
    return { input, liveUrl: inLiveWeb ? webLiveRef.current?.currentUrl() : undefined };
  }

  const retryItem=!attaching && chatError?.retryItem && chatError.retryItem.noteChoice===noteChoice &&
    matchesRetryDraft(chatError.retryItem.input,composerRef.current,wantsImage(question)) ? chatError.retryItem : undefined;
  const chapters=retryItem && inLiveWeb && !suggestion ? chatError?.chapters : undefined;
  function retryQuestion() {
    if (!retryItem || pendingStream.current) return;
    const liveUrl=chapters ? webLiveRef.current?.currentUrl() : retryItem.liveUrl;
    if (chapters && !canUseChapterPage(chapters,liveUrl)) {
      setNotice(L(locale,'请在原网站打开对应章节。','Open the chapter on the original website.'));
      return;
    }
    composerRef.current={question:'',selection:undefined};
    setQuestion('');
    setNoteChoice(undefined);
    setImageChoice(undefined);
    setSelection(undefined);
    void sendQuestionNow({...retryItem,liveUrl},undefined,chapters);
  }

  function submitQuestion(text: string) {
    if (attaching) return;
    const clean = text.trim() || imageQuestion(selection, locale === 'en');
    if (!clean ||  (busy && !streaming)) return;
    if (chapters && clean===retryItem?.input.question) return retryQuestion();
    if (!ephemeralMode) localStorage.setItem(chatPreferenceKey, chatSessionId ?? '');
    const input: Question = {
      id: crypto.randomUUID(), question: clean, selection, mode: 'qa', noteContext:targetsNote(clean,selection),
      ...(wantsImage(clean) && {generateImage:true}),
      ...chatOptions,
    };
    const item = { ...chatItem(input), noteChoice };
    composerRef.current = { question: '', selection: undefined };
    setQuestion('');
    setNoteChoice(undefined);
    setImageChoice(undefined);
    setSelection(undefined);
    if (pendingStream.current) updateQueue(items => [...items, item]);
    else void sendQuestionNow(item);
  }

  function buildAskInput(questionText: string, turn: Turn): Question {
    return {
      id: crypto.randomUUID(),
      question: questionText,
      mode: 'qa', noteContext:targetsNote(questionText,turn.selection),
      ...chatOptions,
      ...(canGenerate && !turn.selection && (generatedAsset(turn.answer) && questionText===turn.question || imageIntent(questionText)) && {generateImage:true}),
      replaceTurnId: turn.id,
      selection: turn.selection ?? undefined,
    };
  }

  async function editTurn(turn: Turn, nextQuestion: string) {
    const clean = nextQuestion.trim();
    if (!clean || chatBusy || pendingStream.current) return;
    void sendQuestionNow(chatItem(buildAskInput(clean, turn)));
  }

  async function regenerateTurn(turn: Turn, presentation?: Question['presentation']) {
    if (chatBusy || pendingStream.current) return;
    const retryDraft = suggestion?.turnId===turn.id && !generatedAsset(turn.answer) ? suggestion.mode : undefined;
    void sendQuestionNow(chatItem({ ...buildAskInput(turn.question, turn), presentation, ...(presentation && {generateImage:undefined}),
      ...(presentation === 'scene' ? { sceneSource: sceneSource(turn.answer, ephemeralMode) } : {}) }), retryDraft);
  }

  async function switchTurnRevision(turnId: string, index: number) {
    if (chatBusy || pendingStream.current) return;
    if (ephemeralMode) {
      setEphemeralTurns(cur => cur.map(t => {
        if (t.id !== turnId || !t.revisions || index < 0 || index >= t.revisions.length) return t;
        const rev = t.revisions[index]!;
        return {
          ...t,
          question: rev.question,
          selection: rev.selection,
          answer: rev.answer,
          thinking: rev.thinking,
          durationMs: rev.durationMs,
          citations: rev.citations,
          createdAt: rev.createdAt ?? t.createdAt,
          activeRevision: index,
        };
      }));
      return;
    }
    await perform(async () => {
      setReading((await api<{ reading: Reading }>(`${path}/turns/${turnId}/revision`, token, { index }, 'PUT')).reading);
      onChanged();
    });
  }

  function runDistill() {
    if (pendingStream.current) return;
    const input: Question = {
      id: crypto.randomUUID(),
      question: '请将当前多轮追问对话压缩提炼为一张结构清晰、可直接归档的 Q&A 知识卡片',
      mode: 'distill',
      ...modelOptions,
      ...(chatSessionId ? { sessionId: chatSessionId } : {}),
    };
    setError('');
    setNotice('');
    void (async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      let finished: { text: string; provenance: CardProvenance } | undefined;
      setDistillPartial('');
      try {
        const context = await api<ContextPreview>(path + '/context', token, input);
        const res = await hubRequest(`${path}/synthesize`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...input, contextHash: context.hash }),
        });
        await consumeSSE<SynthesizeEvent>(res, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') setDistillPartial(current => (current ?? '') + event.text);
          if (event.type === 'done' && event.provenance) finished = { text: event.note, provenance: event.provenance };
        });
        if (controller.signal.aborted) return;
        if (!finished) throw new Error(L(locale, '提炼中断，请重试', 'Distillation interrupted, please retry'));
        // Auto-persist distilled knowledge card immediately so it survives reloads/switching docs
        const saved = await api<{ reading: Reading }>(`${path}/knowledge-cards`, token, finished);
        setReading(saved.reading);
        setDistillCard(finished);
        onChanged();
        setNotice(L(locale, '知识卡已自动收录至「收录」', 'Knowledge Card saved to Saved tab'));
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed'));
      } finally {
        pendingStream.current = null;
        setDistillPartial(undefined);
      }
    })();
  }

  async function saveOrganizerPurpose() {
    if (!organizer || organizer.purpose === purpose) return;
    await api(`${path}/organizer/purpose`, token, { purpose }, 'PUT');
    setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
  }

  async function applyUpdate(proposal: NonNullable<ReadingOrganizer['proposal']>, selected?: string[]) {
    await noteEditor.save();
    const saved = await acceptNoteUpdate(path, token, proposal, api, selected);
    noteEditor.load(saved);
    setReading(value => value && { ...value, note: saved.body, noteRevision: saved.revision });
    setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
    setReviewingProposal(false);
  }

  async function generateNote(background?: ReadingOrganizer, wholePdf = false) {
    if (noteGeneration.current || !reading || !organizer) return;
    const controller = new AbortController();
    noteGeneration.current = controller;
    setBuildingCandidate(true);
    setNoteProgress('');
    if (!background) setError('');
    try {
      if (!background) await saveOrganizerPurpose();
      const base = background ? { body: note, revision: noteEditor.revision()! } : await noteEditor.save();
      const snap = inLiveWeb ? await webLiveRef.current?.extractPage() : undefined;
      if (background && (document.hidden || noteEditor.getSnapshot().status !== 'saved' || noteEditor.revision() !== base.revision)) return;
      const input: Question = {
        id: crypto.randomUUID(), mode: 'synthesize', question: purpose.trim() || L(locale, '整理这篇文章的阅读笔记', 'Write my reading note in English'),
        ...modelOptions,
        organizer: { materialIds: [], baseRevision: base.revision, readingNote: true, locale, autoBasisKey: background?.basisKey, ...(wholePdf ? { wholePdf: true } : {}) },
        ...(snap?.text.trim() ? { livePage: { url: snap.url, title: snap.title, text: snap.text.slice(0, 120_000) } } : {}),
      };
      const update = await generateReadingNote(path, token, input, controller.signal, api, hubRequest, consumeSSE, setNoteProgress);
      if (!background && !base.body && !noteEditor.getSnapshot().body && update.changes?.length) {
        await applyUpdate(update);
      } else if (!update.changes?.length) {
        if (!background) await api(path + '/organizer/proposal/' + update.id, token, undefined, 'DELETE');
        setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
        if (!background) setNotice(L(locale, '没有可更新的章节，已保留现有笔记', 'No changes to apply'));
      } else {
        setOrganizer(value => value && { ...value, proposal: update });
        if (!background && !draftEditor.current?.contains(document.activeElement)) setReviewingProposal(true);
      }
      return true;
    } catch (err) {
      if (!controller.signal.aborted && !background) setError(err instanceof Error ? err.message : '笔记生成失败');
      if (background) setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token).catch(() => background));
    } finally {
      noteGeneration.current = null;
      setBuildingCandidate(false);
      setNoteProgress('');
    }
  }
  useAutoNote({
    sourceId, basis: organizer,
    enabled: active && canRefresh && !standalone && !ephemeralMode && !!ai && canEditNote && !question.trim()
      && !renamingNote && !suggestion && purpose === organizer?.purpose,
    refresh: () => api<ReadingOrganizer>(path + '/organizer/basis', token),
    receive: setOrganizer,
    prepare: fresh => void generateNote(fresh),
  });

  function adoptProposal(proposal: NonNullable<ReadingOrganizer['proposal']>) {
    void perform(async () => {
      setAdoptingProposal(true);
      try { await applyUpdate(proposal, proposal.changes?.filter(c => !omittedSections.has(c.heading)).map(c => c.heading)); }
      finally { setAdoptingProposal(false); }
    });
  }

  async function handleSaveLiveSnapshot(snap: LivePageSnapshot) {
    if (!reading) return;
    setSavingSnapshot(true);
    try {
      await perform(async () => {
        const { source } = await api<{ source: Source }>('/v1/web/import', token, {
          url: snap.url,
          mode: 'archive',
          cacheImages: true,
          title: snap.title || reading.source.title,
          markdown: snap.markdown,
        });
        if (source.id === reading.source.id) {
          await load();
          onChanged();
          setNotice(L(locale, '已将当前网页及图片保存到本地离线归档，可随时切换「离线」查看', 'Saved current page & images offline — switch to Offline anytime'));
        } else {
          onChanged();
          setNotice(L(locale, `已将章节「${source.title}」另存为本地离线归档`, `Saved chapter "${source.title}" as a local offline archive`));
        }
      });
    } finally {
      setSavingSnapshot(false);
    }
  }

  async function restoreOfflineText() {
    if (!savedWebVersion || !reading || savingSnapshot) return;
    setSavingSnapshot(true);
    try {
      await perform(async () => {
        const { markdown: saved } = await api<{ markdown: string }>(`${path}/archive?version=${savedWebVersion}`, token);
        await api(`${path}/archive`, token, { markdown: saved, baseVersion: reading.source.versionId }, 'PUT');
        await load();
        setWebViewMode('archive');
        onChanged();
      });
    } finally { setSavingSnapshot(false); }
  }

  const openExternalHref = useCallback((href: string) => {
    if (desktopBridge?.openExternal) void desktopBridge.openExternal(href);
    else window.open(href, '_blank', 'noopener,noreferrer');
  }, []);

  const openNoteLink=useCallback((href:string)=>{
    const key=sourceLinkId(href);
    if (!key) return openExternalHref(href);
    if (!library?.follow(key)) setError(L(locale,'原文不在当前资料库中，请检查回收站或同步状态。','Source unavailable. Check Trash or sync status.'));
  },[library,locale,openExternalHref]);

  const handleOpenMarkdownLink = useCallback((href: string) => {
    if (isWeb && desktopBridge && !/\.(png|jpe?g|gif|webp|svg|bmp|avif)(?:[?#].*)?$/i.test(href)) {
      setWebLiveUrl(href);
      setWebViewMode('live');
      if (inLiveWeb) webLiveRef.current?.navigate(href);
      return;
    }
    openExternalHref(href);
  }, [inLiveWeb, isWeb, openExternalHref]);

  const visibleTurns = useMemo(
    () => visibleChatTurns(reading?.turns, chatSessionId, ephemeralMode ? ephemeralTurns : undefined),
    [ephemeralMode, ephemeralTurns, reading?.turns, chatSessionId],
  );

  const chatPassageActions = {
    open: openAnnotation,
    change: (change: Parameters<typeof saveChatAnnotation>[3]) => void runAnnotationAction(async () => {
      const { annotations } = await saveChatAnnotation(api, path, token, change);
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
      if (change.action === 'create' && change.openComment) openAnnotation(change.id);
    }),
    ask: (anchor: Anchor) => { attach(anchor); setFocusComposerSeq(n => n + 1); },
    insert: (text: string, part: 'question' | 'answer') => void perform(async () => {
      if (excerptRequest.current || !text.trim()) return;
      const controller = new AbortController();
      excerptRequest.current = controller;
      try {
        if (ai && part === 'answer') setNotice(L(locale, '正在整理选段…', 'Refining excerpt…'));
        const passage = ai && part === 'answer' ? await refineChatExcerpt(path, token, text, locale, controller.signal, hubRequest, consumeSSE) : text;
        controller.signal.throwIfAborted();
        await appendNoteText(noteEditor, part === 'answer' ? cleanGeneratedNote(passage) : passage);
        setNotice(L(locale, '选段已加入笔记', 'Excerpt added to note'));
      } finally { excerptRequest.current = null; }
      setSection('note'); setReviewingProposal(false);
    }),
  };
  const chatPassagesActionRef = useRef(chatPassageActions);
  chatPassagesActionRef.current = chatPassageActions;

  const canChangeChatPassage = !ephemeralMode && !busy;
  const canAskChatPassage = Boolean(ai && !busy);
  const canInsertChatPassage = Boolean(!busy && canEditNote && !noteView.conflict);
  const insertInsight = (markdown:string) => void perform(async () => {
    if (!canEditNote) throw Error(L(locale, '笔记暂不可编辑', 'Draft is currently read-only'));
    await appendNoteText(noteEditor, cleanGeneratedNote(markdown));
    setReviewingProposal(false);
    setSection('note');
    setNotice(L(locale, '已插入到手写笔记', 'Inserted into Draft'));
  });
  const chatPassagesValue = useMemo(() => ({
    locale,
    annotations: reading?.annotations ?? [],
    target: chatTarget,
    open: (id: string) => chatPassagesActionRef.current.open(id),
    change: canChangeChatPassage ? (change: Parameters<typeof saveChatAnnotation>[3]) => chatPassagesActionRef.current.change(change) : undefined,
    ask: canAskChatPassage ? (anchor: Anchor) => chatPassagesActionRef.current.ask(anchor) : undefined,
    refine: !!ai,
    insert: canInsertChatPassage ? (text: string, part: 'question' | 'answer') => chatPassagesActionRef.current.insert(text, part) : undefined,
  }), [locale, reading?.annotations, chatTarget, canChangeChatPassage, canAskChatPassage, ai, canInsertChatPassage]);

  const isLocalFile = Boolean(reading?.source.kind === 'markdown' && reading.source.url.startsWith('file://'));
  const notifyLibraryChanged = useEffectEvent(() => onChanged());
  const handlePdfDrawingsSaved = useCallback((annotations: Annotation[]) => {
    setReading(cur => cur && { ...cur, annotations });
    notifyLibraryChanged();
  }, []);
  const handleDocumentAskImage = useCallback((img: DraggedImagePayload) => {
    void attachImageToChat(img);
  }, [attachImageToChat]);
  const recordPdfTitle = useCallback(async (title: string) => {
    const result = await api<{ source: Source; changed: boolean }>(`${path}/pdf-title`, token, { title, automatic: autoSourceTitle }, 'PUT');
    if (result.changed) {
      setReading(current => current && { ...current, source: { ...current.source, title: result.source.title, pdfMetadataTitle: title } });
      notifyLibraryChanged();
    }
  }, [autoSourceTitle, path, token]);
  function removeReadingNote() {
    if (standalone || !reading || !canPublishDraft) return;
    void perform(async () => {
      if (noteEditor.getSnapshot().body !== note) throw Error(L(locale, '笔记已变更，请重新确认', 'The note changed. Please confirm again.'));
      const revision = await noteEditor.publicationRevision();
      const { note: cleared } = await api<NoteSaveResult>(path + '/note', token, { revision }, 'DELETE');
      noteEditor.load(cleared);
      setReading(value => value && { ...value, note: '', noteRevision: cleared.revision });
      setOrganizer(undefined);
      setReviewingProposal(false);
      setMaterialsExpanded(false);
      onRemoveNote(sourceId);
      onOpenRight();
      setSection('note');
      notifyLibraryChanged();
      onChanged();
    });
  }
  const basisPanel = reading && !standalone && (
            <section className="organizer-materials" aria-label={L(locale, '查看依据', 'Sources')}>
              <header className="organizer-header">
                <h2><button type="button" className="ghost organizer-material-toggle" aria-expanded={materialsExpanded}
                  aria-controls={`organizer-materials-${sourceId}`}
                  onClick={() => setMaterialsExpanded(v => !v)}>
                  {materialsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {L(locale, '笔记依据', 'Note sources')}
                </button></h2>
                {buildingCandidate ? <button className="tool-btn" onClick={() => noteGeneration.current?.abort()}>{L(locale, '取消整理', 'Cancel')}</button>
                  : <button type="button" className="tool-btn" disabled={busy || !canEditNote || !organizer || !!noteView.conflict}
                      onClick={() => ai ? void generateNote() : onOpenSettings()}>{!ai ? L(locale, '设置模型', 'Set up model') : note.trim() ? L(locale, '更新笔记', 'Update note') : L(locale, '生成阅读笔记', 'Generate reading note')}</button>}
              </header>
              {buildingCandidate && <p className="organizer-progress" role="status">
                {noteProgress || L(locale, '正在整理笔记…', 'Preparing the note…')}
              </p>}
              <div id={`organizer-materials-${sourceId}`} className="organizer-material-body" hidden={!materialsExpanded}>
                <div className="organizer-material-scroll" tabIndex={0} role="region" aria-label={L(locale, '笔记依据', 'Note sources')}>
                    <AutoNoteSettings id={`auto-note-${sourceId}`} basis={organizer} busy={busy} en={locale === 'en'}
                      change={autoPrepare => saveNotePreferences({ autoPrepare })} />
                    <label className="organizer-field">
                      <span>{L(locale, '阅读目的', 'Reading goal')}</span>
                      <textarea rows={1} maxLength={1_000} value={purpose} disabled={busy || !organizer} onChange={event => setPurpose(event.target.value)}
                        placeholder={L(locale, '希望留下什么？', 'What do you want to keep?')}
                        onBlur={() => { if (!busy) void saveOrganizerPurpose().catch(err => setError(err instanceof Error ? err.message : '保存阅读目的失败')); }} />
                    </label>
                    {isPdf && pdfIndex && (pdfIndex.totalPages >= 40 || pdfIndex.textChars > 12_000) && pdfIndex.textPages > 0 &&
                      <button type="button" className="tool-btn organizer-whole-pdf"
                        disabled={pdfIndex.indexedPages !== pdfIndex.totalPages || busy || buildingCandidate || !organizer || !canEditNote || !!noteView.conflict}
                        title={L(locale, '按章节整理全文，耗时取决于页数和模型', 'Summarizes the full PDF by section. Time depends on its length and the model.')}
                        onClick={() => ai ? void generateNote(undefined, true) : onOpenSettings()}>
                        {L(locale, '整理整份 PDF', 'Summarize full PDF')}
                      </button>}
                  </div>
              </div>
            </section>
  );

  // Keep visited views mounted for scroll and undo, but never mount two editors.
  const noteRenderers:NoteUpdateRenderers={
    renderMath: (expr, display) => <MathBlock expr={expr} display={display} />,
    renderImage: (src, alt) => {
      const assetMatch = src.match(/^assets\/([a-f0-9]{64}\.(?:png|jpg|webp))$/);
      if (assetMatch && token) return <AssetImage asset={assetMatch[1]!} token={token} alt={alt} locale={locale} />;
      return <span className="muted">[{alt || src}]</span>;
    },
    renderCitation: () => null,
    onOpenLink: openExternalHref,
  };
  const chatReview=suggestion && <ChatNoteReviewBar key={suggestion.requestId} review={suggestion}
    locale={locale} renderers={noteRenderers} stale={staleSuggestion} busy={acceptPending}
    blocked={adoptingProposal || streaming || noteAccess.starting || !active}
    onKeep={edited=>setSuggestion(cur=>cur && cur===suggestion ? {...cur,edited} : cur)}
    onDismiss={()=>{
      if (!editedReview(suggestion) || window.confirm(L(locale,'放弃手动编辑的修改稿？未保存的修改将丢失。',
        'Discard your edited draft? Unsaved changes will be lost.'))) setSuggestion(undefined);
    }} onApply={applyChatReview}/>;
  const noteAction=chatReview || (chapters
    ? <MissingChapterBar locale={locale} missing={chapters.missing} busy={chatBusy}
        onAdd={retryQuestion} onDismiss={()=>setChatError(null)}/>
    : desktopBridge && question.trim() && !wantsImage(question) &&
      <ChatNoteIntent locale={locale} name={currentNoteName} empty={!note.trim()}
        question={question.trim()} selection={selection} noteContext={targetsNote(question,selection)}
        choice={noteChoice} onChange={setNoteChoice}/>);
  const mountNote = centerNote || (noteTabOpen && !showNote);
  const mountSource = !reading || !centerNote || (sourceTabOpen && !standalone);
  const draftPanel = reading && (mountNote || showNote) && <section className="organizer-draft" aria-label={L(locale, '阅读笔记', 'Reading note')}>
              <header className="organizer-header">
                {centerNote && <PaneGrip pane="reader" title={L(locale, '拖动笔记栏', 'Move note pane')} />}
                {centerNote && !visibleProposal ? (renamingNote
                  ? <NoteNameInput value={noteTitle || libraryTitle || reading.source.title} locale={locale}
                    save={name => onRenameNote(sourceId, name)} close={() => setRenamingNote(false)} />
                  : <h2><button className="note-name" type="button" draggable={!!splitHeader} title={L(locale, '重命名笔记', 'Rename note')}
                    data-copy-title={noteTitle || libraryTitle || reading.source.title}
                    disabled={noteAccess.readOnly} onClick={() => setRenamingNote(true)}>{noteTitle || libraryTitle || reading.source.title}</button></h2>)
                  : !proposal && <h2>{L(locale, '阅读笔记', 'Reading note')}</h2>}
                {proposal && !noteView.conflict && <div className="organizer-draft-switch" role="group" aria-label={L(locale, '稿件视图', 'Draft view')}>
                  <button type="button" className="study-subtab-btn" aria-pressed={!visibleProposal} onClick={() => setReviewingProposal(false)}>{L(locale, '阅读笔记', 'Reading note')}</button>
                  <button type="button" className="study-subtab-btn" aria-pressed={!!visibleProposal} onClick={() => setReviewingProposal(true)}>{L(locale, '查看更新', 'Review changes')}</button>
                </div>}
                <div className="actions">
                  {noteAccess.control}
                  {!visibleProposal && canEditNote && <div className="seg-group note-modes" role="group"
                    aria-label={L(locale, '编辑模式', 'Editing mode')}
                    onMouseDown={e => {
                      // Preserve the editor caret, but let embedded inputs commit on blur.
                      if (document.activeElement === draftEditor.current?.querySelector('.cm-content')) e.preventDefault();
                    }}>
                    <button type="button" className="seg-btn" aria-pressed={!noteSource}
                      aria-label={L(locale, '直接编辑', 'Live preview')} title={L(locale, '直接编辑', 'Live preview')}
                      onClick={() => setNoteSource(false)}><PenLine size={15} /></button>
                    <button type="button" className="seg-btn" aria-pressed={noteSource}
                      aria-label={L(locale, 'Markdown 源码', 'Markdown source')} title={L(locale, 'Markdown 源码', 'Markdown source')}
                      onClick={() => setNoteSource(true)}><Code2 size={16} /></button>
                    {noteAccess.finish && <button type="button" className="seg-btn"
                      title={L(locale,'切换到阅读模式','Switch to reading mode')} aria-label={L(locale,'切换到阅读模式','Switch to reading mode')}
                      onClick={()=>{setNoteSource(false);noteAccess.finish?.();}}><Eye size={15}/></button>}
                  </div>}
                  {!standalone && <button type="button" className="icon-btn sm"
                    aria-label={centerNote ? L(locale,'返回原文','Back to source') : L(locale,'在主栏打开','Open in reader')}
                    title={centerNote ? L(locale,'返回原文','Back to source') : L(locale,'在主栏打开','Open in reader')}
                    onClick={() => { if (centerNote) setSection('note'); onToggleNote(sourceId, !centerNote); }}>
                    {centerNote ? <BookOpen size={15} /> : <PanelLeft size={15} />}</button>}
                  <NoteActions locale={locale} fullWidth={fullWidth} toggleWidth={centerNote ? () => {
                    if (fullWidth) localStorage.removeItem(widthKey);
                    else localStorage.setItem(widthKey, '1');
                    setFullWidth(!fullWidth);
                  } : undefined} disabled={!canPublishDraft || buildingCandidate} saveFile={saveNoteAs}
                    publish={publishDraft} destination={noteDestination === 'local' ? undefined : publishLabel}
                    title={noteTitle || libraryTitle || reading.source.title} remove={canEditNote && !standalone && note.trim() ? removeReadingNote : undefined}>
                    {standalone ? <button type="button" onClick={()=>library?.show({id:sourceId})}>
                      <Link2 size={15}/>{L(locale,'引用资料','Cite sources')}</button> :
                      <button type="button" disabled={!note.trim() || !!noteView.conflict || buildingCandidate}
                        onClick={()=>library?.show({id:sourceId,copy:true})}>
                        <CopyPlus size={15}/>{L(locale,'另存为独立笔记','Save as standalone note')}</button>}
                    {centerNote && !standalone && <>
                      <button disabled={busy || !canEditNote || !organizer || !!noteView.conflict || buildingCandidate}
                        onClick={() => ai ? void generateNote() : onOpenSettings()}>
                        <RefreshCw size={15}/>{!ai ? L(locale,'设置模型','Set up model') : note.trim() ? L(locale,'更新笔记','Update note') : L(locale,'生成阅读笔记','Generate reading note')}
                      </button>
                      <button onClick={() => setMaterialsExpanded(v => !v)}><ListTree size={15}/>{L(locale,'笔记依据','Note sources')}</button>
                      <hr/>
                    </>}
                  </NoteActions>
                  {centerNote && splitHeader}
                </div>
              </header>
              {centerNote && (materialsExpanded || buildingCandidate) && basisPanel}
              {centerNote && error && <p className="error organizer-draft-banner" role="alert">{error}</p>}
              {centerNote && !showRight && notice && <p className="notice organizer-draft-banner" role="status">{notice}</p>}
              {noteVisible && !(showRight && showChat) && chatReview}
              {visibleProposal ? <div key={visibleProposal.id} className="organizer-draft-scroll" tabIndex={0}
                role="region" aria-label={L(locale, '更新预览', 'Proposal preview')}>
                {visibleProposal?.changes ? <NoteUpdateView
                  currentNote={note}
                  changes={visibleProposal.changes}
                  citations={visibleProposal.citations}
                  omitted={omittedSections}
                  onOmittedChange={setOmittedSections}
                  onCiteEvidence={openCitationSource}
                  en={locale === 'en'}
                  renderers={noteRenderers}
                /> : <div className="prose organizer-paper">
                  <DocumentMarkdown onAskImage={handleDocumentAskImage} citations={organizer?.citations} onCite={locateCitation} markdown={cleanNoteReferences(visibleProposal?.body ?? note, new Set((visibleProposal?.citations ?? organizer?.citations ?? []).map(c => c.id)))} token={token} locale={locale} allowRemoteImages={false} onOpenExternal={openExternalHref} />
                  <NoteSources citations={visibleProposal?.citations ?? organizer?.citations} en={locale === 'en'}
                    onCite={openCitationSource} />
                </div>}
              </div> : <div className={`organizer-draft-scroll is-writing${noteView.conflict ? ' has-conflict' : ''}`}>
                  <LiveNoteEditor reviewedChange={reviewedChange} askImage={(asset,alt)=>handleDocumentAskImage({asset,alt})} aiOptions={aiOptions} generateImage={canGenerate ? startImage : undefined} annotations={noteAnnotations}
                    inserted={inserted && active && noteView.status==='saved' && noteEditor.revision()===inserted.revision ? inserted : undefined}
                    target={noteReady ? noteTarget : undefined} onTargetHandled={() => setNoteTarget(undefined)} onToolbar={setToolbar} host={draftEditor} locale={locale} token={token} value={note} sourceMode={canEditNote && noteSource}
                    toggleSource={() => setNoteSource(v => !v)} starting={noteAccess.starting}
                    begin={noteReady && !adoptingProposal ? noteAccess.begin : undefined}
                    disabled={!canEditNote || adoptingProposal || acceptPending} autoFocus={active && centerNote && showReader}
                    hideTools={noteAccess.readOnly && !noteAccess.starting}
                    hint={standalone ? L(locale, '开始写作…', 'Start writing…') : L(locale, '写下你的想法，或生成阅读笔记…', 'Write a thought or generate a reading note…')}
                    onChange={noteEditor.edit} onSave={() => void perform(() => noteEditor.save())} onError={setError}
                    upload={async file => {
                      if (noteEditor.getSnapshot().conflict) throw Error(L(locale, '请先解决笔记冲突', 'Resolve the conflict first'));
                      return uploadImageAsset(await blobToUploadableDataUrl(file), token);
                    }} openLink={openNoteLink} />
                {!noteView.conflict && <NoteSources citations={organizer?.citations} en={locale === 'en'} onCite={openCitationSource} />}
                {noteView.conflict && <div className="stack organizer-draft-conflict">
                  <label htmlFor={`note-conflict-${sourceId}`}>{L(locale, '另一窗口已保存的版本', 'Saved version from another window')}</label>
                  <textarea id={`note-conflict-${sourceId}`} rows={5} value={noteView.conflict.body} readOnly />
                  <p className="muted">{L(locale, '对照两份稿件，在编辑区合并后保存。', 'Compare both drafts, merge in the editor, then save.')}</p>
                  <button type="button" disabled={busy || !canEditNote} onClick={() => void perform(() => noteEditor.saveMerged())}>{L(locale, '已核对，保存合并稿', 'Save merged draft')}</button>
                </div>}
              </div>}
              {visibleProposal ? <footer className="organizer-draft-footer">
                <button type="button" className="icon-btn sm" disabled={busy} title={L(locale, '忽略更新', 'Dismiss update')} aria-label={L(locale, '忽略更新', 'Dismiss update')}
                  onClick={() => {
                    if (!window.confirm(L(locale, '忽略这次建议的更新？', 'Dismiss these suggested changes?'))) return;
                    void perform(async () => {
                      await api(`${path}/organizer/proposal/${visibleProposal.id}`, token, undefined, 'DELETE');
                      setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
                      setReviewingProposal(false);
                    });
                  }}><Trash2 size={15} /></button>
                <button type="button" className="primary" disabled={busy || buildingCandidate || !canEditNote || !hasNoteSelection(visibleProposal.changes,omittedSections)}
                  onClick={() => adoptProposal(visibleProposal)}>{L(locale, '采用所选更新', 'Apply selected changes')}</button>
              </footer> : <footer className="organizer-draft-footer">
                <div className="organizer-save">
                  <p className={`note-status is-${noteAccess.message ? 'held' : noteView.status}`} role="status">
                    <span className="note-status-dot" aria-hidden="true" />
                    {noteAccess.message ?? ({
                      loading: L(locale, '正在加载笔记', 'Loading draft…'),
                      unavailable: L(locale, '笔记暂不可编辑', 'Draft unavailable'),
                      saved: L(locale, '已保存', 'Saved'),
                      editing: L(locale, '等待自动保存', 'Unsaved changes…'),
                      saving: L(locale, '正在保存', 'Saving…'),
                      failed: L(locale, '自动保存失败', 'Autosave failed'),
                      conflict: L(locale, '有来自另一个窗口的修改', 'Modified in another window'),
                    })[noteView.status]}
                  </p>
                  {canEditNote && ['editing', 'failed'].includes(noteView.status) && <button type="button" className="ghost" disabled={busy}
                    onClick={() => void perform(() => noteEditor.save())}>{noteView.status === 'failed' ? L(locale, '重试', 'Retry') : L(locale, '立即保存', 'Save now')}</button>}
                </div>
                {noteView.message && <p className="error organizer-save-error" role="alert">{noteView.message}</p>}
                <div className="actions">
                  {canEditNote && organizer?.undoRevision === reading.noteRevision && noteView.status === 'saved' && organizer?.undoRevision !== undefined &&
                    <button type="button" className="ghost" disabled={busy || buildingCandidate} onClick={() => void perform(async () => {
                      const { note: saved } = await api<NoteSaveResult>(path + '/organizer/undo', token, { revision: organizer.undoRevision });
                      noteEditor.load(saved);
                      setReading(value => value && { ...value, note: saved.body, noteRevision: saved.revision });
                      setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
                      notifyLibraryChanged();
                      onChanged();
                    })}>{note.trim() ? L(locale, '撤回更新', 'Undo update') : L(locale, '恢复已删除的笔记', 'Restore deleted note')}</button>}
                  {noteDestination !== 'local' && <button type="button" className="primary" disabled={!canPublishDraft}
                    aria-haspopup={noteDestination === 'notion' ? 'dialog' : undefined} onClick={publishDraft}>{publishLabel}</button>}
                </div>
              </footer>}
            </section>;

  return <>
    <main className="reader-pane">
      {!centerNote && splitHeader}
      {!centerNote && !splitHeader && isPdf && (
        <header className="pdf-document-heading">
          <PaneGrip pane="reader" title={L(locale, '拖动阅读栏', 'Move reader pane')} />
          <h2 data-copy-title={libraryTitle || reading.source.title} title={libraryTitle || reading.source.title}>{libraryTitle || reading.source.title}</h2>
        </header>
      )}
      {reading && mountNote && <div className="center-note" hidden={!centerNote} data-wide={fullWidth}>{draftPanel}</div>}
      {mountSource && <div style={{display: reading && centerNote ? 'none' : 'contents'}}>
      {!reading || !archiveVersion ? (
        <div className="reader-load-message" role="status">
          <span>{loadError || L(locale, '正在打开资料…', 'Opening source…')}</span>
          {loadError && <button type="button" className="tool-btn" onClick={openReading}><RefreshCw size={14} /> {L(locale, '重试', 'Retry')}</button>}
        </div>
      ) : isPdf ? (
        <Suspense fallback={<div className="muted" aria-busy="true">{L(locale, '加载 PDF…', 'Loading PDF…')}</div>}>
        <PdfViewer
          sideBySide={sideBySide}
          stacked={!!splitHeader && !sideBySide}
          visible={!centerNote && showReader && (active || !!splitHeader)}
          active={!centerNote && active}
          locale={locale}
          sourceId={sourceId}
          token={token}
          annotations={documentAnnotations}
          activeAnnotationId={toolbar?.mode === 'edit' ? toolbar.annotation.id : undefined}
          toolbarOpen={Boolean(toolbar)}
          citeFlash={pdfCiteFlash}
          onOpenExternal={openExternalHref}
          onToolbar={setToolbar}
          onOpenAnnotation={openAnnotation}
          onDrawingsSaved={handlePdfDrawingsSaved}
          onIndexStatus={setPdfIndex}
          onMetadataTitle={recordPdfTitle}
          onNotice={setNotice}
          onError={setError}
        />
        </Suspense>
      ) : inLiveWeb && reading ? (
        <WebLiveViewer
          ref={webLiveRef}
          key={reading.source.id}
          locale={locale}
          initialUrl={webLiveUrl || reading.source.url}
          rootUrl={reading.source.url}
          annotations={documentAnnotations}
          hasOfflineArchive={!isLinkOnlyWeb}
          savingSnapshot={savingSnapshot}
          onToolbar={setToolbar}
          onOpenAnnotation={openAnnotation}
          onSaveSnapshot={snap => void handleSaveLiveSnapshot(snap)}
          onRestoreOffline={savedWebVersion ? () => void restoreOfflineText() : undefined}
          onSwitchToArchive={() => { setToolbar(null); setWebViewMode('archive'); }}
          onOpenExternal={desktopBridge?.openExternal}
          onNotice={setNotice}
          onAskImage={img => void attachImageToChat({ ...img, pageUrl: img.referer })}
          canCaptureRect={Boolean(desktopBridge?.captureRect)}
          onCaptureRect={(rect, pageUrl) => handleCaptureViewportRect(rect, pageUrl)}
        />
      ) : (
        <div className="md-shell">
          <div className="reader-subbar" data-liquid-glass={readerMode === 'read' ? 'control' : 'navigation'}>
            <div className="subbar-group">
              <PaneGrip pane="reader" title={L(locale,'拖动阅读栏','Move reader pane')}/>
              {isWeb && desktopBridge && (
                <div className="seg-group">
                  <button className="seg-btn reader-icon" title={L(locale, '在线', 'Live')} aria-label={L(locale, '在线', 'Live')} aria-pressed={false} onClick={() => { setToolbar(null); setWebLiveUrl(reading?.source.url || ''); setWebViewMode('live'); }}>
                    <Globe size={16} strokeWidth={1.8} />
                  </button>
                  <button className="seg-btn reader-icon" title={L(locale, '离线', 'Offline')} aria-label={L(locale, '离线', 'Offline')} aria-pressed={true}>
                    <FileText size={16} strokeWidth={1.8} />
                  </button>
                </div>
              )}
              {headings.length > 0 && (
                <button className="tool-btn reader-icon" title={t(locale, 'pdf.outline')} aria-label={t(locale, 'pdf.outline')} aria-pressed={showOutline} onClick={() => setShowOutline(v => !v)}>
                    <ListTree size={16} strokeWidth={1.8} />
                </button>
              )}
              {isWeb && reading?.source.url && (
                <CopyLinkButton url={reading.source.url} locale={locale} className="icon-btn sm" iconOnly />
              )}
              {isWeb && !desktopBridge && reading?.source.url && (
                <button className="tool-btn reader-icon" title={L(locale, '打开原网页', 'Open Original')} aria-label={L(locale, '打开原网页', 'Open Original')} onClick={() => window.open(reading.source.url, '_blank', 'noopener,noreferrer')}>
                    <ExternalLink size={16} strokeWidth={1.8} />
                </button>
              )}
              {(reading?.source.kind === 'markdown' || (isWeb && !isLinkOnlyWeb)) && (
                <div className="seg-group">
                  <button className="seg-btn reader-icon" title={L(locale, '阅读', 'Read')} aria-label={L(locale, '阅读', 'Read')} aria-pressed={readerMode === 'read'} onClick={() => setReaderMode('read')}>
                    <Eye size={16} strokeWidth={1.8} />
                  </button>
                  <button className="seg-btn reader-icon" title={isWeb ? L(locale, '编辑', 'Edit') : L(locale, '源码', 'Source')} aria-label={isWeb ? L(locale, '编辑', 'Edit') : L(locale, '源码', 'Source')} aria-pressed={readerMode === 'source'} onClick={() => { setToolbar(null); setReaderMode('source'); }}>
                    <Code2 size={16} strokeWidth={1.8} />
                  </button>
                </div>
              )}
              {isLocalFile && (
                <button className="icon-btn sm" title={L(locale, '从磁盘重新读取最新文件', 'Reload from disk')} disabled={busy}
                  onClick={() => void perform(async () => { await api(`${path}/reload`, token, {}); await load(); onChanged(); setNotice(L(locale, '已同步磁盘最新版本', 'Reloaded latest file from disk')); })}>
                  <RefreshIcon busy={busy}/>
                </button>
              )}
            </div>
            <div className="subbar-group">
              {readerMode === 'read' && desktopBridge?.captureRect && (
                <button
                  type="button"
                  className="tool-btn reader-icon"
                  aria-label={L(locale, '区域截图', 'Snip')} aria-pressed={mdCaptureMode}
                  title={L(locale, '框选文档区域截图以向 AI 提问 (Esc 取消)', 'Snip a region of this document to ask AI (Esc to cancel)')}
                  onClick={() => {
                    setToolbar(null);
                    setMdCaptureMode(v => !v);
                  }}
                >
                  <Crop size={16} strokeWidth={1.8} />
                </button>
              )}
              <button className="icon-btn sm" title={L(locale, '缩小字号', 'Decrease font size')} onClick={() => setFontSize(s => Math.max(13, s - 1))}>
                <Minus size={14} strokeWidth={1.8} />
              </button>
              <span className="mono muted tabular">{fontSize}px</span>
              <button className="icon-btn sm" title={L(locale, '放大字号', 'Increase font size')} onClick={() => setFontSize(s => Math.min(22, s + 1))}>
                <Plus size={14} strokeWidth={1.8} />
              </button>
              <button className="icon-btn sm" aria-pressed={showMdFind} title={L(locale, '文档内搜索 (Ctrl+F)', 'Find in document (Ctrl+F)')}
                onClick={() => { setShowMdFind(v => !v); requestAnimationFrame(() => mdFindInputRef.current?.focus()); }}>
                <Search size={14} strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <div className="md-body">
            {showOutline && headings.length > 0 && (
              <nav className="outline-drawer" aria-label={L(locale, '文档目录', 'Document outline')}>
                <div className="drawer-label">{L(locale, '文档目录', 'Outline')}</div>
                {headings.map(item => (
                  <button key={item.id} className={`outline-item level-${item.level}`}
                    onClick={() => articleRef.current?.querySelector(`[data-heading="${item.id}"]`)?.scrollIntoView({ behavior: readerScrollBehavior(), block: 'start' })}>
                    <span className="outline-text">{item.text}</span>
                  </button>
                ))}
              </nav>
            )}

            <div className="md-stage">
              {showMdFind && <ReaderFind active={readingArticle} article={articleRef} input={mdFindInputRef}
                locale={locale} close={() => setShowMdFind(false)} />}

              {readerMode === 'read' ? (
                <div className="prose-scroller" onScroll={() => setToolbar(null)} onMouseDownCapture={event => {
                  if (event.button === 0) archiveSelectionStarted.current = true;
                }}>
                  <article ref={articleRef} className="prose" style={{ fontSize }}>
                    <DocumentMarkdown
                      markdown={markdown}
                      token={token}
                      sourceUrl={reading?.source.url}
                      onOpenLink={handleOpenMarkdownLink}
                      onOpenExternal={openExternalHref}
                      onAskImage={handleDocumentAskImage}
                      locale={locale}
                    />
                  </article>
                </div>
              ) : (
                <div className="source-editor">
                  <textarea value={editBody} onChange={e => setEditBody(e.target.value)} />
                  <div className="actions">
                    <button className="primary" disabled={busy || editBody === markdown} onClick={() => void perform(async () => {
                      await api(`${path}/archive`, token, { markdown: editBody, baseVersion: archiveVersion }, 'PUT');
                      await load();
                      onChanged();
                      setReaderMode('read');
                      setNotice(isLocalFile ? L(locale, '已保存并写回本地文件', 'Saved and synced to disk') : L(locale, '已保存新版本', 'Saved new version'));
                    })}><Save size={15} strokeWidth={1.8} /> {L(locale, '保存正文', 'Save')}</button>
                    <button onClick={() => { setEditBody(markdown); setReaderMode('read'); }}>{L(locale, '取消', 'Cancel')}</button>
                  </div>
                </div>
              )}
              <RegionCaptureOverlay
                locale={locale}
                active={active && mdCaptureMode && readerMode === 'read'}
                onCancel={() => setMdCaptureMode(false)}
                onCapture={rect => {
                  setMdCaptureMode(false);
                  requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                      handleCaptureViewportRect(rect);
                    });
                  });
                }}
              />
            </div>
          </div>
        </div>
      )}
      </div>}
    </main>

    {guideId && active && reading && (readingArticle || standalone) && <Suspense fallback={null}>
      <ReadingGuide key={guideId} standalone={standalone} locale={locale} sourceId={sourceId} section={section} canEditNote={canEditNote}
        selecting={toolbar?.mode === 'create'} count={reading.annotations.length} ai={!!ai}
        open={setSection} finish={endGuide} />
    </Suspense>}
    <FloatingToolbar
      onOpenExternal={openExternalHref}
      translationToken={translateSelection && active ? token : undefined}
      locale={locale}
      state={active ? toolbar : null}
      busy={busy}
      onHighlight={handleToolbarHighlight}
      onComment={handleToolbarComment}
      onAskAI={handleToolbarAskAI}
      onCollect={toolbar?.mode === 'edit' ? undefined : collectToolbarMaterial}
      onDelete={handleToolbarDelete}
      onClose={() => setToolbar(null)}
    />

    <Studio locale={locale} standalone={standalone} layout={studio}>

        <div className="inspector-body">
          {error && !showChat && <p className="error inspector-banner" role="alert">{error}</p>}
          <Presence show={!!notice}><p className="notice inspector-banner" role="status">{notice}</p></Presence>

          <div className="inspector-panes">
          {reading && showClips && <div className="inspector-pane is-annotations"><section className="stack">
            <div className="study-subtabs" role="group" aria-label={L(locale, '摘记分类', 'Clippings view')}>
              <button
                type="button"
                className="study-subtab-btn"
                aria-pressed={studySubTab === 'highlights'}
                onClick={() => setStudySubTab('highlights')}
              >
                <span>{t(locale, 'tab.highlights')}</span>
              </button>
              <button
                type="button"
                className="study-subtab-btn"
                aria-pressed={studySubTab === 'saved'}
                onClick={() => setStudySubTab('saved')}
              >
                <span>{t(locale, 'tab.saved')}</span>
              </button>
            </div>

            {studySubTab === 'highlights' ? <>
              {reading.annotations.length === 0 && (
                <p className="muted empty-pad">
                  {L(locale, '划选正文以添加高亮', 'Select text to highlight')}
                </p>
              )}
              {reading.annotations.map(item => <AnnotationCard key={item.id} edits={annotationEdits} locale={locale} annotation={item} token={token} busy={busy}
                insertNote={comment => insertAnnotation(item.anchor, comment)}
                insertElsewhere={!standalone && !item.anchor.note && !item.anchor.chat && !zoteroLocal
                  ? comment=>library?.show({id:sourceId,annotationId:item.id,comment}) : undefined}
                ocrEnabled={hubStatus.ocrEnabled}
                autoFocus={focusAnnotationId === item.id} locate={() => locateAnchor(item.anchor)}
                askAbout={() => { attach(item.anchor); setSection('questions'); setFocusComposerSeq(n => n + 1); }}
                ocrAsset={async asset => {
                  const res = await api<{ text: string }>('/v1/ocr/formula', token, { asset, kind: 'formula' });
                  return res.text;
                }}
                update={patch => void runAnnotationAction(() => annotationEdits.save(item.id, patch, async change => {
                  const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, change, 'PUT');
                  const saved = annotations.find(a => a.id === item.id);
                  if (!saved) throw new Error(L(locale, '批注已移除', 'Annotation removed'));
                  setReading(cur => cur && { ...cur, annotations: cur.annotations.map(a => a.id === saved.id ? saved : a) });
                  onChanged();
                  if (change.comment !== undefined) setNotice(L(locale, '批注已保存', 'Note saved'));
                }))}
                remove={() => void runAnnotationAction(async () => {
                  if (item.anchor.chat && !await confirmChatAnnotationRemoval(item, locale === 'en')) return;
                  const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
                  annotationEdits.discard(item.id);
                  setReading(cur => cur && { ...cur, annotations });
                  onChanged();
                })} />)}
            </> : (
              <div className="stack saved-tab-body">
                <div className="saved-filter-bar">
                  {([
                    ['all', `${t(locale, 'saved.all')} (${reading.insights.length})`],
                    ['cards', `${t(locale, 'saved.cards')} (${savedInsights.cards})`],
                    ['answers', `${t(locale, 'saved.answers')} (${reading.insights.length - savedInsights.cards})`],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`saved-filter-pill${savedFilter === key ? ' active' : ''}`}
                      aria-pressed={savedFilter === key}
                      onClick={() => setSavedFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {savedInsights.list.length === 0 ? (
                  <div className="chat-empty-state">
                    <div className="chat-empty-icon"><Bookmark size={20} /></div>
                    <h3>
                      {savedFilter === 'cards'
                        ? L(locale, '还没有知识卡', 'No Knowledge Cards Yet')
                        : savedFilter === 'answers'
                          ? L(locale, '还没有收录回答', 'No Saved Replies Yet')
                          : L(locale, '暂无收录内容', 'Nothing Saved Yet')}
                    </h3>
                  </div>
                ) : savedInsights.list.map(item => (
                  <SavedInsightCard
                    key={item.id}
                    locale={locale}
                    item={item}
                    turns={reading.turns}
                    busy={busy}
                    readEvidence={() => api<CardEvidence[]>(`${path}/knowledge-cards/${item.id}/evidence`, token)}
                    onCite={handleSelectCitation}
                    onInsert={() => insertInsight(insightMarkdown(item, reading.turns))}
                    onDelete={() => void perform(async () => {
                      setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
                      onChanged();
                    })}
                  />
                ))}
              </div>
            )}
          </section></div>}

          {reading && (chatOpened || showChat) && (
            <div
              className="inspector-pane is-chat"
              data-active={showChat}
              aria-hidden={!showChat}
              inert={!showChat}
            >
            <ChatPassages.Provider value={chatPassagesValue}>
            <ChatPanel
              noteContext={centerNote}
              noteAction={showRight && showChat && noteAction}
              models={models}
              imageMode={wantsImage(question)}
              onGenerateImage={canGenerate && !attaching && !selection ? () => {
                setImageChoice(!wantsImage(question));setFocusComposerSeq(n=>n+1);
              } : undefined}
              key={chatSessionId ?? 'original'}
              targetTurnId={chatTarget?.chat?.turnId}
              active={active && showRight && showChat}
              locale={locale}
              sourceKind={reading.source.kind}
              hasAnnotations={reading.annotations.length > 0}
              turns={visibleTurns}
              sessionTitle={chatProject?.conversations.find(item => item.id === chatSessionId)?.title
                || (chatSessionId ? L(locale, '新会话', 'New chat') : undefined)}
              onNewSession={createChatSession}
              onOpenHistory={() => onOpenHistory(sourceId, chatSessionId)}
              insights={reading.insights}
              hubStatus={hubStatus}
              token={token}
              busy={chatBusy}
              ephemeralMode={ephemeralMode}
              onToggleEphemeral={toggleTemporaryChat}
              focusComposerSeq={focusComposerSeq}
              replacingTurnId={replacingTurnId}
              onEditTurn={(turn, nextQuestion) => { void editTurn(turn, nextQuestion); }}
              onRegenerateTurn={regenerateTurn}
              onSwitchTurnRevision={(turnId, index) => { void switchTurnRevision(turnId, index); }}
              onWithdrawPending={() => pendingStream.current?.abort()}
              onDeleteTurn={turnId => {
                if (ephemeralMode) {
                  setEphemeralTurns(cur => cur.filter(t => t.id !== turnId));
                  return;
                }
                void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/turns/${turnId}`, token, undefined, 'DELETE')).reading);
                  onChanged();
                  void onChatProjectsChanged();
                });
              }}
              onClearTurns={() => {
                function clearReview() {
                  setSuggestion(undefined);
                  if (chatError?.chapters) setChatError(null);
                }
                if (ephemeralMode) { setEphemeralTurns([]); clearReview(); return; }
                void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/turns?sessionId=${chatSessionId ?? 'original'}`, token, undefined, 'DELETE')).reading);
                  clearReview();
                  onChanged();
                  void onChatProjectsChanged();
                });
              }}
              streamStatus={streamStatus}
              streamSteps={streamSteps}
              selection={selection}
              question={question}
              setQuestion={text=>{
                setQuestion(text);
                if (!text.trim()) setNoteChoice(undefined);
                if (chatError?.chapters) setChatError(null);
              }}
              streaming={streaming}
              pendingQuestion={pendingQuestion}
              pendingSelection={pendingSelection}
              preview={chatPreview}
              queuedQuestions={queuedQuestions}
              onRemoveQueued={qid => updateQueue(items => items.filter(item => item.input.id !== qid))}
              onStartQueued={startQueuedQuestion}
              distillCard={distillCard}
              distillPartial={distillPartial}
              evidence={evidence}
              chatError={(!chapters && chatError?.message) || (showChat ? error : '')}
              onRetryError={retryItem && !chapters ? retryQuestion : undefined}
              onDismissError={() => { setChatError(null); setError(''); chatPreview.finish(); }}
              onSelectCitation={handleSelectCitation}
              onOpenWebCitationUrl={openExternalHref}
              onImportWebCitation={onImportWebUrl}
              onAttachImage={attachImageToChat}
              onCloseEvidence={() => {
                setEvidence(undefined);
                setPdfCiteFlash(null);
                citationCleanup.current?.();
              }}
              attaching={attaching} onClearSelection={removeAttachment}
              onSubmitQuestion={submitQuestion}
              onStopStream={() => pendingStream.current?.abort()}
              onSaveInsight={(turn, text) => void perform(async () => {
                setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text, createdAt: turn.createdAt })).reading);
                onChanged();
                setNotice(L(locale, '已收录至「摘记 · 收录」', 'Saved to Clippings · Saved'));
              })}
              onCollectTurn={(turn, excerpt) => collectMaterial({ kind: 'answer', turnId: turn.id, createdAt: turn.createdAt, ...(excerpt ? { excerpt } : {}) })}
              onCollectSelection={anchor => collectMaterial({ kind: 'selection', anchor })}
              onInsertInsightToNote={insertInsight}
              onOpenSavedTab={() => { setSection('annotations'); setStudySubTab('saved'); }}
              onDistill={runDistill}
              onCancelDistill={() => pendingStream.current?.abort()}
              onDismissDistillCard={() => setDistillCard(undefined)}
              onLocateCitation={locateCitation}
              onOpenLibraryCitation={openCitationSource}
              onOpenModelSettings={onOpenSettings}
            /></ChatPassages.Provider>
            </div>
          )}

          {reading && showNote && <div className="inspector-pane is-note"><section className={`organizer-workbench${!materialsExpanded ? ' is-materials-collapsed' : ''}`}
            aria-label={L(locale, '整理工作台', 'Reading organizer')}>
            {basisPanel}
            {draftPanel}
          </section></div>}
          </div>
        </div>
    </Studio>
    {showNotionPublish && <NotionPublishDialog locale={locale} prepare={prepareNotion} publish={publishNotion}
      onClose={() => setShowNotionPublish(false)} onOpenPage={openExternalHref} />}
  </>;
});
