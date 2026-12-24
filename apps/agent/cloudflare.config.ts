import { existsSync } from "node:fs";
import { bindings, defineConfig, exports } from "cf/config";
import { readSettings } from "./settings.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// cf passes .env to the Worker in development, but not to this file.
if (existsSync(".env")) {
	process.loadEnvFile(".env");
}
const settings = readSettings(process.env);

export default defineConfig({
	worker: {
		name: settings.WORKER_NAME,
		compatibilityDate: "2026-12-16",
		compatibilityFlags: ["nodejs_compat", "enable_abortsignal_rpc"],
		entrypoint,
		workersDev: true,
		// A list only when set, so that a Worker without a domain has no such key.
		...(settings.PUBLIC_HOSTNAME && { domains: [settings.PUBLIC_HOSTNAME] }),
		previewUrls: false,
		observability: {
			enabled: true,
			logs: { enabled: true },
			// Traces record request URLs, and Telegram's URLs contain the bot token.
			traces: { enabled: false },
		},
		exports: {
			ApprovalSmoke: exports.durableObject({ storage: "sqlite" }),
			Assistant: exports.durableObject({ storage: "sqlite" }),
			CheckpointSmoke: exports.durableObject({ storage: "sqlite" }),
			ModelSmoke: exports.durableObject({ storage: "sqlite" }),
			EventSmoke: exports.durableObject({ storage: "sqlite" }),
			FallbackCanary: exports.durableObject({ storage: "sqlite" }),
			SkillSmoke: exports.durableObject({ storage: "sqlite" }),
			TranscriptSmoke: exports.durableObject({ storage: "sqlite" }),
			ConversationSmoke: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			AI: bindings.ai({ dev: { remote: true } }),
			// Remote in development too, so the model never drives a Chrome on the developer's network.
			BROWSER: bindings.browser({ dev: { remote: true } }),
			LOADER: bindings.workerLoader(),
			SOUL: bindings.r2({ name: `${settings.WORKER_NAME}-soul` }),
			// Left out when memory is off, and the Worker checks only whether it is there.
			SECOND_BRAIN:
				settings.MEMORY_ENABLED &&
				bindings.worker({
					worker: settings.SECOND_BRAIN_WORKER,
					exportName: "ThinkAgentEntrypoint",
					dev: { remote: true },
				}),
			RELEASE_SHA: bindings.text(process.env.GITHUB_SHA ?? "local"),
			SECOND_BRAIN_CONTEXT_WORKSPACE: bindings.text(settings.SECOND_BRAIN_CONTEXT_WORKSPACE),
			AI_GATEWAY_ID: bindings.text(settings.AI_GATEWAY_ID),
			ASSISTANT_EFFORT: bindings.text(settings.ASSISTANT_EFFORT),
			ASSISTANT_MODEL: bindings.text(settings.ASSISTANT_MODEL),
			ASSISTANT_FALLBACK_MODEL: bindings.text(settings.ASSISTANT_FALLBACK_MODEL ?? ""),
			ASSISTANT_FALLBACK_TOOLS: bindings.text(settings.ASSISTANT_FALLBACK_TOOLS),
			ASSISTANT_FALLBACK_ROUTES: bindings.json(settings.ASSISTANT_FALLBACK_ROUTES ?? null),
			ASSISTANT_MAX_OUTPUT_TOKENS: bindings.text(
				String(settings.ASSISTANT_MAX_OUTPUT_TOKENS ?? ""),
			),
			RUN_TOKEN_BUDGET: bindings.text(String(settings.RUN_TOKEN_BUDGET)),
			DAILY_TOKEN_BUDGET: bindings.text(String(settings.DAILY_TOKEN_BUDGET)),
			SKILL_REVIEW_TOKEN_BUDGET: bindings.text(String(settings.SKILL_REVIEW_TOKEN_BUDGET)),
			MODEL_PRICES: bindings.json(settings.MODEL_PRICES),
			WEB_SEARCH_FALLBACK: bindings.text(settings.WEB_SEARCH_FALLBACK ?? ""),
			CONVERSATION_RETENTION_DAYS: bindings.text(
				String(settings.CONVERSATION_RETENTION_DAYS ?? ""),
			),
			OWNER_QUIET_HOURS: bindings.text(settings.OWNER_QUIET_HOURS ?? ""),
			OWNER_TIME_ZONE: bindings.text(settings.OWNER_TIME_ZONE),
			TELEGRAM_OWNER_MEDIA: bindings.text(settings.TELEGRAM_OWNER_MEDIA),
			TRANSCRIPTION_MODEL: bindings.text(settings.TRANSCRIPTION_MODEL),
			SPEECH_MODEL: bindings.text(settings.SPEECH_MODEL),
			SPEECH_VOICE: bindings.text(settings.SPEECH_VOICE),
			TELEGRAM_BOT_TOKEN: bindings.secret(),
			TELEGRAM_OWNER_ID: bindings.secret(),
			TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
			OWNER_EVENT_SECRET: bindings.secret(),
			OWNER_CLIENT_SECRET: bindings.secret(),
			MCP_OAUTH_CLIENTS: bindings.secret(),
		},
	},
});
