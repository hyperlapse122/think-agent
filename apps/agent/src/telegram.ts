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
	const encoder = new TextEncoder();
	const given = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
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
	return { ...route, command: text && /^\/skills(?:\s|$)/u.test(text) ? text : undefined };
}
