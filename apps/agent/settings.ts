import { z } from "zod";

function isTimeZone(name: string) {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: name });
		return true;
	} catch {
		return false;
	}
}

const schema = z.object({
	WORKER_NAME: z.string().default("think-agent"),
	AI_GATEWAY_ID: z.string().default("think-agent"),
	ASSISTANT_MODEL: z.string().default("claude-sonnet-5-6"),
	ASSISTANT_FALLBACK_MODEL: z
		.string()
		.regex(/^@(?:cf|hf)\/[^/]+\/[^/]+$/)
		.optional(),
	ASSISTANT_FALLBACK_TOOLS: z.enum(["true", "false"]).default("false"),
	ASSISTANT_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().optional(),
	ASSISTANT_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
	MEMORY_ENABLED: z
		.enum(["true", "false"])
		.default("true")
		.transform((value) => value === "true"),
	SECOND_BRAIN_CONTEXT_WORKSPACE: z
		.string()
		.max(64)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.optional(),
	SECOND_BRAIN_WORKER: z.string().default("second-brain"),
	TELEGRAM_OWNER_MEDIA: z.enum(["true", "false"]).default("false"),
	OWNER_TIME_ZONE: z
		.string()
		.default("UTC")
		.refine(isTimeZone, "Not an IANA time zone name, such as UTC or Europe/London"),
});

/** Reads the settings from environment variables. An empty variable counts as unset. */
export function readSettings(env: Record<string, string | undefined>) {
	return schema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
}
