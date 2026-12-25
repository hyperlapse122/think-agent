import type { Think } from "@cloudflare/think";
import { createHmac } from "node:crypto";
import type { Outgoing } from "./deliveries.ts";
import { FILE_EDIT_ACTION } from "./delegate-files.ts";
import type { FileEditBinding } from "./delegate-files.ts";
import type { TurnAccess } from "./dispatch-policy.ts";
import { REPORT_PROPOSAL } from "./report-proposal.ts";
import { SCHEDULE_REMINDER } from "./schedule-action.ts";

function scheduleApproval(action: string) {
	return action === REPORT_PROPOSAL || action === SCHEDULE_REMINDER;
}

const EXPIRES_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 30 * EXPIRES_MS;
const GRANT_KEY = "mcp:approval-key";

const choices = ["approve", "reject", "conversation", "always"] as const;
export type ApprovalChoice = (typeof choices)[number];
export function approvalChoice(value: string | undefined): value is ApprovalChoice {
	return choices.some((choice) => choice === value);
}

// Legacy value 1 also covered background turns after browser approval.
const OWNER_STARTED = 2;
const CONTINUATION_PREFIX = "decision-continue:";

type State = "pending" | "approved" | "rejected" | "expired";
export type ApprovalDecision = {
	execution: string;
	conversation: string;
	decision: Exclude<State, "pending">;
};
type ApprovalTarget = Pick<Think<Env>, "approveExecution" | "rejectExecution"> & {
	reportSkillRefusal?: (run: string) => Promise<string | undefined>;
};
type Row = {
	id: string;
	execution: string;
	conversation: string;
	action: string;
	attended: number;
	state: State;
	created: number;
	expires: number;
	schedule_run: string | null;
	file_edit: string | null;
	report_key: string | null;
	report_job: string | null;
};

type McpOffer = { decision: string; target: string; server: string; tool: string; epoch: string };
type Grant = {
	id: string;
	conversation: string;
	scope: "conversation" | "always";
	server: string;
	tool: string;
};

export interface Waiting {
	executionId: string;
	/** The turn that paused. */
	run: string;
	action: string;
	summary: string;
	/** As JSON, for the owner to read. */
	input: string;
	mcp?: McpOffer;
	toolCallId?: string;
	fileEdit?: FileEditBinding;
	scheduleApproval?: { epoch: string; key: string };
}

/**
 * The owner's decisions on paused actions. Think keeps the action and its input; this keeps a short
 * ID for the Telegram button, the expiry, and that a decision counts once. It holds no input.
 */
export class Approvals {
	private get sql() {
		return this.storage.sql;
	}

	private readonly resetting = new Map<string, number>();

	constructor(
		private storage: DurableObjectStorage,
		private owner: string,
		private send: (conversation: string, message: Outgoing) => Promise<boolean>,
		private schedule: (decision: ApprovalDecision) => Promise<void>,
		private open: (conversation: string) => Promise<ApprovalTarget>,
		private currentConversation?: () => string,
		private previewSent?: (key: string) => boolean,
		private parentSchedule?: (conversation: string, run: string) => string | undefined,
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
			expires INTEGER NOT NULL,
			schedule_run TEXT
		)`);
		for (const [name, type] of [
			["schedule_run", "TEXT"],
			["file_edit", "TEXT"],
			["report_key", "TEXT"],
			["report_job", "TEXT"],
			["report_dispatched", "INTEGER"],
		] as const) {
			if (
				!this.sql
					.exec("SELECT 1 FROM pragma_table_info('approvals') WHERE name = ?", name)
					.toArray().length
			) {
				this.sql.exec(`ALTER TABLE approvals ADD COLUMN ${name} ${type}`);
			}
		}
		this.sql.exec(
			"CREATE UNIQUE INDEX IF NOT EXISTS approvals_report_key ON approvals (report_key)",
		);
		this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS approvals_file_edit_run
			ON approvals (json_extract(file_edit, '$.run')) WHERE file_edit IS NOT NULL`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS mcp_approval_grants (
			id TEXT PRIMARY KEY,
			decision TEXT NOT NULL UNIQUE,
			owner TEXT NOT NULL,
			conversation TEXT NOT NULL,
			fingerprint TEXT NOT NULL,
			server TEXT NOT NULL,
			tool TEXT NOT NULL,
			epoch TEXT NOT NULL,
			scope TEXT CHECK (scope IN ('conversation', 'always')),
			revoked INTEGER NOT NULL DEFAULT 0
		)`);
		this.sql.exec(
			"CREATE INDEX IF NOT EXISTS mcp_grants_match ON mcp_approval_grants (owner, fingerprint)",
		);
	}

	private fingerprint(target: string) {
		const { kv } = this.storage;
		let key = kv.get<string>(GRANT_KEY);
		if (!key) {
			key = crypto.randomUUID();
			kv.put(GRANT_KEY, key);
		}
		return createHmac("sha256", key)
			.update(JSON.stringify([this.owner, target]))
			.digest("hex");
	}

	queue() {
		return (
			this.pending()
				.filter(
					({ id, action }) =>
						(action !== FILE_EDIT_ACTION && !scheduleApproval(action)) ||
						this.previewSent?.(`approval:${id}`),
				)
				.map(({ id, action }) => `${id} ${action}`)
				.join("\n") || "Nothing is waiting for approval."
		);
	}

	async press(data: string) {
		const [action, id, extra] = data.split(":");
		return id && extra === undefined && approvalChoice(action)
			? this.record(id, action)
			: "Unknown button.";
	}

	async record(id: string, choice: ApprovalChoice) {
		const { text, row } = this.decide(id, choice);
		if (row) {
			const { execution, conversation } = row;
			await this.schedule({
				execution,
				conversation,
				decision: choice === "reject" ? "rejected" : "approved",
			});
		}
		return text;
	}

	async apply({ execution, conversation, decision }: ApprovalDecision) {
		const row = this.decisionFor(conversation, execution);
		if (row?.state !== decision) {
			return;
		}
		const chat = await this.open(conversation);
		if (decision === "approved" && scheduleApproval(row.action) && row.expires <= Date.now()) {
			await chat.rejectExecution(execution, "The schedule approval expired.", {
				autoContinue: false,
			});
		} else if (decision === "approved") {
			if (row.schedule_run && !chat.reportSkillRefusal) {
				throw new Error("The scheduled report's attachment could not be checked.");
			}
			const refusal = row.schedule_run && (await chat.reportSkillRefusal?.(row.schedule_run));
			if (refusal) {
				await chat.rejectExecution(execution, refusal, { autoContinue: false });
				await this.send(conversation, {
					key: `approval-stale:${row.id}`,
					kind: "alert",
					text: `${refusal} The action awaiting approval was cancelled.`,
				});
				this.set(row.id, "rejected");
				return;
			}
			await chat.approveExecution(execution);
		} else if (decision === "rejected") {
			await chat.rejectExecution(execution, "The owner rejected this action.", {
				autoContinue: row.action !== FILE_EDIT_ACTION && !scheduleApproval(row.action),
			});
		} else {
			await chat.rejectExecution(execution, "Nobody approved this in 24 hours.", {
				autoContinue: false,
			});
		}
		if (scheduleApproval(row.action)) {
			this.sql.exec("UPDATE approvals SET report_dispatched = 1 WHERE id = ?", row.id);
		}
		if (row.action === FILE_EDIT_ACTION) {
			this.sql.exec(
				"UPDATE approvals SET file_edit = json_set(file_edit, '$.dispatched', 1) WHERE id = ?",
				row.id,
			);
		}
	}

	async askFor(
		conversation: string,
		waiting: Array<Waiting>,
		isAttended: (run: string) => boolean,
	) {
		for (const expired of this.expire()) {
			await this.schedule({ ...expired, decision: "expired" });
		}
		await this.ask(conversation, waiting, isAttended);
	}

	/** Asks the owner about each paused action, once. */
	async ask(conversation: string, waiting: Array<Waiting>, isAttended: (run: string) => boolean) {
		const now = Date.now();
		this.sql.exec(
			`DELETE FROM approvals WHERE created < ? AND id NOT IN (
			SELECT id FROM mcp_approval_grants WHERE scope IS NOT NULL AND revoked = 0
		)`,
			now - KEEP_MS,
		);
		this.sql.exec(`DELETE FROM mcp_approval_grants WHERE (scope IS NULL OR revoked = 1)
			AND id NOT IN (SELECT id FROM approvals)`);
		for (const {
			executionId,
			run,
			action,
			summary,
			input,
			mcp,
			fileEdit,
			scheduleApproval: offer,
		} of waiting) {
			if (action === FILE_EDIT_ACTION && !fileEdit) {
				continue;
			}
			const scheduleRun = this.scheduleRun(conversation, run);
			const attended = !scheduleRun && isAttended(run);
			if (
				scheduleApproval(action) &&
				(!attended || !offer || this.mcpEpoch(conversation) !== offer.epoch)
			) {
				continue;
			}
			this.sql.exec(
				`INSERT INTO approvals (id, execution, conversation, action, attended, created, expires, schedule_run, file_edit, report_key)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (execution) DO UPDATE SET schedule_run = excluded.schedule_run
				WHERE approvals.conversation = excluded.conversation
				  AND approvals.schedule_run IS NULL AND excluded.schedule_run IS NOT NULL
				ON CONFLICT DO NOTHING`,
				fileEdit ? crypto.randomUUID() : crypto.randomUUID().slice(0, 8),
				executionId,
				conversation,
				action,
				attended ? OWNER_STARTED : 0,
				now,
				now + EXPIRES_MS,
				scheduleRun ?? null,
				fileEdit ? JSON.stringify(fileEdit) : null,
				offer?.key ?? null,
			);
			const row = this.sql
				.exec<Row>("SELECT * FROM approvals WHERE execution = ?", executionId)
				.toArray()[0];
			if (offer && !row) {
				await (
					await this.open(conversation)
				).rejectExecution(
					executionId,
					"This proposal already has an owner decision or is waiting for one.",
					{ autoContinue: false },
				);
			}
			if (
				row?.state === "pending" &&
				(!fileEdit || row.file_edit === JSON.stringify(fileEdit)) &&
				(!offer || (row.conversation === conversation && row.report_key === offer.key))
			) {
				const eligible =
					mcp &&
					row.attended === OWNER_STARTED &&
					attended &&
					this.mcpEpoch(conversation) === mcp.epoch;
				if (eligible) {
					this.sql.exec(
						`INSERT INTO mcp_approval_grants
						(id, decision, owner, conversation, fingerprint, server, tool, epoch)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
						row.id,
						mcp.decision,
						this.owner,
						conversation,
						this.fingerprint(mcp.target),
						mcp.server,
						mcp.tool,
						mcp.epoch,
					);
				}
				await this.send(conversation, {
					key: `approval:${row.id}`,
					kind: "approval",
					text: [
						`Approval needed: ${summary}`,
						input,
						`Expires in 24 hours. Without buttons, send /approvals approve ${row.id} or /approvals reject ${row.id}.`,
						...(eligible
							? [
									`Reuse applies to this exact call in owner-started turns. “Allow in this conversation” lasts until ${conversation} is reset. “Allow always” lasts until revoked.`,
									`Use /approvals conversation ${row.id} or /approvals always ${row.id}. Manage saved approvals with /approvals grants.`,
								]
							: []),
					].join("\n\n"),
					buttons: [
						[
							{ text: "Approve once", callback_data: `approve:${row.id}` },
							{ text: "Reject", callback_data: `reject:${row.id}` },
						],
						...(eligible
							? [
									[{ text: "Allow in this conversation", callback_data: `conversation:${row.id}` }],
									[{ text: "Allow always", callback_data: `always:${row.id}` }],
								]
							: []),
					],
				});
			}
		}
	}

	/** Records the decision. Only the first one for an open request gives a row to act on. */
	decide(id: string, choice: ApprovalChoice): { text: string; row?: Row } {
		const [row] = this.sql.exec<Row>("SELECT * FROM approvals WHERE id = ?", id).toArray();
		if (!row) {
			return { text: "Unknown approval." };
		}
		if (
			(row.action === FILE_EDIT_ACTION || scheduleApproval(row.action)) &&
			row.conversation !== this.currentConversation?.()
		) {
			return {
				text: `Open ${row.conversation} to decide this ${row.action === FILE_EDIT_ACTION ? "file edit" : "schedule"}.`,
			};
		}
		if (row.state !== "pending") {
			return { text: `Already ${row.state}.` };
		}
		if (row.expires <= Date.now()) {
			// It stays open for expire(), which also closes it in Think.
			return { text: "Expired. Ask for it again." };
		}
		if (row.action === FILE_EDIT_ACTION && !this.previewSent?.(`approval:${id}`)) {
			return { text: "The file review has not been delivered. Check /deliveries." };
		}
		if (
			scheduleApproval(row.action) &&
			choice === "approve" &&
			!this.previewSent?.(`approval:${id}`)
		) {
			return { text: "The schedule approval has not been delivered. Check /deliveries." };
		}
		if (choice === "conversation" || choice === "always") {
			const epoch = this.mcpEpoch(row.conversation);
			const once = "This request supports one-time approval. Choose Approve once or Reject.";
			if (
				row.schedule_run ||
				row.attended !== OWNER_STARTED ||
				row.action !== "mcp_ask" ||
				epoch === undefined
			) {
				return { text: once };
			}
			return this.storage.transactionSync(() => {
				const grant = this.sql.exec(
					`UPDATE mcp_approval_grants SET scope = ? WHERE id = ? AND owner = ?
					AND conversation = ? AND epoch = ? AND scope IS NULL AND revoked = 0`,
					choice,
					id,
					this.owner,
					row.conversation,
					epoch,
				);
				if (!grant.rowsWritten) {
					return { text: once };
				}
				this.set(id, "approved");
				return {
					text:
						choice === "always"
							? "Approved. Saved until revoked."
							: `Approved. Saved for ${row.conversation} until reset or revoked.`,
					row,
				};
			});
		}
		this.set(id, choice === "reject" ? "rejected" : "approved");
		return { text: choice === "reject" ? "Rejected." : "Approved.", row };
	}

	resetInProgress(conversation: string) {
		return this.resetting.has(conversation);
	}

	mcpEpoch(conversation: string) {
		return this.resetInProgress(conversation)
			? undefined
			: (this.storage.kv.get<string>(`mcp:epoch:${conversation}`) ?? "");
	}

	beginMcpReset(conversation: string) {
		this.drop(conversation);
		this.resetting.set(conversation, (this.resetting.get(conversation) ?? 0) + 1);
	}

	endMcpReset(conversation: string) {
		const remaining = (this.resetting.get(conversation) ?? 1) - 1;
		if (remaining > 0) {
			this.resetting.set(conversation, remaining);
		} else {
			this.resetting.delete(conversation);
		}
	}

	mcpGrant(conversation: string, target: string, id?: string) {
		return this.sql
			.exec<{ id: string }>(
				`SELECT id FROM mcp_approval_grants WHERE owner = ? AND fingerprint = ? AND revoked = 0
			AND (scope = 'always' OR (scope = 'conversation' AND conversation = ? AND epoch = ?))
			AND (? IS NULL OR id = ?) ORDER BY scope = 'conversation' DESC, id LIMIT 1`,
				this.owner,
				this.fingerprint(target),
				conversation,
				this.mcpEpoch(conversation) ?? null,
				id ?? null,
				id ?? null,
			)
			.toArray()[0]?.id;
	}

	mcpDecision(conversation: string, decision: string, target: string, mode: "ask" | "auto") {
		const [grant] = this.sql
			.exec<{ scope: Grant["scope"] | null; revoked: number }>(
				`SELECT g.scope, g.revoked FROM mcp_approval_grants g JOIN approvals a ON a.id = g.id
			WHERE g.owner = ? AND g.conversation = ? AND g.decision = ? AND g.fingerprint = ?
			AND a.state = 'approved' AND a.attended = ?`,
				this.owner,
				conversation,
				decision,
				this.fingerprint(target),
				OWNER_STARTED,
			)
			.toArray();
		return grant !== undefined && (grant.scope === null || (mode === "ask" && !grant.revoked));
	}

	async ownerCommand(text: string) {
		const [, choice, id, extra] = text.trim().split(/\s+/u);
		if (!extra && id && approvalChoice(choice)) {
			return this.record(id, choice);
		}
		if (choice === "grants" && !id) {
			return this.describeMcpGrants();
		}
		if (choice === "revoke" && id && !extra) {
			return this.revokeMcpGrant(id);
		}
		return choice ? "Use /approvals, /approvals grants, or /approvals revoke ID." : this.queue();
	}

	describeMcpGrants() {
		const grants = this.sql
			.exec<Grant>(
				`SELECT id, conversation, scope, server, tool FROM mcp_approval_grants
			WHERE owner = ? AND scope IS NOT NULL AND revoked = 0 ORDER BY scope, conversation, server, tool, id`,
				this.owner,
			)
			.toArray();
		if (!grants.length) {
			return "No saved MCP approvals. Choose a reuse option on an eligible approval request.";
		}
		return [
			"Saved MCP approvals for exact calls",
			...grants.map(
				({ id, server, tool, scope, conversation }) =>
					`${id} · ${server}/${tool} · ${scope === "always" ? "Always until revoked" : `${conversation} until reset or revoked`}`,
			),
			"To revoke one, send /approvals revoke ID.",
		].join("\n");
	}

	revokeMcpGrant(id: string) {
		const result = this.sql.exec(
			`UPDATE mcp_approval_grants SET revoked = 1
			WHERE id = ? AND owner = ? AND scope IS NOT NULL AND revoked = 0`,
			id,
			this.owner,
		);
		return result.rowsWritten
			? "Saved MCP approval revoked."
			: "No saved MCP approval with that ID. See /approvals grants.";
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

	isFileEdit(id: string) {
		return (
			this.sql
				.exec("SELECT 1 FROM approvals WHERE id = ? AND action = ?", id, FILE_EDIT_ACTION)
				.toArray().length !== 0
		);
	}

	reportProposalDecision(conversation: string, key: string, action = REPORT_PROPOSAL) {
		return this.sql
			.exec<{ report_job: string | null }>(
				`SELECT report_job FROM approvals WHERE conversation = ? AND report_key = ?
			AND action = ? AND state = 'approved' AND attended = ? AND expires > ?`,
				conversation,
				key,
				action,
				OWNER_STARTED,
				Date.now(),
			)
			.toArray()[0];
	}

	recordReportJob(key: string, id: string) {
		this.sql.exec("UPDATE approvals SET report_job = ? WHERE report_key = ?", id, key);
	}

	reportProposalDecisions() {
		return this.sql
			.exec<ApprovalDecision>(
				`SELECT execution, conversation, state AS decision FROM approvals
			WHERE action IN (?, ?) AND state IN ('approved', 'rejected', 'expired') AND report_dispatched IS NULL`,
				REPORT_PROPOSAL,
				SCHEDULE_REMINDER,
			)
			.toArray();
	}

	fileEditDecision(conversation: string, run: string, call: string) {
		const row = this.sql
			.exec<{ digest: string }>(
				`SELECT json_extract(file_edit, '$.digest') AS digest FROM approvals
			WHERE conversation = ? AND action = ? AND state = 'approved' AND expires > ?
			AND json_extract(file_edit, '$.run') = ? AND json_extract(file_edit, '$.call') = ?`,
				conversation,
				FILE_EDIT_ACTION,
				Date.now(),
				run,
				call,
			)
			.toArray()[0];
		return row?.digest;
	}

	isFileEditContinuation(conversation: string, run: string) {
		return (
			run.startsWith(CONTINUATION_PREFIX) &&
			this.decisionFor(conversation, run.slice(CONTINUATION_PREFIX.length))?.action ===
				FILE_EDIT_ACTION
		);
	}

	fileEditDecisions() {
		return this.sql
			.exec<ApprovalDecision>(
				`SELECT execution, conversation, state AS decision FROM approvals
			WHERE action = ? AND state != 'pending' AND expires > ?
			AND json_extract(file_edit, '$.dispatched') IS NULL`,
				FILE_EDIT_ACTION,
				Date.now() - EXPIRES_MS,
			)
			.toArray();
	}

	rejectedFileEdit({ conversation, execution, decision }: ApprovalDecision) {
		const row = this.decisionFor(conversation, execution);
		if (decision === "approved" || row?.state !== decision || row.action !== FILE_EDIT_ACTION) {
			return;
		}
		return this.sql
			.exec<{ run: string }>(
				"SELECT json_extract(file_edit, '$.run') AS run FROM approvals WHERE execution = ?",
				execution,
			)
			.toArray()[0]?.run;
	}

	matchesDecision(conversation: string, execution: string, decision: Exclude<State, "pending">) {
		const row = this.decisionFor(conversation, execution);
		return row !== undefined && row.state === decision;
	}

	turnAccess(conversation: string, run: string): TurnAccess {
		if (run.startsWith(CONTINUATION_PREFIX)) {
			return this.continuationAccess(conversation, run.slice(CONTINUATION_PREFIX.length));
		}
		return run.startsWith("messenger:") || run.startsWith("client:") ? "owner" : "none";
	}

	scheduleRun(conversation: string, run: string) {
		if (run.startsWith("schedule:")) {
			return run;
		}
		if (run.startsWith(CONTINUATION_PREFIX)) {
			return (
				this.decisionFor(conversation, run.slice(CONTINUATION_PREFIX.length))?.schedule_run ??
				undefined
			);
		}
		if (run.startsWith("delegate:")) {
			return this.parentSchedule?.(conversation, run);
		}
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
		this.storage.kv.put(`mcp:epoch:${conversation}`, crypto.randomUUID());
		this.sql.exec(
			"UPDATE mcp_approval_grants SET revoked = 1 WHERE conversation = ? AND scope = 'conversation'",
			conversation,
		);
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
