import { createAnthropic } from "@ai-sdk/anthropic";
import { routeModel } from "@h82/models";
import { createAI } from "agents/models/ai-sdk";
import { deploymentModels } from "./model-settings.ts";
import { meterCalls } from "./runs.ts";
import type { AuxiliaryPurpose, Meter } from "./runs.ts";

/** The Anthropic key is stored on the gateway; the placeholder is stripped. */
export function primaryModel(gateway: ReturnType<typeof createAI>, modelId: string) {
	return gateway(createAnthropic({ apiKey: "cloudflare" })(modelId));
}

export function createModel(
	env: Env,
	meter: Meter,
	selection = deploymentModels(env),
	purpose?: AuxiliaryPurpose,
) {
	const gateway = createAI({ binding: env.AI, gateway: env.AI_GATEWAY_ID });
	return routeModel(primaryModel(gateway, selection.primary), {
		fallback: selection.fallback
			? {
					model: gateway.languageModel(selection.fallback.id),
					capabilities: new Set(selection.fallback.tools ? ["tools"] : []),
				}
			: undefined,
		maxOutputTokens: env.ASSISTANT_MAX_OUTPUT_TOKENS
			? Number(env.ASSISTANT_MAX_OUTPUT_TOKENS)
			: undefined,
		meter: meterCalls(meter, purpose),
	});
}
