import type { MessengerDefinition } from "@cloudflare/think/messengers";
import { routeOwnerMessage } from "@h82/channels";
import { z } from "zod";
import commands from "./commands.json";

export const TELEGRAM_WEBHOOK_PATH = "/messengers/telegram/webhook";

const updateSchema = z.looseObject({
	message: z
		.looseObject({
			message_id: z.number(),
			text: z.string().optional(),
			caption: z.string().optional(),
			from: z.looseObject({ id: z.number() }).optional(),
			chat: z.looseObject({ id: z.number(), type: z.string() }),
		})
		.optional(),
});

export async function hasWebhookSecret(request: Request, secret: string): Promise<boolean> {
	return secretsMatch(request.headers.get("x-telegram-bot-api-secret-token") ?? "", secret);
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
	callback_query: z.looseObject({
		id: z.string(),
		data: z.string(),
		from: z.looseObject({ id: z.number() }),
		message: z.looseObject({ chat: z.looseObject({ type: z.string() }) }),
	}),
});

/** The owner's press on a button in the private chat. */
export function ownerPress(update: unknown, ownerId: string) {
	const press = callbackSchema.safeParse(update);
	if (!press.success || !ownerId) {
		return;
	}
	const { id, data, from, message } = press.data.callback_query;
	return from.id.toString() === ownerId && message.chat.type === "private"
		? { id, data }
		: undefined;
}

const COMMAND = new RegExp(
	`^/(?:${commands.map(({ command }) => command).join("|")})(?:\\s|$)`,
	"u",
);

export function ownerMessage(update: unknown, ownerId: string) {
	const { message } = updateSchema.parse(update);
	if (!message) {
		return;
	}
	const route = routeOwnerMessage(
		{
			sender: message.from?.id.toString(),
			direct: message.chat.type === "private",
			text: message.text,
			caption: message.caption,
		},
		ownerId,
	);
	if (!route) {
		return;
	}
	const text = message.text?.trim();
	return {
		...route,
		// As Think's Telegram adapter names it.
		message: `${message.chat.id}:${message.message_id}`,
		command: text && COMMAND.test(text) ? text : undefined,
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

/** Has the messenger's adapter send Markdown with `keepHashes`. Its streams go through these two. */
export function withHashes(messenger: MessengerDefinition) {
	const { adapter } = messenger;
	const post = adapter.postMessage.bind(adapter);
	const edit = adapter.editMessage.bind(adapter);
	const kept = (message: Parameters<typeof post>[1]) =>
		typeof message === "object" && "markdown" in message
			? { ...message, markdown: keepHashes(message.markdown) }
			: message;
	adapter.postMessage = (thread, message) => post(thread, kept(message));
	adapter.editMessage = (thread, id, message) => edit(thread, id, kept(message));
	return messenger;
}

/** An answer to a command. */
export type Reply = string | { text: string; buttons: Buttons };

/** Sends one message to the owner. An `uncertain` one may have arrived, so don't repeat it. */
export async function sendMessage(
	env: Env,
	text: string,
	{ disablePreview = false, buttons }: { disablePreview?: boolean; buttons?: Buttons } = {},
): Promise<"sent" | "failed" | "uncertain" | { retryAfter: number }> {
	try {
		const response = await fetch(
			`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					chat_id: env.TELEGRAM_OWNER_ID,
					link_preview_options: disablePreview ? { is_disabled: true } : undefined,
					text,
					reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
				}),
				signal: AbortSignal.timeout(10_000),
			},
		);
		const result = z
			.object({
				ok: z.boolean(),
				error_code: z.number().optional(),
				parameters: z.object({ retry_after: z.number().int().nonnegative().optional() }).optional(),
			})
			.safeParse(await response.json());
		if (response.ok && result.success && result.data.ok) {
			return "sent";
		}
		if (result.success && !result.data.ok) {
			const code = result.data.error_code ?? response.status;
			return code === 429 || code >= 500
				? { retryAfter: result.data.parameters?.retry_after ?? 0 }
				: "failed";
		}
	} catch {
		// The request may have reached Telegram.
	}
	return "uncertain";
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
