import type { Outgoing } from "./deliveries.ts";

const EXPIRES_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 30 * EXPIRES_MS;

type State = "pending" | "approved" | "rejected" | "expired";
type Row = {
	id: string;
	execution: string;
	action: string;
	state: State;
	created: number;
	expires: number;
};

export interface Waiting {
	executionId: string;
	descriptor: { action: string; summary: string; input: unknown };
}

/**
 * The owner's decisions on paused actions. Think keeps the action and its input; this keeps a short
 * ID for the Telegram button, the expiry, and that a decision counts once. It holds no input.
 */
export class Approvals {
	constructor(
		private sql: SqlStorage,
		private send: (message: Outgoing) => Promise<boolean>,
	) {}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS approvals (
			id TEXT PRIMARY KEY,
			execution TEXT NOT NULL UNIQUE,
			action TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'pending',
			created INTEGER NOT NULL,
			expires INTEGER NOT NULL
		)`);
	}

	/** Asks the owner about each paused action, once. */
	async ask(waiting: Array<Waiting>) {
		const now = Date.now();
		this.sql.exec("DELETE FROM approvals WHERE created < ?", now - KEEP_MS);
		for (const { executionId, descriptor } of waiting) {
			this.sql.exec(
				`INSERT INTO approvals (id, execution, action, created, expires) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (execution) DO NOTHING`,
				crypto.randomUUID().slice(0, 8),
				executionId,
				descriptor.action,
				now,
				now + EXPIRES_MS,
			);
			const row = this.sql
				.exec<Row>("SELECT * FROM approvals WHERE execution = ?", executionId)
				.one();
			if (row.state === "pending") {
				await this.send({
					key: `approval:${row.id}`,
					kind: "approval",
					text: [
						`Approval needed: ${descriptor.summary}`,
						JSON.stringify(descriptor.input, null, 2),
						`Expires in 24 hours. Without buttons, send /approvals approve ${row.id} or /approvals reject ${row.id}.`,
					].join("\n\n"),
					buttons: [
						[
							{ text: "Approve", callback_data: `approve:${row.id}` },
							{ text: "Reject", callback_data: `reject:${row.id}` },
						],
					],
				});
			}
		}
	}

	/** Records the decision. Only the first one for an open request gives an execution to act on. */
	decide(id: string, approve: boolean): { text: string; execution?: string } {
		const [row] = this.sql.exec<Row>("SELECT * FROM approvals WHERE id = ?", id).toArray();
		if (!row) {
			return { text: "Unknown approval." };
		}
		if (row.state !== "pending") {
			return { text: `Already ${row.state}.` };
		}
		if (row.expires <= Date.now()) {
			this.set(id, "expired");
			return { text: "Expired. Ask for it again." };
		}
		this.set(id, approve ? "approved" : "rejected");
		return { text: approve ? "Approved." : "Rejected.", execution: row.execution };
	}

	/** Closes the requests that nobody answered, and names their executions. */
	expire() {
		return this.sql
			.exec<{ execution: string }>(
				`UPDATE approvals SET state = 'expired' WHERE state = 'pending' AND expires <= ?
				RETURNING execution`,
				Date.now(),
			)
			.toArray()
			.map(({ execution }) => execution);
	}

	pending() {
		return this.sql
			.exec<Row>(
				"SELECT * FROM approvals WHERE state = 'pending' AND expires > ? ORDER BY created",
				Date.now(),
			)
			.toArray();
	}

	private set(id: string, state: State) {
		this.sql.exec("UPDATE approvals SET state = ? WHERE id = ?", state, id);
	}
}
