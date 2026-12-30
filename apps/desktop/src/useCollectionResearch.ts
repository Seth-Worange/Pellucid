import { createChatPreview } from '../../../shared/chat-preview.ts';
import { COLLECTION_EXCERPT, historyRequest } from '../../../shared/history-window.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ResearchEvidence, researchMarkdown } from '../../../shared/collection-research.ts';
import type { Reading, SynthesizeEvent } from '../../../shared/protocol.ts';
import { api, consumeSSE, hubRequest } from './hub-client.ts';
import { L, type Locale } from './i18n.ts';
import type { ChatModel } from './useChatModel.ts';

export type ResearchResult = ResearchEvidence & { id: string; question: string; answer: string; durationMs?: number; thinking?: string };
type Thread = { scope: string; turns: ResearchResult[] };
type Options = { token: string; collectionId: string; path: string; locale: Locale };

export function useCollectionResearch({token, collectionId, path, locale}: Options, ids: string[], models: ChatModel) {
  const [question, setQuestion] = useState('');
  const [thread, setThread] = useState<Thread>();
  const [pending, setPending] = useState<Pick<ResearchResult, 'id' | 'question'>>();
  const [preview] = useState(createChatPreview);
  const [streamStatus, setStreamStatus] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const active = useRef<AbortController>(undefined);
  const scope = useMemo(() => ids.slice().sort().join(','), [ids]);
  useEffect(models.clearUsage,[scope,models.clearUsage]);
  // Only reuse evidence and follow-ups for the exact same selection, even after a library refresh.
  useEffect(() => () => active.current?.abort(), [scope]);
  const turns = thread?.scope === scope ? thread.turns : [];
  const running = !!pending;
  const busy = running || saving;
  const canAsk = !busy && ids.length > 0 && models.hubStatus.aiEnabled;
  const clearError = useCallback(() => setError(''), []);

  async function submit(text = question) {
    const prompt = text.trim();
    if (!canAsk || !prompt || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const request = { id: crypto.randomUUID(), question: prompt };
    setPending(request);
    setError('');
    preview.finish();
    setStreamStatus('');
    const fromDraft = text === question;
    if (fromDraft) setQuestion('');
    const history = historyRequest(turns, turns.length, COLLECTION_EXCERPT);
    const { requestModel, requestEffort, usageEnabled } = models;
    const recordUsage=models.beginUsage();
    let thinking = '', done = false, showingStatus = false;
    try {
      const response = await hubRequest('/v1/collections/research', token, {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({
          collectionId, ids, mode: 'ask', question: prompt, history, english: locale === 'en',
          model: requestModel || undefined, reasoningEffort: requestEffort, cliUsage: usageEnabled || undefined,
        }),
      });
      await consumeSSE<SynthesizeEvent>(response, event => {
        if (controller.signal.aborted) return false;
        if (event.type === 'error') throw Error(event.message);
        if (event.type === 'usage') recordUsage(event.usage);
        if (event.type === 'status') { showingStatus = true; setStreamStatus(event.text); }
        if (event.type === 'thinking' || event.type === 'delta') {
          if (event.type === 'thinking') thinking += event.text;
          if (showingStatus) { showingStatus = false; setStreamStatus(''); }
          preview.append(event.type, event.text);
        }
        if (event.type === 'done' && event.evidence) {
          const result = { ...event.evidence, ...request, answer: event.note, thinking, durationMs: event.durationMs };
          setThread({ scope, turns: [...turns, result] });
          recordUsage();
          done = true;
          return false;
        }
      });
      if (!done) throw Error(L(locale, '响应已中断，请重试', 'Interrupted. Try again.'));
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message);
    } finally {
      preview.finish();
      if (!done && fromDraft) setQuestion(next => next || text);
      active.current = undefined;
      setPending(undefined);
    }
  }

  async function save(result: ResearchResult) {
    if (busy || !turns.includes(result)) return;
    setSaving(true);
    setError('');
    try {
      const body = researchMarkdown(result.answer, result.citations, locale === 'en');
      const {reading} = await api<{reading: Reading}>('/v1/notes', token, {
        title: result.question.slice(0, 120), collection: path, initial: {body, collectionId},
      });
      return reading;
    } catch (err) { setError((err as Error).message); }
    finally { setSaving(false); }
  }
  return { question, setQuestion, turns, pending, error, preview, streamStatus, running, saving, busy, canAsk,
    submit, save, stop: () => active.current?.abort(), clearError };
}
