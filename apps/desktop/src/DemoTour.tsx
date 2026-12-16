import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRight, ArrowUp, Check, FileText, Highlighter, ListPlus, LogOut, MessageSquare, PenLine, RotateCcw, Sparkles, X,
} from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import { AnimatedNumber } from './motion.tsx';
import './demo-tour.css';

type Phase = 'idle' | 'thinking' | 'streaming' | 'done';
type DemoTab = 'annotations' | 'questions' | 'note';
type ExitMode = null | 'launch' | 'dismiss';

const TAB_INDEX: Record<DemoTab, number> = { annotations: 0, questions: 1, note: 2 };

interface AttnLink {
  to: number;
  weight: number;
}

const ATTN_GRAPH: Record<number, AttnLink[]> = {
  0: [{ to: 4, weight: 0.68 }, { to: 3, weight: 0.32 }],
  1: [{ to: 2, weight: 0.74 }, { to: 0, weight: 0.26 }],
  2: [{ to: 4, weight: 0.64 }, { to: 1, weight: 0.36 }],
  3: [{ to: 4, weight: 0.82 }, { to: 0, weight: 0.18 }],
  4: [{ to: 3, weight: 0.79 }, { to: 0, weight: 0.21 }],
};

// X positions (in 0..500 SVG viewBox) matching 5 evenly spaced tokens
const TOKEN_X = [50, 150, 250, 350, 450];

export function DemoTour({ open, locale, onClose, onImport }: {
  open: boolean;
  locale: Locale;
  onClose: (withLaunch?: boolean) => void;
  onImport: () => void;
}) {
  const [mounted, setMounted] = useState(open);
  const [exitMode, setExitMode] = useState<ExitMode>(null);
  const [step, setStep] = useState(0);
  const [tab, setTab] = useState<DemoTab>('annotations');
  const [phase, setPhase] = useState<Phase>('idle');
  const [thinkStage, setThinkStage] = useState(0);
  const [typed, setTyped] = useState(0);
  const [draftTyped, setDraftTyped] = useState(0);
  const [focusToken, setFocusToken] = useState(3);
  const [citeFlash, setCiteFlash] = useState(false);
  const [toolbar, setToolbar] = useState<{ left: number; top: number } | null>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const sentenceRef = useRef<HTMLElement>(null);
  const timers = useRef<number[]>([]);
  const exitTimer = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }, []);

  const later = useCallback((fn: () => void, ms: number) => {
    timers.current.push(window.setTimeout(fn, ms));
  }, []);

  const question = L(
    locale,
    '注意力权重越高，是否意味着位置越近？',
    'Does higher attention weight mean two words are closer?',
  );
  const answer = L(
    locale,
    '不一定。自注意力衡量的是语义相关性而非物理距离——即使两个词相隔数千字，只要逻辑上紧密呼应，依然会获得极高的注意力权重。',
    'Not necessarily. Self-attention scores semantic relevance rather than physical distance—two ideas separated by thousands of words can still carry the highest weight.',
  );

  useEffect(() => {
    if (open) {
      if (exitTimer.current) {
        clearTimeout(exitTimer.current);
        exitTimer.current = null;
      }
      clearTimers();
      setMounted(true);
      setExitMode(null);
      setStep(0);
      setTab('annotations');
      setPhase('idle');
      setThinkStage(0);
      setTyped(0);
      setDraftTyped(0);
      setFocusToken(3);
      setCiteFlash(false);
      setToolbar(null);
    }
    return clearTimers;
  }, [open, clearTimers]);

  useEffect(() => () => {
    if (exitTimer.current) clearTimeout(exitTimer.current);
  }, []);

  const beginExit = useCallback((after?: () => void, quick = false) => {
    if (exitMode) return;
    clearTimers();
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (quick || reduced) {
      setExitMode('dismiss');
      exitTimer.current = window.setTimeout(() => {
        exitTimer.current = null;
        setMounted(false);
        setExitMode(null);
        onClose(false);
        after?.();
      }, reduced ? 80 : 160);
      return;
    }
    setExitMode('launch');
    exitTimer.current = window.setTimeout(() => {
      exitTimer.current = null;
      setMounted(false);
      setExitMode(null);
      onClose(true);
      after?.();
    }, 520);
  }, [exitMode, clearTimers, onClose]);

  useEffect(() => {
    if (!mounted || exitMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') beginExit(undefined, true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mounted, exitMode, beginExit]);

  const placeToolbar = useCallback(() => {
    const anchor = sentenceRef.current;
    const container = readerRef.current;
    if (!anchor || !container) return;
    const a = anchor.getBoundingClientRect();
    const b = container.getBoundingClientRect();
    const center = a.left - b.left + a.width / 2;
    const clampedLeft = Math.max(104, Math.min(b.width - 104, center));
    const top = Math.max(46, a.top - b.top + container.scrollTop - 10);
    setToolbar({ left: clampedLeft, top });
  }, []);

  useLayoutEffect(() => {
    if (!mounted || (step !== 1 && step !== 2)) return;
    placeToolbar();
    const container = readerRef.current;
    const onScroll = () => placeToolbar();
    window.addEventListener('resize', placeToolbar);
    container?.addEventListener('scroll', onScroll, { passive: true });
    const ro = container ? new ResizeObserver(placeToolbar) : null;
    if (container && ro) ro.observe(container);
    return () => {
      window.removeEventListener('resize', placeToolbar);
      container?.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [mounted, step, placeToolbar]);

  // Smooth typewriter fill when entering step 3 (Ask AI)
  useEffect(() => {
    if (step !== 3) return;
    setDraftTyped(0);
    let idx = 0;
    const id = window.setInterval(() => {
      idx += 2;
      if (idx >= question.length) {
        setDraftTyped(question.length);
        window.clearInterval(id);
      } else {
        setDraftTyped(idx);
      }
    }, 24);
    return () => window.clearInterval(id);
  }, [step, question]);

  if (!mounted) return null;

  const title = L(locale, '注意力如何读懂长文', 'How Attention Reads Long Context');
  const tokens = [
    L(locale, '模型', 'Model'),
    L(locale, '跨越', 'spans'),
    L(locale, '千字', 'pages'),
    L(locale, '回看', 'recalling'),
    L(locale, '关键句', 'key claim'),
  ];
  const lead = L(
    locale,
    '早期的序列模型像逐字抄写员，读到文末时往往已经淡忘了开头。Transformer 引入的自注意力机制改变了这一方式：每个词都能直接衡量自己与上下文的语义关联。',
    'Early sequence models read one word at a time and forgot the opening by the final page. Self-attention lets every token directly weigh its relevance to the rest of the text.',
  );
  const quote = L(
    locale,
    '注意力权重越高的词元，在生成当前理解时占据的话语权越大。',
    'Tokens with higher attention weights carry a stronger voice in shaping the current meaning.',
  );
  const after = L(
    locale,
    '正因无需逐词递推，模型才能并行捕捉跨越数段的呼应，把分散的论点重新编织成一张语义网络。',
    'Because it links passages in parallel rather than step by step, the model weaves distant arguments into one coherent web.',
  );

  const activeLinks = ATTN_GRAPH[focusToken] ?? ATTN_GRAPH[3]!;
  const primaryLink = activeLinks[0]!;

  const pick = () => {
    if (step === 0) {
      setStep(1);
      setTab('annotations');
    }
  };

  const highlight = () => {
    if (step === 1) {
      setStep(2);
      setTab('annotations');
      setFocusToken(3);
    }
  };

  const ask = () => {
    if (step === 2) {
      setStep(3);
      setTab('questions');
    }
  };

  const send = () => {
    if (step !== 3) return;
    clearTimers();
    setStep(4);
    setTab('questions');
    setPhase('thinking');
    setThinkStage(0);
    setTyped(0);
    later(() => setThinkStage(1), 460);
    later(() => {
      setPhase('streaming');
      let i = 0;
      const tick = () => {
        i += 2;
        setTyped(i);
        if (i < answer.length) later(tick, 22);
        else {
          setTyped(answer.length);
          setPhase('done');
        }
      };
      tick();
    }, 960);
  };

  const keep = () => {
    if (step === 4 && phase === 'done') {
      setStep(5);
      setTab('note');
    }
  };

  const flashCitation = () => {
    setFocusToken(3);
    setCiteFlash(false);
    requestAnimationFrame(() => {
      setCiteFlash(true);
      sentenceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      later(() => setCiteFlash(false), 1400);
    });
  };

  const jumpTo = (target: number) => {
    clearTimers();
    setStep(target);
    if (target <= 2) {
      setTab('annotations');
      setPhase('idle');
      setTyped(0);
    } else if (target === 3) {
      setTab('questions');
      setPhase('idle');
      setTyped(0);
    } else if (target === 4) {
      setTab('questions');
      setPhase('done');
      setTyped(answer.length);
    } else {
      setTab('note');
      setPhase('done');
      setTyped(answer.length);
    }
  };

  const highlighted = step >= 2;
  const coachLines: [string, string][] = [
    [L(locale, '1. 划选关键句', '1. Select the key sentence'), L(locale, '点击或拖选左侧高亮提示的句子', 'Click or drag across the highlighted sentence')],
    [L(locale, '2. 添加高亮批注', '2. Highlight passage'), L(locale, '点句子上方工具条里的「高亮」', 'Click Highlight in the floating toolbar')],
    [L(locale, '3. 围绕原文问 AI', '3. Ask AI in context'), L(locale, '点「问 AI」，自动附带这句原文', 'Click Ask AI to attach this passage')],
    [L(locale, '4. 发送示例提问', '4. Send the question'), L(locale, '点发送，查看 AI 思考与流式回答', 'Send to preview thinking and streaming reply')],
    [L(locale, '5. 收入阅读笔记', '5. Save to reading note'), L(locale, '点「加入笔记」，沉淀核心要点', 'Add the answer into your reading note')],
    [L(locale, '准备就绪', 'All set'), L(locale, '现在可以退出开启精读，或直接导入你的资料', 'Exit to start reading, or import your own source')],
  ];
  const hint = (n: number) => (step === n ? 'true' : undefined);

  const arcPath = (fromIdx: number, toIdx: number) => {
    const x1 = TOKEN_X[fromIdx]!;
    const x2 = TOKEN_X[toIdx]!;
    const mid = (x1 + x2) / 2;
    const span = Math.abs(x2 - x1);
    const peak = Math.max(10, 56 - span * 0.14);
    return `M ${x1} 58 Q ${mid} ${peak} ${x2} 58`;
  };

  return createPortal(
    <div
      className="dm"
      data-exit={exitMode || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={L(locale, '阅读入门交互示例', 'Interactive reading guide')}
      onMouseDown={e => { if (e.target === e.currentTarget) beginExit(undefined, true); }}
    >
      <div className="dm-frame">
        <header className="dm-bar">
          <FileText size={14} />
          <strong>{title}</strong>
          <span className="dm-count tabular">
            {L(locale, '批注', 'Highlights')} <AnimatedNumber value={highlighted ? 1 : 0} />
          </span>
          <button
            type="button"
            className="icon-btn sm"
            aria-label={L(locale, '退出示例', 'Exit demo')}
            onClick={() => beginExit(undefined, true)}
          >
            <X size={15} />
          </button>
        </header>

        <div className="dm-body">
          <div className="dm-reader" ref={readerRef}>
            <article>
              <h2>{title}</h2>

              <div className={`dm-attn${citeFlash ? ' is-cited' : ''}`} aria-label={L(locale, '自注意力权重交互示意', 'Interactive self-attention diagram')}>
                <div className="dm-attn-head">
                  <span className="dm-attn-label">Self-Attention</span>
                  <span className="dm-attn-readout tabular">
                    {tokens[focusToken]} → {tokens[primaryLink.to]} <strong>{primaryLink.weight.toFixed(2)}</strong>
                  </span>
                </div>
                <svg className="dm-attn-svg" viewBox="0 0 500 66" preserveAspectRatio="none" aria-hidden="true">
                  {activeLinks.map((link, idx) => {
                    const d = arcPath(focusToken, link.to);
                    const isPrimary = idx === 0;
                    return (
                      <g key={`${focusToken}-${link.to}`} className={isPrimary ? 'dm-arc-primary' : 'dm-arc-secondary'}>
                        <path className="dm-arc-base" d={d} />
                        <path className="dm-arc-flow" d={d} />
                        <circle className="dm-arc-node" cx={TOKEN_X[link.to]} cy={58} r={isPrimary ? 4 : 3} />
                      </g>
                    );
                  })}
                  <circle className="dm-arc-origin" cx={TOKEN_X[focusToken]} cy={58} r={4.5} />
                </svg>
                <div className="dm-attn-tokens" role="group" aria-label={L(locale, '切换观察词元', 'Inspect token attention')}>
                  {tokens.map((tok, i) => {
                    const linked = activeLinks.find(l => l.to === i);
                    return (
                      <button
                        key={tok}
                        type="button"
                        className="dm-token"
                        data-focus={focusToken === i || undefined}
                        data-target={linked ? (linked === primaryLink ? 'primary' : 'secondary') : undefined}
                        onMouseEnter={() => setFocusToken(i)}
                        onFocus={() => setFocusToken(i)}
                        onClick={() => setFocusToken(i)}
                      >
                        {tok}
                      </button>
                    );
                  })}
                </div>
              </div>

              <p>{lead}</p>
              <p>
                {highlighted ? (
                  <mark
                    ref={el => { sentenceRef.current = el; }}
                    className={`dm-mark${citeFlash ? ' is-flashing' : ''}`}
                  >
                    {quote}
                  </mark>
                ) : (
                  <span
                    ref={el => { sentenceRef.current = el; }}
                    role="button"
                    tabIndex={0}
                    className="dm-sentence"
                    data-hint={hint(0)}
                    data-picked={step >= 1}
                    onClick={pick}
                    onMouseUp={() => {
                      const s = window.getSelection();
                      if (s && !s.isCollapsed) {
                        s.removeAllRanges();
                        pick();
                      }
                    }}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } }}
                  >
                    {quote}
                  </span>
                )}
                {' '}{after}
              </p>
            </article>

            {(step === 1 || step === 2) && (
              <div
                data-liquid-glass="toolbar" className="dm-toolbar"
                style={toolbar ? { left: toolbar.left, top: toolbar.top } : { opacity: 0 }}
                role="toolbar"
                aria-label={L(locale, '选区操作', 'Selection actions')}
              >
                <button type="button" className="dm-tool" data-hint={hint(1)} onClick={highlight} disabled={step !== 1}>
                  <Highlighter size={14} />{L(locale, '高亮', 'Highlight')}
                </button>
                <button type="button" className="dm-tool" data-hint={hint(2)} onClick={ask} disabled={step !== 2}>
                  <Sparkles size={14} />{L(locale, '问 AI', 'Ask AI')}
                </button>
              </div>
            )}
          </div>

          <aside className="dm-side" aria-label={L(locale, '示例右侧工作台', 'Sample studio')}>
            <nav className="dm-tabs" aria-label={L(locale, '示例面板切换', 'Sample views')}>
              <span className="dm-tab-pill" style={{ transform: `translateX(${TAB_INDEX[tab] * 100}%)` }} />
              <button type="button" aria-pressed={tab === 'annotations'} onClick={() => setTab('annotations')}>
                <Highlighter size={13} />
                <span>{L(locale, '批注', 'Highlights')}</span>
              </button>
              <button type="button" aria-pressed={tab === 'questions'} onClick={() => setTab('questions')}>
                <MessageSquare size={13} />
                <span>{L(locale, '问答', 'Chat')}</span>
              </button>
              <button type="button" aria-pressed={tab === 'note'} onClick={() => setTab('note')}>
                <PenLine size={13} />
                <span>{L(locale, '笔记', 'Note')}</span>
              </button>
            </nav>

            <div className="dm-side-body">
              {tab === 'annotations' && (
                <div className="dm-pane">
                  {highlighted ? (
                    <div className="dm-anno-card">
                      <blockquote>{quote}</blockquote>
                      <div className="dm-anno-foot">
                        <span className="dm-anno-tag">{L(locale, '琥珀高亮', 'Amber highlight')}</span>
                        <button
                          type="button"
                          className="dm-inline-btn"
                          data-hint={hint(2)}
                          onClick={ask}
                          disabled={step > 2}
                        >
                          <Sparkles size={12} />{L(locale, '问 AI', 'Ask AI')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="dm-empty">
                      <Highlighter size={18} />
                      <span>{L(locale, '在左侧划选或点击句子以添加高亮', 'Select a sentence on the left to highlight')}</span>
                    </div>
                  )}
                </div>
              )}

              {tab === 'questions' && (
                <div className="dm-chat">
                  <div className="dm-stream">
                    {step >= 4 ? (
                      <div className="dm-turn">
                        <div className="dm-user">
                          <small>{L(locale, '引用原文', 'Quoted passage')}</small>
                          <div className="dm-user-quote">{quote}</div>
                          <p>{question}</p>
                        </div>
                        {phase === 'thinking' && (
                          <div className="dm-thinking" key={thinkStage}>
                            <span className="ai-live-dot" aria-hidden="true" />
                            <span className="ai-shimmer-text">
                              {thinkStage === 0
                                ? L(locale, '正在解析引用上下文…', 'Reading quoted context…')
                                : L(locale, '正在关联注意力权重机制…', 'Connecting attention weights…')}
                            </span>
                          </div>
                        )}
                        {(phase === 'streaming' || phase === 'done') && (
                          <div className="dm-answer">
                            {answer.slice(0, typed)}
                            {phase === 'streaming' && <i className="dm-caret" />}
                            {phase === 'done' && (
                              <button
                                type="button"
                                className="reference dm-cite-btn"
                                title={L(locale, '点击定位原文并联动图解', 'Locate source passage')}
                                onClick={flashCitation}
                              >
                                1
                              </button>
                            )}
                          </div>
                        )}
                        {phase === 'done' && (step === 4 ? (
                          <button type="button" className="dm-keep" data-hint="true" onClick={keep}>
                            <ListPlus size={14} />{L(locale, '加入笔记', 'Add to notes')}
                          </button>
                        ) : (
                          <span className="dm-kept">
                            <Check size={13} />{L(locale, '已加入阅读笔记', 'Added to reading note')}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="dm-empty">
                        <Sparkles size={18} />
                        <span>{L(locale, '围绕高亮原文向 AI 提问', 'Ask AI about your highlighted passage')}</span>
                      </div>
                    )}
                  </div>

                  <div className="dm-composer" data-live={phase === 'thinking' || phase === 'streaming'}>
                    {step === 3 && <div className="dm-ref">{quote}</div>}
                    <div className="dm-input">
                      <span className={step === 3 ? 'dm-draft-text' : 'dm-placeholder'}>
                        {step === 3 ? (
                          <>
                            {question.slice(0, draftTyped)}
                            {draftTyped < question.length && <i className="dm-caret" />}
                          </>
                        ) : L(locale, '向 AI 提问…', 'Ask AI…')}
                      </span>
                      <button
                        type="button"
                        className="primary dm-send"
                        data-hint={hint(3)}
                        disabled={step !== 3}
                        aria-label={L(locale, '发送', 'Send')}
                        onClick={send}
                      >
                        <ArrowUp size={15} />
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'note' && (
                <div className="dm-pane">
                  {step >= 5 ? (
                    <section className="dm-note" aria-label={L(locale, '示例阅读笔记', 'Sample reading note')}>
                      <div className="dm-note-head">
                        <h4><FileText size={13} />{L(locale, '自注意力与长文理解', 'Self-Attention & Long Context')}</h4>
                        <span className="dm-note-done"><Check size={12} />{L(locale, '已整理', 'Saved')}</span>
                      </div>
                      <blockquote>{quote}</blockquote>
                      <ul className="dm-note-points">
                        <li style={{ '--i': 0 } as CSSProperties}>
                          {L(locale, '权重决定话语权：高权重词元直接主导当前语义理解。', 'Weights set influence: high-weight tokens lead the current representation.')}
                        </li>
                        <li style={{ '--i': 1 } as CSSProperties}>
                          {L(locale, '重语义而非距离：相隔数千字的呼应同样可获高权重。', 'Relevance over distance: distant passages can still carry top weights.')}
                        </li>
                      </ul>
                    </section>
                  ) : (
                    <div className="dm-empty">
                      <PenLine size={18} />
                      <span>{L(locale, '将有价值的回答加入这里，沉淀为笔记', 'Save useful answers here to build your note')}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>

      <div data-liquid-glass="navigation" className="dm-coach">
        <div className="dm-dots" role="tablist" aria-label={L(locale, '示例步骤', 'Demo steps')}>
          {coachLines.map((item, i) => (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={i === step}
              className="dm-dot"
              data-reached={i <= step}
              data-current={i === step}
              aria-label={item[0]}
              aria-current={i === step ? 'step' : undefined}
              onClick={() => jumpTo(i)}
            />
          ))}
        </div>
        <div className="dm-coach-text" key={step}>
          <strong>{coachLines[step]![0]}</strong>
          <span>{coachLines[step]![1]}</span>
        </div>
        <div className="dm-coach-actions">
          {step >= 5 ? (
            <>
              <button type="button" className="ghost" onClick={() => jumpTo(0)}>
                <RotateCcw size={13} />{L(locale, '重来', 'Replay')}
              </button>
              <button type="button" onClick={() => beginExit()}>
                <LogOut size={13} />{L(locale, '退出', 'Exit')}
              </button>
              <button type="button" className="primary" onClick={() => beginExit(onImport)}>
                {L(locale, '导入我的资料', 'Import source')}<ArrowRight size={14} />
              </button>
            </>
          ) : (
            <button type="button" className="ghost" onClick={() => beginExit(undefined, true)}>
              {L(locale, '跳过', 'Skip')}
            </button>
          )}
        </div>
      </div>

      {exitMode === 'launch' && (
        <div className="dm-launch-veil" aria-hidden="true">
          <div className="dm-launch-aura" />
          <div className="dm-launch-halo" />
          <div className="dm-launch-emblem">
            <svg viewBox="0 0 64 64" width="76" height="76" fill="none">
              <defs>
                <clipPath id="dm-left-petal-clip">
                  <path d="M32 9 C20 18 12.5 29 13.5 40.5 C14.5 50 22 55 31.5 54.5 C38.5 54 41.5 44.5 40 34.5 C38.5 25 35 16 32 9 Z" />
                </clipPath>
                <linearGradient id="dm-core-gold" x1="27.4" y1="30.4" x2="36.6" y2="39.6" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#F7CE6E" />
                  <stop offset="100%" stopColor="#DE9B35" />
                </linearGradient>
              </defs>
              <rect x="2" y="2" width="60" height="60" rx="16" fill="#163D34" />
              <path
                className="dm-petal-left"
                d="M32 9 C20 18 12.5 29 13.5 40.5 C14.5 50 22 55 31.5 54.5 C38.5 54 41.5 44.5 40 34.5 C38.5 25 35 16 32 9 Z"
                fill="#F4F1E8"
              />
              <path
                className="dm-petal-right"
                d="M32 9 C43.2 18.2 50.8 28.5 49.8 39.5 C48.8 48.5 41.8 52.6 34.2 51.6 C27.2 50.6 22.8 42.5 23.8 33.2 C24.8 24.2 28.2 16 32 9 Z"
                fill="#5D9282"
              />
              <path
                className="dm-petal-overlap"
                d="M32 9 C43.2 18.2 50.8 28.5 49.8 39.5 C48.8 48.5 41.8 52.6 34.2 51.6 C27.2 50.6 22.8 42.5 23.8 33.2 C24.8 24.2 28.2 16 32 9 Z"
                fill="#8AB7A9"
                clipPath="url(#dm-left-petal-clip)"
              />
              <circle className="dm-core-ring" cx="32" cy="35" r="10.4" fill="#153B32" />
              <circle className="dm-core-dot" cx="32" cy="35" r="4.6" fill="url(#dm-core-gold)" />
            </svg>
            <i className="dm-launch-sheen" />
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
