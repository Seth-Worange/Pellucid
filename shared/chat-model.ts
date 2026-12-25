import { CLI_DEFAULT_MODEL_LABELS, isCliProtocol, reasoningProfile, type HubStatus, type ReasoningEffort } from './protocol.ts';

export function chatModelOptions(hubStatus: HubStatus, activeModel: string, reasoningEffort: ReasoningEffort) {
  const activeProtocol = hubStatus.aiProtocol;
  const requestModel = isCliProtocol(activeProtocol) && activeModel === CLI_DEFAULT_MODEL_LABELS[activeProtocol] ? '' : activeModel;
  const requestEfforts = hubStatus.aiFavoriteModels?.find(option => option.id === activeModel)?.capabilities?.reasoningEfforts
    ?? (activeModel === hubStatus.aiModel ? hubStatus.aiModelCapabilities?.reasoningEfforts : undefined)
    ?? reasoningProfile(activeProtocol, activeModel)?.levels;
  const requestEffort = requestEfforts?.includes(reasoningEffort) ? reasoningEffort : 'auto';
  return {requestModel, requestEffort, effortLevels: requestEfforts};
}
