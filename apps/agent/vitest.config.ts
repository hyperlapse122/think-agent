import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import type { ModelSelection } from "./src/model-settings.ts";
import type { Prices } from "./src/runs.ts";
import type { ReleaseProfile } from "./test/tool-choice-provider.ts";
import {
	choiceModel,
	createReleaseLedger,
	maxOutput,
	releaseProvider,
} from "./test/tool-choice-provider.ts";

// cloudflare.config.ts also reads .env, and these tests need the default binding.
process.env.MEMORY_ENABLED = "true";
process.env.SECOND_BRAIN_WORKER = "second-brain";

const secondBrain = {
	name: "second-brain",
	modules: true,
	scriptPath: fileURLToPath(new URL("test/second-brain.fake.mjs", import.meta.url)),
	compatibilityDate: "2026-12-16",
};

function worker(
	config: boolean | string,
	workers: Array<typeof secondBrain> = [],
	ownerMedia = "false",
	extraBindings: Record<string, string | Prices | NonNullable<ModelSelection["fallbacks"]>> = {},
	serviceBindings: Record<string, (request: Request) => Promise<Response>> = {},
) {
	return cloudflareTest({
		config,
		remoteBindings: false,
		miniflare: {
			workers,
			serviceBindings,
			// Deployed Workers reach this class through ctx.exports; the test runner needs a binding.
			durableObjects: {
				MESSENGER_STATE: { className: "ThinkMessengerStateAgent", useSQLite: true },
				CONVERSATION: { className: "Conversation", useSQLite: true },
				APPROVAL_SMOKE_FACET: { className: "ApprovalSmokeFacet", useSQLite: true },
				CONVERSATION_SMOKE_FACET: { className: "ConversationSmokeFacet", useSQLite: true },
				REPORT_PROPOSAL_SMOKE_FACET: { className: "ReportProposalSmokeFacet", useSQLite: true },
				DELEGATE: { className: "Delegate", useSQLite: true },
			},
			bindings: {
				AI_GATEWAY_ID: "think-agent",
				SECOND_BRAIN_CONTEXT_WORKSPACE: "personal",
				// UTC+14, so its date often differs from the date in UTC.
				OWNER_TIME_ZONE: "Pacific/Kiritimati",
				TELEGRAM_BOT_TOKEN: "1:test",
				TELEGRAM_OWNER_MEDIA: ownerMedia,
				TELEGRAM_OWNER_ID: "42",
				TELEGRAM_WEBHOOK_SECRET: "test-secret",
				OWNER_EVENT_SECRET: "event-secret",
				OWNER_CLIENT_SECRET: "client-secret",
				MCP_OAUTH_CLIENTS: JSON.stringify({
					// With a slash that the server's issuer lacks.
					"https://auth-registered.test/": { client_id: "by-hand", client_secret: "hush" },
					"https://github.com/login/oauth": { client_id: "app", client_secret: "fake-secret" },
				}),
				...extraBindings,
			},
		},
	});
}

// The first test starts the Worker, and its own waits alone can take 6.5 s.
const testTimeout = 15_000;
const live = process.env.TOOL_CHOICE_LIVE === "1";
const releaseLedger = createReleaseLedger();
const releaseModel = {
	ASSISTANT_MODEL: choiceModel,
	ASSISTANT_EFFORT: "low",
	ASSISTANT_FALLBACK_MODEL: "",
	ASSISTANT_MAX_OUTPUT_TOKENS: String(maxOutput),
};
const liveEnv = { TOOL_CHOICE_LIVE: live ? "1" : "" };
const provider = (
	profile: ReleaseProfile,
): Record<string, (request: Request) => Promise<Response>> =>
	live
		? {
				TOOL_CHOICE_PROVIDER: releaseProvider(
					process.env.TOOL_CHOICE_ANTHROPIC_KEY,
					releaseLedger,
					profile,
				),
			}
		: {};

export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						config: false,
						remoteBindings: false,
						miniflare: {
							compatibilityDate: "2026-12-16",
							workerLoaders: { LOADER: {} },
							bindings: { HOST_SECRET: "synthetic-host-secret" },
							r2Buckets: ["SOUL"],
							serviceBindings: {
								HOST_CALLBACK: () => new Response("synthetic-host-callback"),
							},
						},
					}),
				],
				test: {
					name: "plugin-isolation",
					include: ["test/plugin-isolation.test.ts"],
					globalSetup: "test/plugin-isolation.setup.ts",
					testTimeout,
				},
			},
			{
				test: {
					name: "models",
					include: [
						"test/model.test.ts",
						"test/capability-issues.test.ts",
						"test/tool-choice-provider.test.ts",
					],
				},
			},
			{
				plugins: [
					worker(true, [secondBrain], "false", {
						RELEASE_SHA: "0123456789abcdef0123456789abcdef01234567",
					}),
				],
				test: {
					name: "memory",
					include: [
						"test/telegram.test.ts",
						"test/smoke.test.ts",
						"test/document-smoke.test.ts",
						"test/text-attachment-smoke.test.ts",
						"test/web-policy-smoke.test.ts",
						"test/goal-smoke.test.ts",
						"test/monitor-history-smoke.test.ts",
						"test/delivery-safety-smoke.test.ts",
						"test/command-routing-smoke.test.ts",
						"test/report-proposal-smoke.test.ts",
						"test/plugin-manifest.test.ts",
						"test/skill-review-smoke.test.ts",
						"test/job-smoke.test.ts",
						"test/capability-chat.test.ts",
						"test/telegram-restarts.test.ts",
						"test/channels.test.ts",
						"test/second-brain.test.ts",
						"test/scoped-memory.test.ts",
						"test/soul.test.ts",
						"test/prompt-refresh.test.ts",
						"test/skills.test.ts",
						"test/scheduled-skills.test.ts",
						"test/recurring-reminders.test.ts",
						"test/reminder-edits.test.ts",
						"test/manual-reminders.test.ts",
						"test/report-budgets.test.ts",
						"test/report-proposals.test.ts",
						"test/report-models.test.ts",
						"test/report-tools.test.ts",
						"test/skill-consolidation.test.ts",
						"test/learn.test.ts",
						"test/client.test.ts",
						"test/browser.test.ts",
						"test/status.test.ts",
						"test/run-guardrails.test.ts",
						"test/goal-ledger.test.ts",
						"test/owner-goals.test.ts",
						"test/doctor.test.ts",
						"test/approvals.test.ts",
						"test/conversations.test.ts",
						"test/task-list.test.ts",
						"test/context.test.ts",
						"test/web-tool-policy.test.ts",
						"test/manual-compaction.test.ts",
						"test/delegate.test.ts",
						"test/delegate-files.test.ts",
						"test/watchdog.test.ts",
						"test/delegate-skills.test.ts",
						"test/monitors.test.ts",
						"test/deliveries.test.ts",
						"test/migrate.test.ts",
						"test/checkpoints.test.ts",
						"test/transcript.test.ts",
						"test/owner-search.test.ts",
						"test/mcp.test.ts",
						"test/mcp-discovery.test.ts",
						"test/mcp-oauth.test.ts",
						"test/mcp-github-oauth.test.ts",
						"test/menus.test.ts",
						"test/model-menu.test.ts",
						"test/model-smoke.test.ts",
						"test/compaction-menu.test.ts",
						"test/mcp-skills.test.ts",
						"test/events.test.ts",
					],
					testTimeout,
				},
			},
			{
				plugins: [
					worker(true, [secondBrain], "false", {
						RELEASE_SHA: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
						ASSISTANT_FALLBACK_MODEL: "@cf/zai-org/glm-5.3",
						MODEL_PRICES: { "@cf/zai-org/glm-5.3": { input: 10, cached: 1, output: 10 } },
					}),
				],
				test: {
					name: "fallback-canary",
					include: ["test/fallback-canary.test.ts", "test/compaction.test.ts"],
					testTimeout,
				},
			},
			{
				plugins: [
					worker(true, [secondBrain], "false", {
						SKILL_REVIEW_TOKEN_BUDGET: "12000",
						ASSISTANT_FALLBACK_ROUTES: [
							{ provider: "anthropic", id: "claude-review-fallback", tools: false },
							{ provider: "workers-ai", id: "@cf/test/review-fallback", tools: false },
						],
						MODEL_PRICES: {
							"claude-review-fallback": { input: 1, cached: 1, output: 1 },
							"@cf/test/review-fallback": { input: 1, cached: 1, output: 1 },
						},
					}),
				],
				test: { name: "skill-review", include: ["test/skill-review.test.ts"], testTimeout },
			},
			{
				plugins: [worker(true, [secondBrain], "false", { OWNER_TIME_ZONE: "America/New_York" })],
				test: {
					name: "reminder-reschedule-dst",
					include: ["test/reminder-reschedule-dst.test.ts"],
					testTimeout,
				},
			},
			{
				plugins: [worker(true, [secondBrain], "true")],
				test: { name: "owner-media", include: ["test/owner-media.test.ts"], testTimeout },
			},
			{
				plugins: [
					worker("test/memory-off.config.ts", [], "false", releaseModel, provider("toolChoice")),
				],
				test: {
					name: "tool-choice",
					include: ["test/tool-choice.test.ts"],
					env: liveEnv,
					sequence: { groupOrder: 0 },
				},
			},
			{
				plugins: [
					worker("test/memory-off.config.ts", [], "false", releaseModel, provider("skill")),
				],
				test: {
					name: "skill-use",
					include: ["test/skill-use.test.ts"],
					env: liveEnv,
					sequence: { groupOrder: 1 },
				},
			},
			{
				plugins: [
					worker(
						true,
						[secondBrain],
						"false",
						{ ...releaseModel, SECOND_BRAIN_CONTEXT_WORKSPACE: "release-fixture" },
						provider("memory"),
					),
				],
				test: {
					name: "memory-recall",
					include: ["test/memory-recall.test.ts"],
					env: liveEnv,
					sequence: { groupOrder: 2 },
				},
			},
			{
				plugins: [
					worker(
						true,
						[secondBrain],
						"false",
						{ ...releaseModel, SECOND_BRAIN_CONTEXT_WORKSPACE: "release-fixture" },
						provider("correction"),
					),
				],
				test: {
					name: "memory-correction",
					include: ["test/memory-correction.test.ts"],
					env: liveEnv,
					sequence: { groupOrder: 3 },
				},
			},
			{
				plugins: [
					worker("test/memory-off.config.ts", [], "false", releaseModel, provider("delegation")),
				],
				test: {
					name: "release-delegation",
					include: ["test/release-delegation.test.ts"],
					env: liveEnv,
					sequence: { groupOrder: 4 },
				},
			},
			{
				plugins: [
					worker("test/memory-off.config.ts", [], "false", {
						OWNER_CLIENT_SECRET: "",
						ASSISTANT_FALLBACK_MODEL: "@cf/test/fallback",
					}),
				],
				test: { name: "memory-off", include: ["test/memory-off.test.ts"], testTimeout },
			},
		],
	},
});
