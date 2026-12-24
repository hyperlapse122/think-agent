import { z } from "zod";
import type { Outgoing } from "./deliveries.ts";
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
	private readonly starting = new Map<string, Promise<void>>();

	constructor(private sql: SqlStorage) {}

	setUp() {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS owner_events (id TEXT PRIMARY KEY, created INTEGER NOT NULL)",
		);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS owner_event_starts (
			id TEXT PRIMARY KEY, mode TEXT NOT NULL, created INTEGER NOT NULL, reserved INTEGER NOT NULL
		)`);
	}

	/** A restart can repeat start before the receipt commits. Each mode must deduplicate by ID. */
	async accept(event: OwnerEvent, start: (event: OwnerEvent) => Promise<void>) {
		const { id, mode } = event;
		const pending = this.starting.get(id);
		if (pending) {
			await pending;
			return 200;
		}

		const now = Date.now();
		const cutoff = now - EVENT_WINDOW_MS;
		this.sql.exec("DELETE FROM owner_events WHERE created <= ?", cutoff);
		this.sql.exec("DELETE FROM owner_event_starts WHERE created <= ?", cutoff);
		if (this.sql.exec("SELECT 1 FROM owner_events WHERE id = ?", id).toArray().length > 0) {
			return 200;
		}
		const [prior] = this.sql
			.exec<{ mode: string; reserved: number }>(
				"SELECT mode, reserved FROM owner_event_starts WHERE id = ?",
				id,
			)
			.toArray();
		if (prior && prior.mode !== mode) {
			return 409;
		}
		if (!prior?.reserved) {
			const { total } = this.sql
				.exec<{ total: number }>(
					`SELECT (SELECT COUNT(*) FROM owner_events) +
					(SELECT COUNT(*) FROM owner_event_starts WHERE reserved = 1) AS total`,
				)
				.one();
			if (total >= EVENT_LIMIT) {
				return 429;
			}
		}
		this.sql.exec(
			"INSERT OR REPLACE INTO owner_event_starts (id, mode, created, reserved) VALUES (?, ?, ?, 1)",
			id,
			mode,
			now,
		);
		const work = Promise.resolve()
			.then(() => start(event))
			.then(() => {
				this.add(id);
				this.sql.exec("DELETE FROM owner_event_starts WHERE id = ?", id);
			});
		this.starting.set(id, work);
		try {
			await work;
			return 202;
		} catch (error) {
			// A failed start may already have queued work. Keep the mode but release the slot.
			this.sql.exec("UPDATE owner_event_starts SET reserved = 0 WHERE id = ?", id);
			throw error;
		} finally {
			this.starting.delete(id);
		}
	}

	admit(
		event: OwnerEvent,
		notify: (message: Outgoing) => Promise<boolean>,
		startTask: (key: string, prompt: string) => Promise<void>,
	) {
		return this.accept(event, async ({ id, text, mode }) => {
			const key = `event:${id}`;
			if (mode === "task") {
				await startTask(key, `An event from the owner's own system asks: ${text}`);
			} else {
				await notify({ key, kind: "event", text: `Event: ${text}` });
			}
		});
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
