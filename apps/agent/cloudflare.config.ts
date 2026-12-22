import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "think-agent",
		compatibilityDate: "2026-12-16",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		workersDev: true,
		previewUrls: false,
		observability: {
			enabled: true,
			logs: { enabled: true },
			// Traces record request URLs, and Telegram's URLs contain the bot token.
			traces: { enabled: false },
		},
		exports: {
			Assistant: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			AI: bindings.ai({ dev: { remote: true } }),
			TELEGRAM_BOT_TOKEN: bindings.secret(),
			TELEGRAM_OWNER_ID: bindings.secret(),
			TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
		},
	},
});
