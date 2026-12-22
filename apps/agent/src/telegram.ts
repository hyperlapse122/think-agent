import { routeOwnerMessage } from "@h82/channels";
import { z } from "zod";

export const TELEGRAM_WEBHOOK_PATH = "/messengers/telegram/webhook";

const updateSchema = z.looseObject({
	message: z
		.looseObject({
			text: z.string().optional(),
			caption: z.string().optional(),
			from: z.looseObject({ id: z.number() }).optional(),
			chat: z.looseObject({ type: z.string() }),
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
		status: Boolean(text && /^\/status(?:\s|$)/u.test(text)),
		command: text && /^\/skills(?:\s|$)/u.test(text) ? text : undefined,
	};
}

export async function sendReminder(env: Env, text: string, disablePreview = false) {
	try {
		const response = await fetch(
			`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					chat_id: env.TELEGRAM_OWNER_ID,
					link_preview_options: disablePreview ? { is_disabled: true } : undefined,
					text: Array.from(text || "The scheduled report returned no text.")
						.slice(0, 4000)
						.join(""),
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
		const code = result.success ? (result.data.error_code ?? response.status) : response.status;
		if (result.success && !result.data.ok && (code === 429 || code >= 500)) {
			return { retryAfter: result.data.parameters?.retry_after ?? 0 };
		}
	} catch {
		// The request may have reached Telegram. Retrying could duplicate delivery.
	}
	console.warn("Scheduled Telegram delivery failed or could not be confirmed");
	return "stop";
}
