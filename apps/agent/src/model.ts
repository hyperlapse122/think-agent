import { createAnthropic } from "@ai-sdk/anthropic";
import { routeModel } from "@h82/models";
import { createAI } from "agents/models/ai-sdk";

/** The Anthropic key is stored on the gateway; the placeholder is stripped. */
export function createModel(env: Env) {
	const anthropic = createAnthropic({ apiKey: "cloudflare" });
	const gateway = createAI({ binding: env.AI, gateway: env.AI_GATEWAY_ID });
	return routeModel(gateway(anthropic(env.ASSISTANT_MODEL)), {
		fallback: env.ASSISTANT_FALLBACK_MODEL
			? {
					model: gateway.languageModel(env.ASSISTANT_FALLBACK_MODEL),
					capabilities: new Set(env.ASSISTANT_FALLBACK_TOOLS === "true" ? ["tools"] : []),
				}
			: undefined,
		maxOutputTokens: env.ASSISTANT_MAX_OUTPUT_TOKENS
			? Number(env.ASSISTANT_MAX_OUTPUT_TOKENS)
			: undefined,
		recordUsage(model, usage) {
			console.log("Model usage", {
				provider: model.provider,
				model: model.modelId,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
			});
		},
	});
}
