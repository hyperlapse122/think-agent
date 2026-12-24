import { z } from "zod";

function isTimeZone(name: string) {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: name });
		return true;
	} catch {
		return false;
	}
}

const price = z.number().nonnegative();
/** US dollars for a million tokens, by model ID. */
const pricesSchema = z.record(
	z.string(),
	z.strictObject({ input: price, cached: price, output: price }),
);

const schema = z.object({
	WORKER_NAME: z.string().default("think-agent"),
	PUBLIC_HOSTNAME: z
		.string()
		.regex(
			/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u,
			"Not a host name such as agent.example.com",
		)
		.optional(),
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
		.default("personal"),
	SECOND_BRAIN_WORKER: z.string().default("second-brain"),
	RUN_TOKEN_BUDGET: z.coerce.number().int().positive().default(1_000_000),
	DAILY_TOKEN_BUDGET: z.coerce.number().int().positive().default(5_000_000),
	SKILL_REVIEW_TOKEN_BUDGET: z.coerce.number().int().nonnegative().default(0),
	MODEL_PRICES: z
		.string()
		.default("{}")
		.transform((text, context) => {
			try {
				return pricesSchema.parse(JSON.parse(text));
			} catch {
				context.addIssue("Not JSON of the form in infra/.env.example");
				return z.NEVER;
			}
		}),
	WEB_SEARCH_FALLBACK: z.enum(["ceramic", "linkup"]).optional(),
	CONVERSATION_RETENTION_DAYS: z.coerce.number().int().positive().optional(),
	OWNER_QUIET_HOURS: z
		.string()
		.regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, "Not a range such as 22:00-07:00")
		.optional(),
	TELEGRAM_OWNER_MEDIA: z.enum(["true", "false"]).default("false"),
	TRANSCRIPTION_MODEL: z.string().default("scribe_v3"),
	SPEECH_MODEL: z.string().default("eleven_v4_turbo"),
	// George, one of the voices that every ElevenLabs plan can use through the API.
	SPEECH_VOICE: z
		.string()
		.regex(/^[A-Za-z0-9]+$/, "Not an ElevenLabs voice ID")
		.default("JBFqnCBsd6RMkjVDRZzb"),
	OWNER_TIME_ZONE: z
		.string()
		.default("UTC")
		.refine(isTimeZone, "Not an IANA time zone name, such as UTC or Europe/London"),
});

/** Reads the settings from environment variables. An empty variable counts as unset. */
export function readSettings(env: Record<string, string | undefined>) {
	return schema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
}
