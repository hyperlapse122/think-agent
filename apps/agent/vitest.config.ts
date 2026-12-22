import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			miniflare: {
				// Deployed Workers reach this class through ctx.exports; the test runner needs a binding.
				durableObjects: {
					MESSENGER_STATE: { className: "ThinkMessengerStateAgent", useSQLite: true },
				},
				bindings: {
					AI_GATEWAY_ID: "think-agent",
					TELEGRAM_BOT_TOKEN: "1:test",
					TELEGRAM_OWNER_ID: "42",
					TELEGRAM_WEBHOOK_SECRET: "test-secret",
				},
			},
		}),
	],
	// The first test starts the Worker, and its own waits alone can take 6.5 s.
	test: { testTimeout: 15_000 },
});
