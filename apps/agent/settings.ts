import { z } from "zod";

const schema = z.object({
	WORKER_NAME: z.string().default("think-agent"),
	AI_GATEWAY_ID: z.string().default("think-agent"),
	ASSISTANT_MODEL: z.string().default("claude-sonnet-5-6"),
	ASSISTANT_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
});

/** Reads the settings from environment variables. An empty variable counts as unset. */
export function readSettings(env: Record<string, string | undefined>) {
	return schema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
}
