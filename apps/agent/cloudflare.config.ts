import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "think-agent",
		compatibilityDate: "2026-12-16",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		// No public endpoint: the cron trigger is the only way in.
		workersDev: false,
		previewUrls: false,
		triggers: [triggers.scheduled({ schedule: "* * * * *" })],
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
		},
	},
});
