import { z } from "zod";
import { secretsMatch } from "./telegram.ts";

export const EVENT_PATH = "/events/webhook";
const EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const EVENT_LIMIT = 50;
const MAX_BYTES = 4096;

const eventSchema = z.strictObject({
	id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/u),
	text: z.string().trim().min(1).max(500),
	/** `notify` forwards the text. `task` starts a turn that does what the text asks. */
	mode: z.enum(["notify", "task"]).default("notify"),
});

export type OwnerEvent = z.infer<typeof eventSchema>;

/** The IDs of recent events, so that a repeat is acknowledged and does nothing. */
export class EventLog {
	constructor(private sql: SqlStorage) {}

	setUp() {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS owner_events (id TEXT PRIMARY KEY, created INTEGER NOT NULL)",
		);
	}

	/** Resolves with the HTTP status. `start` must be idempotent: a crash after it repeats the event. */
	async accept(event: OwnerEvent, start: (event: OwnerEvent) => Promise<void>) {
		this.sql.exec("DELETE FROM owner_events WHERE created <= ?", Date.now() - EVENT_WINDOW_MS);
		if (this.sql.exec("SELECT 1 FROM owner_events WHERE id = ?", event.id).toArray().length > 0) {
			return 200;
		}
		const { total } = this.sql
			.exec<{ total: number }>("SELECT COUNT(*) AS total FROM owner_events")
			.one();
		if (total >= EVENT_LIMIT) {
			return 429;
		}
		await start(event);
		return this.add(event.id) ? 202 : 200;
	}

	add(id: string, created = Date.now()) {
		return (
			this.sql.exec("INSERT OR IGNORE INTO owner_events (id, created) VALUES (?, ?)", id, created)
				.rowsWritten > 0
		);
	}
}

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
