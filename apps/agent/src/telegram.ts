import { z } from "zod";

const updatesSchema = z.object({
	ok: z.literal(true),
	result: z.array(
		z.looseObject({
			update_id: z.number(),
			message: z
				.looseObject({
					from: z.looseObject({ id: z.number() }).optional(),
					chat: z.looseObject({ type: z.string() }),
				})
				.optional(),
		}),
	),
});

export type TelegramUpdate = z.infer<typeof updatesSchema>["result"][number];

/** Long-polls Telegram for up to `timeoutSeconds`. Updates below `offset` are confirmed. */
export async function getUpdates(
	token: string,
	offset: number | undefined,
	timeoutSeconds: number,
): Promise<Array<TelegramUpdate>> {
	const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ offset, timeout: timeoutSeconds, allowed_updates: ["message"] }),
		signal: AbortSignal.timeout((timeoutSeconds + 10) * 1000),
	});
	if (!response.ok) {
		throw new Error(`Telegram getUpdates failed: ${response.status} ${await response.text()}`);
	}
	return updatesSchema.parse(await response.json()).result;
}

export function isFromOwner(update: TelegramUpdate, ownerId: string): boolean {
	const message = update.message;
	return message?.chat.type === "private" && String(message.from?.id) === ownerId;
}
