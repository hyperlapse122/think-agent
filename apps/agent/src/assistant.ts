import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { Think } from "@cloudflare/think";
import type { Session, TurnConfig } from "@cloudflare/think";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { createCompactFunction } from "agents/sessions";
import { webFetchTool } from "agents/webfetch/ai-sdk";
import { webSearchTool } from "agents/websearch/ai-sdk";
import { generateText } from "ai";
import { createModel } from "./model.ts";
import { createBrowserWebFetch } from "./web-fetch.ts";

const COMPACT_AFTER_TOKENS = 60_000;

export class Assistant extends Think<Env> {
	// MCP tools will sit behind one gated tool, so that adding a server never
	// changes the tool list and the prompt cache survives.
	override includeMcpTools = false;
	// Shortening old tool results rewrites the cached prefix. Compaction bounds the history instead.
	override truncationStep = Number.POSITIVE_INFINITY;
	override workspace = new Workspace({
		storage: this.ctx.storage,
		git: createGitClient(),
		// Without an identity, a commit fails with an exit code that code can overlook.
		defaultGitIdentity: { name: "Assistant", email: "assistant@example.invalid" },
		backends: [
			new CodemodeBackend({
				loader: this.env.LOADER,
				modules: { "codemode:git": createGitModule() },
			}),
		],
	});

	override getModel() {
		return createModel(this.env);
	}

	override getSystemPrompt() {
		return [
			"You are the user's personal assistant. Answer briefly, in the language the user writes in.",
			"Keep documents, lists, and drafts the user wants to keep in files under /workspace.",
			"Use memory only for short, lasting facts and preferences.",
		].join(" ");
	}

	override configureContext() {
		return [
			{
				label: "memory",
				description: "Lasting facts and preferences about the user",
				maxTokens: 2000,
			},
		];
	}

	override configureSession(session: Session) {
		return session
			.onCompaction(
				createCompactFunction({
					summarize: async (prompt) =>
						(await generateText({ model: this.getModel(), prompt, maxOutputTokens: 16_000 })).text,
				}),
			)
			.compactAfter(COMPACT_AFTER_TOKENS);
	}

	override getTools() {
		return {
			web_search: webSearchTool({
				binding: this.env.AI,
				gateway: this.env.AI_GATEWAY_ID,
				provider: "exa",
				// Naming the alias makes a missing key fail, instead of billing AI Gateway credits.
				byokAlias: "default",
			}),
			web_fetch: webFetchTool({
				source: createBrowserWebFetch({ browser: this.env.BROWSER, ai: this.env.AI }),
			}),
		};
	}

	override beforeTurn(): TurnConfig {
		return {
			activeTools: [
				"set_context",
				"web_search",
				"web_fetch",
				"read",
				"ls",
				"find",
				"grep",
				"write",
				"edit",
				"delete",
				"exec",
			],
			maxOutputTokens: 16_000,
			providerOptions: {
				anthropic: { effort: this.env.ASSISTANT_EFFORT, cacheControl: { type: "ephemeral" } },
			},
		};
	}

	override getMessengers() {
		return {
			telegram: telegramMessenger({
				token: this.env.TELEGRAM_BOT_TOKEN,
				userName: "think_agent",
				secretToken: this.env.TELEGRAM_WEBHOOK_SECRET,
				conversation: "self",
			}),
		};
	}
}
