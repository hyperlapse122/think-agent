import type { Outgoing } from "./deliveries.ts";
import type { TurnAccess } from "./dispatch-policy.ts";

const EXPIRES_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 30 * EXPIRES_MS;

// Legacy value 1 also covered background turns after browser approval.
const OWNER_STARTED = 2;

type State = "pending" | "approved" | "rejected" | "expired";
type Row = {
	id: string;
	execution: string;
	conversation: string;
	action: string;
	attended: number;
	state: State;
	created: number;
	expires: number;
};

export interface Waiting {
	executionId: string;
	/** The turn that paused. */
	run: string;
	action: string;
	summary: string;
	/** As JSON, for the owner to read. */
	input: string;
}

/**
 * The owner's decisions on paused actions. Think keeps the action and its input; this keeps a short
 * ID for the Telegram button, the expiry, and that a decision counts once. It holds no input.
 */
export class Approvals {
	constructor(
		private sql: SqlStorage,
		private send: (conversation: string, message: Outgoing) => Promise<boolean>,
	) {}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS approvals (
			id TEXT PRIMARY KEY,
			execution TEXT NOT NULL UNIQUE,
			conversation TEXT NOT NULL,
			action TEXT NOT NULL,
			attended INTEGER NOT NULL,
			state TEXT NOT NULL DEFAULT 'pending',
			created INTEGER NOT NULL,
			expires INTEGER NOT NULL
		)`);
	}

	/** Asks the owner about each paused action, once. */
	async ask(conversation: string, waiting: Array<Waiting>, isAttended: (run: string) => boolean) {
		const now = Date.now();
		this.sql.exec("DELETE FROM approvals WHERE created < ?", now - KEEP_MS);
		for (const { executionId, run, action, summary, input } of waiting) {
			this.sql.exec(
				`INSERT INTO approvals (id, execution, conversation, action, attended, created, expires)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (execution) DO NOTHING`,
				crypto.randomUUID().slice(0, 8),
				executionId,
				conversation,
				action,
				isAttended(run) ? OWNER_STARTED : 0,
				now,
				now + EXPIRES_MS,
			);
			const row = this.sql
				.exec<Row>("SELECT * FROM approvals WHERE execution = ?", executionId)
				.one();
			if (row.state === "pending") {
				await this.send(conversation, {
					key: `approval:${row.id}`,
					kind: "approval",
					text: [
						`Approval needed: ${summary}`,
						input,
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

	/** Records the decision. Only the first one for an open request gives a row to act on. */
	decide(id: string, approve: boolean): { text: string; row?: Row } {
		const [row] = this.sql.exec<Row>("SELECT * FROM approvals WHERE id = ?", id).toArray();
		if (!row) {
			return { text: "Unknown approval." };
		}
		if (row.state !== "pending") {
			return { text: `Already ${row.state}.` };
		}
		if (row.expires <= Date.now()) {
			// It stays open for expire(), which also closes it in Think.
			return { text: "Expired. Ask for it again." };
		}
		this.set(id, approve ? "approved" : "rejected");
		return { text: approve ? "Approved." : "Rejected.", row };
	}

	private decisionFor(conversation: string, execution: string) {
		return this.sql
			.exec<Row>(
				"SELECT * FROM approvals WHERE conversation = ? AND execution = ?",
				conversation,
				execution,
			)
			.toArray()[0];
	}

	matchesDecision(conversation: string, execution: string, decision: Exclude<State, "pending">) {
		const row = this.decisionFor(conversation, execution);
		return row !== undefined && row.state === decision;
	}

	continuationAccess(conversation: string, execution: string): TurnAccess {
		const row = this.decisionFor(conversation, execution);
		if (row?.state !== "approved" && row?.state !== "rejected") {
			return "none";
		}
		if (row.attended === OWNER_STARTED) {
			return "owner";
		}
		return row.action === "browser_open" && row.state === "approved" ? "browser" : "none";
	}

	/** Closes the open requests of a conversation that is being reset. */
	drop(conversation: string) {
		this.sql.exec(
			"UPDATE approvals SET state = 'rejected' WHERE state = 'pending' AND conversation = ?",
			conversation,
		);
	}

	/** Closes the requests that nobody answered, and names their executions. */
	expire() {
		return this.sql
			.exec<{ execution: string; conversation: string }>(
				`UPDATE approvals SET state = 'expired' WHERE state = 'pending' AND expires <= ?
				RETURNING execution, conversation`,
				Date.now(),
			)
			.toArray();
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
