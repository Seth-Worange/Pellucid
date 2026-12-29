import { CLI_DEFAULT_MODEL_LABELS, isCliProtocol, reasoningLevels, type HubStatus, type ReasoningEffort } from './protocol.ts';

export function chatModelOptions(hubStatus: HubStatus, activeModel: string, reasoningEffort: ReasoningEffort) {
  const activeProtocol = hubStatus.aiProtocol;
  const requestModel = isCliProtocol(activeProtocol) && activeModel === CLI_DEFAULT_MODEL_LABELS[activeProtocol] ? '' : activeModel;
  const caps = (activeModel === hubStatus.aiModel ? hubStatus.aiModelCapabilities : undefined)
    ?? hubStatus.aiFavoriteModels?.find(option => option.id === activeModel)?.capabilities;
  const requestEfforts = reasoningLevels(activeProtocol, activeModel, caps);
  const requestEffort = requestEfforts?.includes(reasoningEffort) ? reasoningEffort : 'auto';
  return {requestModel, requestEffort, effortLevels: requestEfforts};
}
