const MAX_TEXT = 2000;
const MAX_ID = 200;

export type GoalScope = {
	conversation: string;
	id: string;
};

export type GoalSpec = {
	objective?: string;
	criteria: string;
	runLimit: number;
	tokenLimit: number;
};

type ExternalStop = "token_limit" | "cancelled" | "interrupted" | "deployment_limit" | "failed";
type StopReason = "criteria_met" | "run_limit" | ExternalStop;

export type Goal = Omit<GoalSpec, "objective"> & {
	objective: string | null;
	status: "open" | "completed" | "stopped";
	reason: StopReason | null;
	runs: number;
	tokens: number;
	progress: string | null;
	activeOccurrence: string | null;
};

type Claim = "claimed" | "replay" | "busy" | "terminal" | "token_limit" | "missing";

type Settlement = {
	tokens?: number;
	incomplete?: boolean;
} & (
	| { outcome: "continue" | "failed" | "interrupted"; progress?: string }
	| { outcome: "complete"; progress: string }
);

type ActiveOccurrence = GoalScope & { occurrence: string; reserved: number };

const goalFields = `objective, criteria, run_limit AS runLimit,
	token_limit AS tokenLimit, runs, tokens, progress, reason, occurrence AS activeOccurrence,
	CASE WHEN reason IS NULL THEN 'open'
		WHEN reason = 'criteria_met' THEN 'completed' ELSE 'stopped' END AS status`;
const goalRows = `FROM goals LEFT JOIN goal_occurrences AS active
		ON active.conversation = goals.conversation AND active.goal = goals.id AND active.status = 'active'`;

function requirePositiveInteger(value: number, label: string) {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError(`${label} must be a positive safe integer.`);
	}
}

function requireId(value: string) {
	if (!value.trim() || value.length > MAX_ID) {
		throw new RangeError(`Goal, conversation and occurrence IDs must be 1–${MAX_ID} characters.`);
	}
}

/** Cumulative budgets for goal occurrences in the owning Durable Object's SQLite storage. */
export class GoalLedger {
	constructor(private storage: DurableObjectStorage) {}

	private get sql() {
		return this.storage.sql;
	}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS goals (
			conversation TEXT NOT NULL,
			id TEXT NOT NULL,
			objective TEXT,
			criteria TEXT NOT NULL,
			run_limit INTEGER NOT NULL,
			token_limit INTEGER NOT NULL,
			runs INTEGER NOT NULL DEFAULT 0,
			tokens INTEGER NOT NULL DEFAULT 0,
			progress TEXT,
			reason TEXT,
			PRIMARY KEY (conversation, id)
		)`);
		if (
			!this.sql.exec("SELECT 1 FROM pragma_table_info('goals') WHERE name = 'objective'").toArray()
				.length
		) {
			this.sql.exec("ALTER TABLE goals ADD COLUMN objective TEXT");
		}
		this.sql.exec(`CREATE TABLE IF NOT EXISTS goal_occurrences (
			conversation TEXT NOT NULL,
			goal TEXT NOT NULL,
			occurrence TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			reserved INTEGER NOT NULL,
			charged INTEGER NOT NULL,
			PRIMARY KEY (conversation, goal, occurrence),
			FOREIGN KEY (conversation, goal) REFERENCES goals(conversation, id)
		)`);
		this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS goal_active_occurrence
			ON goal_occurrences (conversation, goal) WHERE status = 'active'`);
	}

	create(scope: GoalScope, { objective, criteria, runLimit, tokenLimit }: GoalSpec) {
		requireId(scope.conversation);
		requireId(scope.id);
		requirePositiveInteger(runLimit, "Run limit");
		requirePositiveInteger(tokenLimit, "Token limit");
		criteria = criteria.trim();
		objective = objective?.trim();
		if (objective !== undefined && (!objective || objective.length > MAX_TEXT)) {
			throw new RangeError(`Objective must be 1–${MAX_TEXT} characters.`);
		}
		if (!criteria || criteria.length > MAX_TEXT) {
			throw new RangeError(`Completion criteria must be 1–${MAX_TEXT} characters.`);
		}
		return this.storage.transactionSync(() => {
			const saved = this.get(scope);
			if (saved) {
				if (
					saved.objective !== (objective ?? null) ||
					saved.criteria !== criteria ||
					saved.runLimit !== runLimit ||
					saved.tokenLimit !== tokenLimit
				) {
					throw new Error("This goal ID already has a different definition.");
				}
				return false;
			}
			this.sql.exec(
				"INSERT INTO goals (conversation, id, objective, criteria, run_limit, token_limit) VALUES (?, ?, ?, ?, ?, ?)",
				scope.conversation,
				scope.id,
				objective ?? null,
				criteria,
				runLimit,
				tokenLimit,
			);
			return true;
		});
	}

	get({ conversation, id }: GoalScope): Goal | undefined {
		return this.sql
			.exec<Goal>(
				`SELECT ${goalFields} ${goalRows} WHERE goals.conversation = ? AND goals.id = ?`,
				conversation,
				id,
			)
			.toArray()[0];
	}

	list(conversation: string, limit: number) {
		return this.sql
			.exec<Goal & { id: string }>(
				`SELECT goals.id, ${goalFields} ${goalRows}
				 WHERE goals.conversation = ? ORDER BY goals.rowid DESC LIMIT ?`,
				conversation,
				limit,
			)
			.toArray();
	}

	/** Only remove a generation that authenticated routing will never address again. */
	removeConversation(conversation: string) {
		this.storage.transactionSync(() => {
			this.sql.exec("DELETE FROM goal_occurrences WHERE conversation = ?", conversation);
			this.sql.exec("DELETE FROM goals WHERE conversation = ?", conversation);
		});
	}

	/** Only a fresh claim permits dispatch. The reservation and the run slot are charged now. */
	claim(scope: GoalScope, occurrence: string, reservation: number): Claim {
		requireId(occurrence);
		requirePositiveInteger(reservation, "Token reservation");
		const { conversation, id } = scope;
		return this.storage.transactionSync(() => {
			const goal = this.get(scope);
			if (!goal) {
				return "missing";
			}
			if (
				this.sql
					.exec(
						"SELECT 1 FROM goal_occurrences WHERE conversation = ? AND goal = ? AND occurrence = ?",
						conversation,
						id,
						occurrence,
					)
					.toArray().length
			) {
				return "replay";
			}
			if (goal.reason) {
				return "terminal";
			}
			if (goal.activeOccurrence !== null) {
				return "busy";
			}
			if (reservation > goal.tokenLimit - goal.tokens) {
				return "token_limit";
			}
			this.sql.exec(
				"INSERT INTO goal_occurrences (conversation, goal, occurrence, reserved, charged) VALUES (?, ?, ?, ?, ?)",
				conversation,
				id,
				occurrence,
				reservation,
				reservation,
			);
			this.sql.exec(
				"UPDATE goals SET runs = runs + 1, tokens = tokens + ? WHERE conversation = ? AND id = ?",
				reservation,
				conversation,
				id,
			);
			return "claimed";
		});
	}

	settle(scope: GoalScope, occurrence: string, result: Settlement) {
		return this.storage.transactionSync(() => {
			const goal = this.get(scope);
			if (!goal || goal.activeOccurrence !== occurrence || goal.reason) {
				return false;
			}
			const active = this.sql
				.exec<ActiveOccurrence>(
					`SELECT conversation, goal AS id, occurrence, reserved FROM goal_occurrences
					 WHERE conversation = ? AND goal = ? AND occurrence = ?`,
					scope.conversation,
					scope.id,
					occurrence,
				)
				.one();
			const progress = result.progress?.slice(0, MAX_TEXT).toWellFormed();
			if (result.outcome === "complete" && !progress?.trim()) {
				throw new Error("Completion requires evidence that the criteria were met.");
			}
			this.finish(goal, active, "settled", result, progress);
			return true;
		});
	}

	cancel(scope: GoalScope) {
		return this.stop(scope, "cancelled");
	}

	stop(scope: GoalScope, reason: ExternalStop) {
		return this.storage.transactionSync(() => {
			const { conversation, id } = scope;
			const goal = this.get(scope);
			if (!goal || goal.reason) {
				return false;
			}
			this.sql.exec(
				"UPDATE goal_occurrences SET status = ? WHERE conversation = ? AND goal = ? AND status = 'active'",
				reason,
				conversation,
				id,
			);
			this.sql.exec(
				"UPDATE goals SET reason = ? WHERE conversation = ? AND id = ?",
				reason,
				conversation,
				id,
			);
			return true;
		});
	}

	/** Call at startup, before dispatch, after prior executors have been fenced off. */
	recoverInterrupted() {
		return this.storage.transactionSync(() => {
			const active = this.sql
				.exec<ActiveOccurrence>(
					"SELECT conversation, goal AS id, occurrence, reserved FROM goal_occurrences WHERE status = 'active'",
				)
				.toArray();
			for (const occurrence of active) {
				const goal = this.get(occurrence);
				if (!goal) {
					throw new Error("Active occurrence is missing its goal.");
				}
				this.finish(goal, occurrence, "interrupted", { outcome: "continue" });
			}
			return active.length;
		});
	}

	private finish(
		goal: Goal,
		{ conversation, id, occurrence, reserved }: ActiveOccurrence,
		status: "settled" | "interrupted",
		result: Settlement,
		progress?: string,
	) {
		const observed = result.tokens;
		const charge =
			observed === undefined || !Number.isSafeInteger(observed) || observed < 0
				? reserved
				: result.incomplete
					? Math.max(reserved, observed)
					: observed;
		const previous = goal.tokens - reserved;
		let reason: StopReason | null = null;
		if (charge > goal.tokenLimit - previous) {
			reason = "token_limit";
		} else if (result.outcome === "complete") {
			reason = "criteria_met";
		} else if (result.outcome === "failed" || result.outcome === "interrupted") {
			reason = result.outcome;
		} else if (charge === goal.tokenLimit - previous) {
			reason = "token_limit";
		} else if (goal.runs === goal.runLimit) {
			reason = "run_limit";
		}
		this.sql.exec(
			"UPDATE goal_occurrences SET status = ?, charged = ? WHERE conversation = ? AND goal = ? AND occurrence = ?",
			status,
			charge,
			conversation,
			id,
			occurrence,
		);
		this.sql.exec(
			"UPDATE goals SET tokens = ?, progress = COALESCE(?, progress), reason = ? WHERE conversation = ? AND id = ?",
			Math.min(Number.MAX_SAFE_INTEGER, previous + charge),
			progress ?? null,
			reason,
			conversation,
			id,
		);
	}
}
