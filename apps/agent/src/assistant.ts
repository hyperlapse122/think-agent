import { Think } from "@cloudflare/think";
import type { Session, TurnConfig } from "@cloudflare/think";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { createCompactFunction } from "agents/sessions";
import { generateText } from "ai";
import { createModel } from "./model.ts";
import { getUpdates, isFromOwner } from "./telegram.ts";

const TELEGRAM_OFFSET_KEY = "telegram:offset";
const COMPACT_AFTER_TOKENS = 60_000;

export class Assistant extends Think<Env> {
	// MCP tools will sit behind one gated tool, so that adding a server never
	// changes the tool list and the prompt cache survives.
	override includeMcpTools = false;
	// Shortening old tool results rewrites the cached prefix. Compaction bounds the history instead.
	override truncationStep = Number.POSITIVE_INFINITY;

	// Only pollTelegram knows this, so no other request can pose as Telegram.
	readonly #ingressToken = crypto.randomUUID();

	override getModel() {
		return createModel(this.env.AI);
	}

	override getSystemPrompt() {
		return "You are the user's personal assistant. Answer briefly, in the language the user writes in.";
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

	override beforeTurn(): TurnConfig {
		return {
			activeTools: ["set_context"],
			maxOutputTokens: 16_000,
			providerOptions: {
				anthropic: { effort: "medium", cacheControl: { type: "ephemeral" } },
			},
		};
	}

	override getMessengers() {
		return {
			telegram: telegramMessenger({
				token: this.env.TELEGRAM_BOT_TOKEN,
				userName: "think_agent",
				secretToken: this.#ingressToken,
				conversation: "self",
			}),
		};
	}

	/** Feeds the owner's Telegram messages to Think's own webhook route until `deadline`. */
	async pollTelegram(deadline: number): Promise<void> {
		let secondsLeft = Math.floor((deadline - Date.now()) / 1000);
		while (secondsLeft > 0) {
			const offset = await this.ctx.storage.get<number>(TELEGRAM_OFFSET_KEY);
			for (const update of await getUpdates(this.env.TELEGRAM_BOT_TOKEN, offset, secondsLeft)) {
				if (isFromOwner(update, this.env.TELEGRAM_OWNER_ID)) {
					const response = await this.onRequest(
						new Request("https://assistant/messengers/telegram/webhook", {
							method: "POST",
							headers: { "x-telegram-bot-api-secret-token": this.#ingressToken },
							body: JSON.stringify(update),
						}),
					);
					if (!response.ok) {
						throw new Error(`Telegram update ${update.update_id} rejected: ${response.status}`);
					}
				}
				await this.ctx.storage.put(TELEGRAM_OFFSET_KEY, update.update_id + 1);
			}
			secondsLeft = Math.floor((deadline - Date.now()) / 1000);
		}
	}
}
