import type { AgentSession } from "@earendil-works/pi-coding-agent";

// These fields precede conversation history in the provider's cached prompt.
const PREFIX_FIELDS = [
  "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options",
] as const;

export type ForkCache = {
  provider: string;
  model: string;
  api: string;
  systemPrompt: string;
  activeToolNames: string[];
  fields: Record<string, unknown>;
  systemMessages: unknown[];
};

function isResponsesModel(model: any) {
  return ["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model?.api);
}

function matchesModel(cache: ForkCache, model: any) {
  return cache.provider === model?.provider && cache.model === model?.id && cache.api === model?.api;
}

function systemPrefixLength(input: any[]) {
  let length = 0;
  while (input[length]?.role === "system" || input[length]?.role === "developer") length++;
  return length;
}

export function captureForkCache(payload: any, model: any, systemPrompt: string, activeToolNames: string[]): ForkCache | undefined {
  if (!isResponsesModel(model) || !Array.isArray(payload?.input)) return undefined;
  const fields: Record<string, unknown> = {};
  for (const key of PREFIX_FIELDS) {
    if (Object.hasOwn(payload, key)) fields[key] = payload[key];
  }
  return structuredClone({
    provider: model.provider, model: model.id, api: model.api,
    systemPrompt, activeToolNames,
    fields,
    systemMessages: payload.input.slice(0, systemPrefixLength(payload.input)),
  });
}

export function applyForkCache(payload: any, model: any, cache: ForkCache) {
  if (!matchesModel(cache, model) || !Array.isArray(payload?.input)) return payload;
  const result = { ...payload };
  for (const key of PREFIX_FIELDS) {
    if (Object.hasOwn(cache.fields, key)) result[key] = structuredClone(cache.fields[key]);
    else delete result[key];
  }
  result.input = [
    ...structuredClone(cache.systemMessages),
    ...payload.input.slice(systemPrefixLength(payload.input)),
  ];
  return result;
}

export function installForkCache(session: AgentSession, cache: ForkCache) {
  const agent = session.agent;
  const onPayload = agent.onPayload;
  // Run after every child extension hook: before_agent_start and provider hooks
  // can otherwise rebuild the system prompt or schemas after resource loading.
  agent.onPayload = async (payload, model) => {
    const transformed = await onPayload?.(payload, model);
    return applyForkCache(transformed ?? payload, model, cache);
  };
  const stream = agent.streamFunction;
  agent.streamFunction = (model, context, options) => stream(model, matchesModel(cache, model)
    ? { ...context, systemPrompt: cache.systemPrompt }
    : context, options);
}
