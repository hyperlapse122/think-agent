import { createAnthropic } from "@ai-sdk/anthropic";
import { createAI } from "agents/models/ai-sdk";

const GATEWAY_ID = "think-agent";

/** The Anthropic key is stored on the gateway; the placeholder is stripped. */
export function createModel(ai: Ai) {
	const anthropic = createAnthropic({ apiKey: "cloudflare" });
	return createAI({ binding: ai, gateway: GATEWAY_ID })(anthropic("claude-sonnet-5-6"));
}
