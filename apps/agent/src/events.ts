import { z } from "zod";
import { secretsMatch } from "./telegram.ts";

export const EVENT_PATH = "/events/webhook";
export const EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const EVENT_LIMIT = 50;
const MAX_BYTES = 4096;

const eventSchema = z.strictObject({
	id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/u),
	text: z.string().trim().min(1).max(500),
});

export type OwnerEvent = z.infer<typeof eventSchema>;
export type EventReceipt = { id: string; expires: number; text?: string };

export async function eventWebhook(
	request: Request,
	secret: string | undefined,
	enqueue: (event: OwnerEvent) => Promise<number>,
) {
	if (!secret || request.method !== "POST") {
		return new Response(null, { status: 404 });
	}
	if (!(await secretsMatch(request.headers.get("x-owner-event-secret") ?? "", secret))) {
		return new Response(null, { status: 401 });
	}

	const reader = request.body?.getReader();
	const bytes = new Uint8Array(MAX_BYTES);
	let length = 0;
	let event: OwnerEvent;
	try {
		while (reader) {
			const chunk = await reader.read();
			if (chunk.done) {
				break;
			}
			const value: unknown = chunk.value;
			if (!ArrayBuffer.isView(value)) {
				return new Response(null, { status: 400 });
			}
			if (length + value.byteLength > MAX_BYTES) {
				void reader.cancel().catch(() => {});
				return new Response(null, { status: 413 });
			}
			bytes.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), length);
			length += value.byteLength;
		}
		event = eventSchema.parse(
			JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))),
		);
	} catch {
		return new Response(null, { status: 400 });
	}
	try {
		return new Response(null, { status: await enqueue(event) });
	} catch {
		return new Response(null, { status: 503 });
	}
}
