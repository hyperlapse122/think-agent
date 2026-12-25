import type { TaskStep } from "agents/tasks";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { messageParts, sendMessage, TELEGRAM_PROVIDER } from "./telegram.ts";
import type { Buttons } from "./telegram.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const KEEP_SETTLED_MS = 7 * DAY_MS;
// A failed or uncertain message keeps its text, so that the owner can resend it.
export const KEEP_UNRESOLVED_MS = 30 * DAY_MS;
const MAX_REJECTIONS = 5;
const MAX_WAIT_S = 60 * 60;
const PART_CHARS = 4000;
export const DELIVERY_DESTINATION_KEY = "delivery:destination-key";
const buttonsSchema = z.array(z.array(z.object({ text: z.string(), callback_data: z.string() })));

export type DeliveryState = "pending" | "sending" | "sent" | "uncertain" | "failed" | "cancelled";
type Row = {
	id: number;
	key: string;
	kind: string;
	provider: string | null;
	destination_binding: string | null;
	parts: string;
	buttons: string | null;
	next: number;
	rejections: number;
	run: number;
	state: DeliveryState;
	not_before: number | null;
	created: number;
};
type DeliveryStep = Pick<TaskStep, "sleep" | "sleepUntil"> & {
	do(name: string, callback: () => Promise<number | null>): Promise<number | null>;
};

export interface Outgoing {
	/** Names the occurrence. A second message with the same key is dropped. */
	key: string;
	kind: "reminder" | "event" | "turn" | "approval" | "alert" | "command" | "goal" | "watch";
	text: string;
	buttons?: Buttons;
	notBefore?: number;
}

function split(text: string) {
	const parts: Array<string> = [];
	let rest = text.trim() || "The run finished without a text result.";
	while (rest.length > PART_CHARS) {
		const window = rest.slice(0, PART_CHARS);
		const line = window.lastIndexOf("\n");
		let end = line > PART_CHARS / 2 ? line : PART_CHARS;
		// Never cut a surrogate pair in half.
		if (/[\uD800-\uDBFF]/u.test(rest.charAt(end - 1))) {
			end -= 1;
		}
		parts.push(rest.slice(0, end));
		rest = rest.slice(end).trimStart();
	}
	if (rest) {
		parts.push(rest);
	}
	return parts;
}

/**
 * Every message to the owner that doesn't answer a Telegram message. A row goes to `sending` before
 * the request leaves, so a restart finds a send whose result is unknown and never repeats it.
 */
export class Deliveries {
	constructor(
		private storage: DurableObjectStorage,
		private env: Pick<Env, "TELEGRAM_OWNER_ID" | "TELEGRAM_BOT_TOKEN">,
		private start: (id: number, run: number) => Promise<object>,
		private send: typeof sendMessage = sendMessage,
		private watchAllowed?: (key: string, binding: string | null, resend: boolean) => boolean,
	) {}

	setUp() {
		const { sql } = this.storage;
		sql.exec(`CREATE TABLE IF NOT EXISTS deliveries (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			key TEXT NOT NULL UNIQUE,
			kind TEXT NOT NULL,
			parts TEXT NOT NULL,
			buttons TEXT,
			next INTEGER NOT NULL DEFAULT 0,
			rejections INTEGER NOT NULL DEFAULT 0,
			run INTEGER NOT NULL DEFAULT 1,
			state TEXT NOT NULL DEFAULT 'pending',
			not_before INTEGER,
			created INTEGER NOT NULL,
			updated INTEGER NOT NULL,
			provider TEXT,
			destination_binding TEXT
		)`);
		const columns = sql.exec<{ name: string }>("PRAGMA table_info(deliveries)").toArray();
		if (!columns.some(({ name }) => name === "provider")) {
			sql.exec("ALTER TABLE deliveries ADD COLUMN provider TEXT");
		}
		if (!columns.some(({ name }) => name === "destination_binding")) {
			sql.exec("ALTER TABLE deliveries ADD COLUMN destination_binding TEXT");
		}
		// Older rows cannot establish where they were meant to go. Preserve any possibly sent part.
		sql.exec(
			`UPDATE deliveries
			SET state = CASE state WHEN 'sending' THEN 'uncertain' ELSE 'failed' END, updated = ?
			WHERE state IN ('pending', 'sending') AND (provider IS NULL OR destination_binding IS NULL)`,
			Date.now(),
		);
	}

	/** Restarts the work of rows that a reset left behind. Starting a live one again joins it. */
	async resume() {
		for (const { id, run } of this.storage.sql.exec<{ id: number; run: number }>(
			"SELECT id, run FROM deliveries WHERE state IN ('pending', 'sending')",
		)) {
			await this.start(id, run);
		}
	}

	sent(key: string) {
		return (
			this.storage.sql
				.exec("SELECT 1 FROM deliveries WHERE key = ? AND state = 'sent'", key)
				.toArray().length !== 0
		);
	}

	async enqueue(message: Outgoing, initial: "pending" | "failed" | "uncertain" = "pending") {
		const inserted = this.insert(message, initial);
		if (initial === "pending") {
			await this.launchPending(message.key);
		}
		return inserted;
	}

	/** Inserts synchronously so the caller can commit a delivery with its own storage changes. */
	insert(
		{ key, kind, text, buttons, notBefore }: Outgoing,
		initial: "pending" | "failed" | "uncertain" = "pending",
	) {
		const now = Date.now();
		const binding =
			kind === "watch"
				? this.watchDestination()
				: this.destinationBinding(this.env.TELEGRAM_OWNER_ID, true);
		if (kind === "watch" && binding === null) {
			return false;
		}
		this.storage.sql.exec(
			`DELETE FROM deliveries
			WHERE (state IN ('sent', 'cancelled') AND updated < ?)
				OR (state IN ('failed', 'uncertain') AND updated < ?)`,
			now - KEEP_SETTLED_MS,
			now - KEEP_UNRESOLVED_MS,
		);
		const [inserted] = this.storage.sql
			.exec<{ id: number }>(
				`INSERT INTO deliveries
					(key, kind, parts, buttons, not_before, created, updated, state, provider, destination_binding)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING RETURNING id`,
				key,
				kind,
				JSON.stringify(
					(kind === "turn" || kind === "reminder") && text.trim()
						? messageParts(text)
						: split(text),
				),
				buttons ? JSON.stringify(buttons) : null,
				notBefore ?? null,
				now,
				now,
				binding === null && initial === "pending" ? "failed" : initial,
				TELEGRAM_PROVIDER,
				binding,
			)
			.toArray();
		return inserted !== undefined;
	}

	/** Call after the insert transaction commits. A failed launch leaves the row for resume(). */
	async launchPending(key: string) {
		const [pending] = this.storage.sql
			.exec<{ id: number; run: number }>(
				"SELECT id, run FROM deliveries WHERE key = ? AND state = 'pending'",
				key,
			)
			.toArray();
		if (pending) {
			await this.start(pending.id, pending.run);
		}
	}

	/** Retires notifications belonging to a reset or deleted conversation generation. */
	retire(prefix: string) {
		this.storage.sql.exec(
			`UPDATE deliveries SET state = 'cancelled', parts = '[]', buttons = NULL, updated = ?
			WHERE substr(key, 1, length(?)) = ? AND state IN ('pending', 'sending', 'failed', 'uncertain')`,
			Date.now(),
			prefix,
			prefix,
		);
	}

	hasInFlight(prefix: string) {
		return (
			this.storage.sql
				.exec(
					`SELECT 1 FROM deliveries WHERE substr(key, 1, length(?)) = ?
			AND state IN ('pending', 'sending') LIMIT 1`,
					prefix,
					prefix,
				)
				.toArray().length !== 0
		);
	}

	/** The body of the delivery task. */
	async deliver({ id, run }: { id: number; run?: number }, step: DeliveryStep) {
		const row = this.row(id);
		if (row?.state !== "pending" && row?.state !== "sending") {
			return;
		}
		if (run !== undefined && row.run !== run) {
			return;
		}
		if (row.not_before !== null) {
			await step.sleepUntil("not-before", new Date(row.not_before));
		}
		for (let attempt = 0; ; attempt++) {
			const wait = await step.do(`send:${attempt}`, () => this.sendNext(id, row.run));
			if (wait === null) {
				return;
			}
			if (wait > 0) {
				await step.sleep(`wait:${attempt}`, wait);
			}
		}
	}

	/** Sends one part. Resolves with the wait before the next call, or null when nothing is left. */
	private async sendNext(id: number, run: number): Promise<number | null> {
		const row = this.row(id);
		if (row?.run !== run || (row.state !== "pending" && row.state !== "sending")) {
			return null;
		}
		if (!this.activeWatch(row)) {
			this.set(id, "cancelled");
			return null;
		}
		if (row.state === "sending") {
			// The object stopped between the request and its result.
			this.set(id, "uncertain");
			return null;
		}
		if (!this.matchesDestination(row, this.env.TELEGRAM_OWNER_ID)) {
			this.set(id, "failed");
			return null;
		}
		const parts = readParts(row);
		const text = parts[row.next];
		if (text === undefined) {
			this.set(id, "cancelled");
			return null;
		}
		const last = row.next === parts.length - 1;
		this.set(id, "sending");
		await this.storage.sync();
		const sending = this.row(id);
		if (sending?.state !== "sending" || sending.run !== run) {
			return null;
		}
		if (!this.activeWatch(sending)) {
			this.set(id, "cancelled");
			return null;
		}
		const { TELEGRAM_OWNER_ID, TELEGRAM_BOT_TOKEN } = this.env;
		if (!this.matchesDestination(sending, TELEGRAM_OWNER_ID)) {
			this.set(id, "failed");
			return null;
		}
		const outcome = await this.send({ TELEGRAM_OWNER_ID, TELEGRAM_BOT_TOKEN }, text, {
			kind: row.kind,
			disablePreview:
				row.kind === "command" ||
				row.kind === "event" ||
				row.kind === "approval" ||
				row.kind === "goal" ||
				row.kind === "watch",
			buttons: last ? readButtons(row) : undefined,
		});
		const completed = this.row(id);
		if (completed?.state !== "sending" || completed.run !== run) {
			return null;
		}
		if (typeof outcome === "object") {
			if (row.rejections + 1 >= MAX_REJECTIONS || outcome.retryAfter > MAX_WAIT_S) {
				this.set(id, "failed");
				return null;
			}
			this.storage.sql.exec("UPDATE deliveries SET rejections = rejections + 1 WHERE id = ?", id);
			this.set(id, "pending");
			return Math.max(outcome.retryAfter, 1) * 1000;
		}
		if (outcome !== "sent") {
			this.set(id, outcome);
			return null;
		}
		if (last) {
			this.set(id, "sent");
			this.storage.sql.exec("UPDATE deliveries SET parts = '[]', buttons = NULL WHERE id = ?", id);
			return null;
		}
		this.storage.sql.exec("UPDATE deliveries SET next = next + 1 WHERE id = ?", id);
		this.set(id, "pending");
		return 0;
	}

	async ownerCommand(command: string) {
		const [, action, value, extra] = command.trim().split(/\s+/);
		if (!action) {
			const rows = this.storage.sql
				.exec<Row>(
					"SELECT * FROM deliveries WHERE state IN ('failed', 'uncertain') ORDER BY id DESC LIMIT 10",
				)
				.toArray();
			return rows.length === 0
				? "No failed or uncertain deliveries."
				: [
						...rows.map((row) => {
							const preview = this.matchesDestination(row, this.env.TELEGRAM_OWNER_ID)
								? (readParts(row)[row.next] ?? "").slice(0, 80).toWellFormed()
								: "Original destination could not be verified.";
							return `${row.id} ${row.state} ${row.kind}: ${preview}`;
						}),
						"",
						"An uncertain message may have arrived.",
						"/deliveries resend ID or /deliveries dismiss ID",
					].join("\n");
		}
		const id = Number(value);
		if ((action !== "resend" && action !== "dismiss") || !Number.isSafeInteger(id) || extra) {
			return "Use /deliveries, /deliveries resend ID, or /deliveries dismiss ID.";
		}
		const row = this.row(id);
		if (row?.state !== "failed" && row?.state !== "uncertain") {
			return "That delivery isn't failed or uncertain.";
		}
		if (action === "dismiss") {
			this.set(id, "cancelled");
			return `Dismissed delivery ${id}.`;
		}
		if (!this.activeWatch(row, true)) {
			return "This watch delivery cannot be resent.";
		}
		if (!this.matchesDestination(row, this.env.TELEGRAM_OWNER_ID)) {
			return "Cannot resend this delivery because its original destination could not be verified.";
		}
		this.storage.sql.exec(
			"UPDATE deliveries SET run = run + 1, rejections = 0, not_before = NULL WHERE id = ?",
			id,
		);
		this.set(id, "pending");
		await this.start(id, row.run + 1);
		return `Resending delivery ${id}.`;
	}

	/** Counts by state, and the age of the oldest message that is due but not sent. */
	summary() {
		const now = Date.now();
		const counts = Object.fromEntries(
			this.storage.sql
				.exec<{ state: DeliveryState; total: number }>(
					"SELECT state, COUNT(*) AS total FROM deliveries GROUP BY state",
				)
				.toArray()
				.map(({ state, total }) => [state, total]),
		);
		const { oldest } = this.storage.sql
			.exec<{ oldest: number | null }>(
				`SELECT MIN(COALESCE(not_before, created)) AS oldest FROM deliveries
				WHERE state IN ('pending', 'sending') AND COALESCE(not_before, 0) <= ?`,
				now,
			)
			.one();
		return {
			waiting: (counts.pending ?? 0) + (counts.sending ?? 0),
			failed: counts.failed ?? 0,
			uncertain: counts.uncertain ?? 0,
			oldestWaitS: oldest === null ? 0 : Math.round((now - oldest) / 1000),
		};
	}

	private row(id: number): Row | undefined {
		return this.storage.sql.exec<Row>("SELECT * FROM deliveries WHERE id = ?", id).toArray()[0];
	}

	private matchesDestination(row: Row, ownerId: string) {
		return (
			row.provider === TELEGRAM_PROVIDER &&
			row.destination_binding !== null &&
			row.destination_binding === this.destinationBinding(ownerId)
		);
	}

	watchDestination(createKey = false) {
		const ownerId = this.env.TELEGRAM_OWNER_ID;
		return /^[1-9]\d*$/u.test(ownerId) && Number.isSafeInteger(Number(ownerId))
			? this.destinationBinding(ownerId, createKey)
			: null;
	}

	private activeWatch(row: Row, resend = false) {
		return (
			row.kind !== "watch" || this.watchAllowed?.(row.key, row.destination_binding, resend) === true
		);
	}

	private destinationBinding(ownerId: string, createKey = false): string | null {
		if (!ownerId?.trim()) {
			return null;
		}
		const { kv } = this.storage;
		let key = kv.get<string>(DELIVERY_DESTINATION_KEY);
		if (!key && createKey) {
			key = crypto.randomUUID();
			kv.put(DELIVERY_DESTINATION_KEY, key);
		}
		return key
			? createHmac("sha256", key)
					.update(JSON.stringify([TELEGRAM_PROVIDER, ownerId]))
					.digest("hex")
			: null;
	}

	private set(id: number, state: DeliveryState) {
		this.storage.sql.exec(
			"UPDATE deliveries SET state = ?, updated = ? WHERE id = ?",
			state,
			Date.now(),
			id,
		);
	}
}

function readParts(row: Row): Array<string> {
	return z.array(z.string()).parse(JSON.parse(row.parts));
}

function readButtons(row: Row): Buttons | undefined {
	return row.buttons === null ? undefined : buttonsSchema.parse(JSON.parse(row.buttons));
}
