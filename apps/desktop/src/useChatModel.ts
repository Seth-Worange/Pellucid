import { chatModelOptions } from '../../../shared/chat-model.ts';
import { useEffect, useState } from 'react';
import { isCliProtocol, type CliUsage, type HubStatus, type ReasoningEffort } from '../../../shared/protocol.ts';
import { useCliUsageEnabled } from './CliUsage.tsx';
import { desktopBridge } from './desktop-bridge.ts';
import { api } from './hub-client.ts';

export type ChatModel = ReturnType<typeof useChatModel>;

export function useChatModel(hubStatus: HubStatus, token: string, onStatusChange: (s: HubStatus) => void) {
  const [activeModel, setActiveModel] = useState(() => hubStatus.aiModel || '');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => hubStatus.aiReasoningEffort ?? 'auto');

  useEffect(() => {
    if (hubStatus.aiModel) setActiveModel(hubStatus.aiModel);
  }, [hubStatus.aiModel]);

  useEffect(() => {
    if (hubStatus.aiReasoningEffort) setReasoningEffort(hubStatus.aiReasoningEffort);
  }, [hubStatus.aiReasoningEffort]);
  const usageChoice = useCliUsageEnabled();
  const usageEnabled = isCliProtocol(hubStatus.aiProtocol) && usageChoice;
  const [cliUsage, setCliUsage] = useState<CliUsage>();
  useEffect(() => { setCliUsage(undefined); }, [usageEnabled, hubStatus.aiProtocol, activeModel]);

  async function refreshUsage(signal: AbortSignal) {
    const protocol = hubStatus.aiProtocol;
    if (!usageEnabled || !isCliProtocol(protocol)) return;
    if (!cliUsage?.sampleId && protocol !== 'codex-cli') return true;
    const params = new URLSearchParams({protocol});
    if (cliUsage?.sampleId) params.set('sampleId', cliUsage.sampleId);
    const update = await api<CliUsage>('/v1/ai/cli-usage?' + params, token, undefined, 'GET', signal);
    signal.throwIfAborted();
    // A newer stream event, new question or conversation switch wins over an older read.
    if (update.context?.used !== undefined && (update.context.used !== cliUsage?.context?.used || update.context.limit !== cliUsage?.context?.limit)
      || update.turnInput !== undefined && update.turnInput !== cliUsage?.turnInput
      || update.windows && JSON.stringify(update.windows) !== JSON.stringify(cliUsage?.windows)) {
      setCliUsage(current => current === cliUsage ? {...current, ...update} : current);
    }
    return protocol !== 'codex-cli' || !!update.windows?.length;
  }

  function persist(change: {aiModel?: string; aiReasoningEffort?: ReasoningEffort}) {
    if (desktopBridge) {
      void api<{ status: HubStatus }>('/v1/settings', token, change, 'PUT')
        .then(res => onStatusChange(res.status))
        .catch(() => {});
    }
  }
  const options = chatModelOptions(hubStatus, activeModel, reasoningEffort);
  return {
    activeModel, hubStatus, reasoningEffort, ...options,
    usageEnabled, setCliUsage, refreshUsage, usage: usageChoice ? (usageEnabled ? cliUsage ?? null : 'inactive' as const) : undefined,
    onSelectModel(modelId: string) {
      setActiveModel(modelId);
      persist({ aiModel: modelId });
    },
    onChangeReasoningEffort(effort: ReasoningEffort) {
      setReasoningEffort(effort);
      persist({ aiReasoningEffort: effort });
    },
  };
}
