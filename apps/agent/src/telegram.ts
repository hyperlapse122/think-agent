import type { MessengerDefinition } from "@cloudflare/think/messengers";
import { isDirectOwner, routeOwnerMessage } from "@h82/channels";
import { z } from "zod";
import { GOAL_COMMAND } from "./owner-goals.ts";

export const TELEGRAM_WEBHOOK_PATH = "/messengers/telegram/webhook";
export const TELEGRAM_PROVIDER = "telegram";
export const TELEGRAM_MESSAGE_LIMIT = 4000;

const updateSchema = z.looseObject({
	update_id: z.number().optional(),
	message: z
		.looseObject({
			message_id: z.number(),
			date: z.number().optional(),
			text: z.string().optional(),
			caption: z.string().optional(),
			from: z.looseObject({ id: z.number() }).optional(),
			chat: z.looseObject({ id: z.number(), type: z.string() }),
		})
		.optional(),
});

export async function hasWebhookSecret(request: Request, secret: string): Promise<boolean> {
	return (
		!!secret && secretsMatch(request.headers.get("x-telegram-bot-api-secret-token") ?? "", secret)
	);
}

export async function secretsMatch(given: string, secret: string): Promise<boolean> {
	const encoder = new TextEncoder();
	// Hashing gives timingSafeEqual the equal lengths it needs.
	const [a, b] = await Promise.all(
		[given, secret].map((value) => crypto.subtle.digest("SHA-256", encoder.encode(value))),
	);
	return a !== undefined && b !== undefined && crypto.subtle.timingSafeEqual(a, b);
}

const callbackSchema = z.looseObject({
	update_id: z.number().optional(),
	callback_query: z.looseObject({
		id: z.string(),
		data: z.string(),
		from: z.looseObject({ id: z.number() }),
		message: z.looseObject({
			message_id: z.number().optional(),
			chat: z.looseObject({ type: z.string() }),
		}),
	}),
});

/** The owner's press on a button in the private chat. */
export function ownerPress(update: unknown, ownerId: string) {
	const press = callbackSchema.safeParse(update);
	if (!press.success) {
		return;
	}
	const { id, data, from, message } = press.data.callback_query;
	if (
		!isDirectOwner(
			{
				provider: TELEGRAM_PROVIDER,
				sender: from.id.toString(),
				direct: message.chat.type === "private",
			},
			{ provider: TELEGRAM_PROVIDER, sender: ownerId },
		)
	) {
		return;
	}
	return { id, data, messageId: message.message_id, updateId: press.data.update_id };
}

export function ownerMessage(update: unknown, ownerId: string) {
	const { message, update_id: updateId } = updateSchema.parse(update);
	if (!message) {
		return;
	}
	const route = routeOwnerMessage(
		{
			provider: TELEGRAM_PROVIDER,
			sender: message.from?.id.toString(),
			direct: message.chat.type === "private",
			text: message.text,
			caption: message.caption,
		},
		{ provider: TELEGRAM_PROVIDER, sender: ownerId },
	);
	if (!route) {
		return;
	}
	const text = message.text?.trim();
	return {
		...route,
		input:
			text ??
			(GOAL_COMMAND.test(message.caption?.trim() ?? "") ? message.caption?.trim() : undefined),
		capabilityInput: !("forward_origin" in message || "forward_date" in message) ? text : undefined,
		telegram: { updateId, sentAt: message.date },
		// As Think's Telegram adapter names it.
		message: `${message.chat.id}:${message.message_id}`,
	};
}

export type Buttons = Array<Array<{ text: string; callback_data: string }>>;

/** Escapes a `#62` that starts a line or list item. Telegram takes it for a heading, Markdown doesn't. */
function keepHashes(markdown: string) {
	let fence: string | undefined;
	return markdown
		.split("\n")
		.map((line) => {
			const [, mark] = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?!.*`)|~{3,})/u.exec(line) ?? [];
			if (fence) {
				if (mark?.startsWith(fence) && line.trimEnd().endsWith(mark)) {
					fence = undefined;
				}
				return line;
			}
			fence = mark;
			return line.replace(
				/^([\s>]*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)*)(?=#+[^\s#])/u,
				"$1\\",
			);
		})
		.join("\n");
}

type TelegramStream = NonNullable<MessengerDefinition["adapter"]["stream"]>;

// Native drafts bypass postMessage and editMessage. Keep the full prefix for
// code fences and hold trailing hashes until we know whether they start an issue.
async function* safeDrafts(chunks: Parameters<TelegramStream>[1]) {
	let text = "";
	let emitted = 0;
	for await (const chunk of chunks) {
		if (typeof chunk !== "string" && chunk.type !== "markdown_text") {
			yield chunk;
			continue;
		}
		text += typeof chunk === "string" ? chunk : chunk.text;
		const safe = safeMarkdown(text).replace(/#+$/u, "");
		if (safe.length > emitted) {
			yield safe.slice(emitted);
			emitted = safe.length;
		}
	}
	const tail = safeMarkdown(text).slice(emitted);
	if (tail) {
		yield tail;
	}
}

export function withSafeMarkdown(messenger: MessengerDefinition) {
	const { adapter } = messenger;
	const stream = adapter.stream?.bind(adapter);
	if (stream) {
		adapter.stream = (thread, chunks, options) =>
			stream(thread, adapter.isDM?.(thread) ? safeDrafts(chunks) : chunks, options);
	}
	const post = adapter.postMessage.bind(adapter);
	const edit = adapter.editMessage.bind(adapter);
	const kept = (message: Parameters<typeof post>[1]) =>
		typeof message === "object" && "markdown" in message
			? { ...message, markdown: safeMarkdown(message.markdown) }
			: message;
	adapter.postMessage = (thread, message) => post(thread, kept(message));
	adapter.editMessage = (thread, id, message) => edit(thread, id, kept(message));
	return messenger;
}

/** An answer to a command. */
export type Reply = string | { text: string; buttons: Buttons; transcript?: true };

type SendOutcome = "sent" | "failed" | "uncertain" | { retryAfter: number };
export const telegramCommandPost = Symbol("telegramCommandPost");
export type TelegramCommandAdapter = MessengerDefinition["adapter"] & {
	[telegramCommandPost]?: (
		text: string,
		buttons: Buttons | undefined,
		transcript: boolean,
	) => Promise<SendOutcome>;
};

export function withTelegramCommandPost(messenger: MessengerDefinition, env: Env) {
	const adapter: TelegramCommandAdapter = messenger.adapter;
	// Chat SDK posts don't expose Telegram's definite rejection and retry delay
	// separately from an ambiguous send, or preserve our command formatting.
	adapter[telegramCommandPost] = (text, buttons, transcript) =>
		sendMessage(env, text, {
			buttons,
			kind: transcript ? "transcript" : "command",
			disablePreview: true,
		});
	return messenger;
}

/** Sends one message to the owner. An `uncertain` one may have arrived, so don't repeat it. */
export async function sendMessage(
	env: Pick<Env, "TELEGRAM_OWNER_ID" | "TELEGRAM_BOT_TOKEN">,
	text: string,
	{
		disablePreview = false,
		buttons,
		messageId,
		kind = "alert",
	}: { disablePreview?: boolean; buttons?: Buttons; messageId?: number; kind?: string } = {},
): Promise<SendOutcome> {
	const send = async (rich: boolean) => {
		try {
			const method = messageId ? "editMessageText" : rich ? "sendRichMessage" : "sendMessage";
			const response = await fetch(
				`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						chat_id: env.TELEGRAM_OWNER_ID,
						link_preview_options: disablePreview ? { is_disabled: true } : undefined,
						message_id: messageId,
						text: !rich ? plainText(text, kind) : undefined,
						rich_message: rich ? richText(text, kind) : undefined,
						reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
					}),
					signal: AbortSignal.timeout(10_000),
				},
			);
			const result = z
				.object({
					ok: z.boolean(),
					error_code: z.number().optional(),
					parameters: z
						.object({ retry_after: z.number().int().nonnegative().optional() })
						.optional(),
				})
				.safeParse(await response.json());
			if (response.ok && result.success && result.data.ok) {
				return "sent";
			}
			if (result.success && !result.data.ok) {
				const code = result.data.error_code ?? response.status;
				if (code < 400 || code >= 500) {
					return "uncertain";
				}
				return code === 429 ? { retryAfter: result.data.parameters?.retry_after ?? 0 } : "failed";
			}
		} catch {
			// The request may have reached Telegram.
		}
		return "uncertain";
	};
	if (kind === "transcript" || kind === "goal" || kind === "watch") {
		return send(false);
	}
	const outcome = await send(true);
	return outcome === "failed" ? send(false) : outcome;
}

/** Sends the owner a text file. */
export async function sendDocument(env: Env, filename: string, text: string) {
	const body = new FormData();
	body.set("chat_id", env.TELEGRAM_OWNER_ID);
	body.set("document", new Blob([text], { type: "text/markdown" }), filename);
	try {
		const response = await fetch(
			`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,
			{ method: "POST", body, signal: AbortSignal.timeout(30_000) },
		);
		return response.ok;
	} catch {
		return false;
	}
}

/** Telegram accepts media embeds in Markdown. Disable both image syntax and raw HTML. */
export function safeMarkdown(text: string) {
	return keepHashes(text).replaceAll("![", "!\u200b[").replaceAll("<", "&lt;");
}

export function richText(text: string, kind: string) {
	if (kind === "turn" || kind === "reminder") {
		return { markdown: safeMarkdown(text) };
	}
	const signIn =
		/^(Sign in to [a-z][a-z0-9-]*, and I will send the result here\.|[a-z][a-z0-9-]* needs a new sign-in to run [^\n]+:)(?:\nRequested scopes: [^\n]+)?\n(https:\/\/\S+)$/u.exec(
			text,
		);
	if ((kind === "command" || kind === "alert") && signIn) {
		return {
			blocks: [
				{ type: "paragraph", text: text.slice(0, text.lastIndexOf("\n")) },
				{ type: "paragraph", text: { type: "url", url: signIn[2], text: signIn[2] } },
			],
		};
	}
	if (kind === "approval") {
		return { blocks: [{ type: "pre", text }] };
	}
	if (kind === "command") {
		const lines = text.split("\n");
		if (lines.length < 500) {
			const blocks = lines.filter(Boolean).map((line) => ({
				type: "paragraph",
				text: line
					.split(/(https?:\/\/\S+|\/[a-z_]+(?: [a-z0-9_-]+){0,3}|[\w-]+(?= \[)|[\w-]{8,})/giu)
					.map((part, i) => (i % 2 ? { type: "code", text: part } : part))
					.filter(Boolean),
			}));
			if (blocks.length > 1) {
				return { blocks: [{ type: "list", items: blocks.map((block) => ({ blocks: [block] })) }] };
			}
			return { blocks };
		}
	}
	return { blocks: [{ type: "paragraph", text }] };
}

export function plainText(text: string, kind: string) {
	if (kind !== "turn" && kind !== "reminder") {
		return text;
	}
	return text
		.replaceAll(/^```[^\n]*$/gmu, "")
		.replaceAll(/\*\*([^*]+)\*\*|`([^`]+)`/gu, "$1$2")
		.replaceAll(/\*([^*\n]+)\*|~~([^~\n]+)~~|_([^_\n]+)_/gu, "$1$2$3")
		.replaceAll(/^#{1,6} /gmu, "")
		.replaceAll(/!?\[([^\]]+)\]\(([^)]+)\)/gu, "$1 ($2)");
}

/** Keep paragraphs, lists, tables and fenced examples together when they fit. */
export function messageParts(text: string) {
	if (!text.trim()) {
		return [];
	}
	const parts: Array<string> = [];
	let part = "";
	const limit = TELEGRAM_MESSAGE_LIMIT;
	for (const block of text.match(
		/^```[^\n]*\n[\s\S]*?^```[^\n]*\n?|(?:(?!^```)[^\n]+\n?)+|[^\n]+\n?|\n/gmu,
	) ?? []) {
		if (part && part.length + block.length > limit) {
			parts.push(part);
			part = "";
		}
		if (block.length <= limit) {
			part += block;
			continue;
		}
		const fenced = block.startsWith("```");
		const table = /^\|[^\n]+\|\n\|[ :|-]+\|\n/u.exec(block)?.[0];
		const header = fenced
			? block.slice(0, Math.min(80, block.indexOf("\n") + 1))
			: table && table.length < limit / 2
				? table
				: "";
		let rest = fenced
			? block.slice(header.length).replace(/```\s*$/u, "")
			: block.slice(header.length);
		while (rest) {
			let end = Math.min(rest.length, limit - header.length - 5);
			if (end < rest.length) {
				const newline = rest.lastIndexOf("\n", end - 1);
				if (newline > 0) {
					end = newline + 1;
				}
				if (/[\uD800-\uDBFF]/u.test(rest.charAt(end - 1))) {
					end--;
				}
			}
			parts.push(header + rest.slice(0, end) + (fenced ? "\n```" : ""));
			rest = rest.slice(end);
		}
	}
	if (part.trim()) {
		parts.push(part);
	}
	return parts;
}
