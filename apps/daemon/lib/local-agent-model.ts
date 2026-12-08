import { createModels, createProvider, type FetchFunction } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

import { localServiceUrl } from "./local-service-url.ts";

const LOCAL_AGENT_PROVIDER = "alfred-local";

export interface LocalAgentModel {
  baseUrl: string;
  modelId: string;
}

export function createLocalAgentModel(config: LocalAgentModel) {
  const baseUrl = localServiceUrl(config.baseUrl, "http:", "The local Agent model");
  const modelId = config.modelId.trim();
  if (!modelId) throw new Error("The local Agent model requires a model ID.");

  const fetchLocal: FetchFunction = (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin !== baseUrl.origin) {
      return Promise.reject(new Error("Local Agent inference must stay on the daemon host."));
    }
    return fetch(input, { ...init, redirect: "error" });
  };
  const api = openAICompletionsApi();
  const provider = createProvider({
    id: LOCAL_AGENT_PROVIDER,
    auth: {
      apiKey: {
        name: "Local model",
        resolve: () => Promise.resolve({ auth: { apiKey: "local" } }),
      },
    },
    models: [
      {
        id: modelId,
        name: modelId,
        provider: LOCAL_AGENT_PROVIDER,
        api: "openai-completions",
        baseUrl: baseUrl.href.replace(/\/$/, ""),
        input: ["text"],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16_384,
        maxTokens: 2_048,
        compat: { supportsDeveloperRole: false, supportsStore: false },
      },
    ],
    api: {
      stream: (model, context, options) =>
        api.stream(model, context, { ...options, fetch: fetchLocal }),
      streamSimple: (model, context, options) =>
        api.streamSimple(model, context, { ...options, fetch: fetchLocal }),
    },
  });
  const models = createModels();
  models.setProvider(provider);
  return { models, ref: { provider: LOCAL_AGENT_PROVIDER, modelId } };
}
