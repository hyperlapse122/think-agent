import { createAnthropic } from "@ai-sdk/anthropic";
import { createAI } from "agents/models/ai-sdk";

/** The Anthropic key is stored on the gateway; the placeholder is stripped. */
export function createModel(env: Env) {
	const anthropic = createAnthropic({ apiKey: "cloudflare" });
	return createAI({ binding: env.AI, gateway: env.AI_GATEWAY_ID })(anthropic(env.ASSISTANT_MODEL));
}
