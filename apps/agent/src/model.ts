import { createAnthropic } from "@ai-sdk/anthropic";
import { routeModel } from "@h82/models";
import { createAI } from "agents/models/ai-sdk";
import { wrapLanguageModel } from "ai";
import { fallbackRoutes } from "./fallback-routes.ts";
import { deploymentModels } from "./model-settings.ts";
import { meterCalls } from "./runs.ts";
import type { AuxiliaryPurpose, Meter } from "./runs.ts";

/** The Anthropic key is stored on the gateway; the placeholder is stripped. */
export function primaryModel(gateway: ReturnType<typeof createAI>, modelId: string) {
	return gateway(createAnthropic({ apiKey: "cloudflare" })(modelId));
}

function anthropicFallback(gateway: ReturnType<typeof createAI>, modelId: string) {
	return wrapLanguageModel({
		model: primaryModel(gateway, modelId),
		middleware: {
			specificationVersion: "v4",
			async transformParams({ params }) {
				const { anthropic, ...otherOptions } = params.providerOptions ?? {};
				const { effort: _, ...options } = anthropic ?? {};
				return { ...params, providerOptions: { ...otherOptions, anthropic: options } };
			},
		},
	});
}

export function createModel(
	env: Env,
	meter: Meter,
	selection = deploymentModels(env),
	purpose?: AuxiliaryPurpose,
	singleGatewayAttempt = false,
) {
	const gateway = createAI({
		binding: env.AI,
		gateway:
			purpose === "skill review" || singleGatewayAttempt
				? { id: env.AI_GATEWAY_ID, retries: { maxAttempts: 1 } }
				: env.AI_GATEWAY_ID,
	});
	const workers = selection.provider === "workers-ai";
	const model = workers
		? gateway.languageModel(selection.primary)
		: primaryModel(gateway, selection.primary);
	return routeModel(model, {
		fallbacks: fallbackRoutes(env, selection).map(({ id, provider, tools }) => ({
			model: provider === "workers-ai" ? gateway.languageModel(id) : anthropicFallback(gateway, id),
			capabilities: new Set(tools ? ["tools"] : []),
		})),
		maxOutputTokens: env.ASSISTANT_MAX_OUTPUT_TOKENS
			? Number(env.ASSISTANT_MAX_OUTPUT_TOKENS)
			: undefined,
		meter: meterCalls(meter, purpose),
	});
}
