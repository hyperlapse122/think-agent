import type { Meter as CallMeter } from "@h82/models";
import { z } from "zod";
import { modelSelectionSchema } from "./model-settings.ts";
import type { BackgroundModelPurpose, ModelSelection } from "./model-settings.ts";

const toolCounts = z.record(z.string(), z.number());

export const KEEP_RUNS_MS = 30 * 24 * 60 * 60 * 1000;
const CHARS_PER_TOKEN = 4;
const FILE_TOKENS = 3000;
const ERROR_CHARS = 200;
const backgroundModelColumn = { monitor: "monitor_model", schedule: "schedule_model" } as const;

export type RunOrigin =
	| "chat"
	| "client"
	| "schedule"
	| "event"
	| "monitor"
	| "delegate"
	| "approval"
	| "skill review"
	| "goal"
	| "other";
export type RunStatus = "running" | "completed" | "error" | "aborted" | "budget";
export type AuxiliaryPurpose =
	| "compaction"
	| "capability check"
	| "skill learning"
	| "skill review"
	| "goal";

export interface ModelUsage {
	model: string;
	purpose?: AuxiliaryPurpose;
	input: number;
	cached: number;
	output: number;
	incomplete?: boolean;
}

/** What the model wrapper calls around each model call. */
export interface Meter {
	/** Reserves an estimate. Throws when the budget is spent. */
	admit(estimate: number): void | Promise<void>;
	/** Replaces the reservation with what the call used, if it got that far. */
	settle(estimate: number, usage?: ModelUsage): void | Promise<void>;
	recordInput?(tokens: number): void;
}

export type Prices = Readonly<Record<string, { input: number; cached: number; output: number }>>;

type Row = {
	id: string;
	parent: string | null;
	origin: RunOrigin;
	status: RunStatus;
	model: string | null;
	input: number;
	cached: number;
	output: number;
	cost: number;
	unpriced: number;
	tools: string;
	stop: string | null;
	started: number;
	ended: number | null;
};

export class BudgetError extends Error {
	override name = "BudgetError";
}

/** Rough size of a call before it runs: its prompt, and the output it may write. */
export function estimateTokens(prompt: unknown, maxOutputTokens = 0) {
	let files = 0;
	const text = JSON.stringify(prompt, (key, value: unknown) => {
		if (key !== "data") {
			return value;
		}
		// The bytes of an image or a document say nothing about its tokens.
		files += 1;
		return undefined;
	});
	return Math.ceil(text.length / CHARS_PER_TOKEN) + files * FILE_TOKENS + maxOutputTokens;
}

export function meterCalls(meter: Meter, purpose?: AuxiliaryPurpose): CallMeter {
	const estimate = ({ prompt, maxOutputTokens }: Parameters<CallMeter["admit"]>[0]) =>
		purpose === "skill review" || purpose === "goal"
			? new TextEncoder().encode(JSON.stringify(prompt)).byteLength + 512 + (maxOutputTokens ?? 0)
			: estimateTokens(prompt, maxOutputTokens);
	return {
		admit: (call) => meter.admit(estimate(call)),
		settle: (call, { modelId }, usage) => {
			const input = usage?.inputTokens.total;
			if (input !== undefined) {
				meter.recordInput?.(input);
			}
			return meter.settle(
				estimate(call),
				usage && {
					model: modelId,
					purpose,
					input: input ?? 0,
					cached: usage.inputTokens.cacheRead ?? 0,
					output: usage.outputTokens.total ?? 0,
					...(input === undefined || usage.outputTokens.total === undefined
						? { incomplete: true }
						: null),
				},
			);
		},
	};
}

// A cached token costs about a tenth of a new one, and most of a long conversation is cached.
const CACHE_DISCOUNT = 10;
const SPENT = `input - cached + cached / ${CACHE_DISCOUNT} + output`;

type ReportBudget = { id: string; token_limit: number; charged: number };

/** One record for every run: chat, schedule, event, monitor and delegate. Holds no message text. */
export class Runs {
	// What calls in flight may use, by run. A restart ends the calls and so the holds.
	private holds = new Map<string, number>();

	constructor(
		private storage: DurableObjectStorage,
		private limits: { run: number; day: number },
		private prices: Prices,
		private timeZone: string,
	) {}

	private get sql() {
		return this.storage.sql;
	}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS runs (
			id TEXT PRIMARY KEY,
			parent TEXT,
			origin TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'running',
			model TEXT,
			monitor_model TEXT,
			schedule_model TEXT,
			report_run TEXT,
			input INTEGER NOT NULL DEFAULT 0,
			cached INTEGER NOT NULL DEFAULT 0,
			output INTEGER NOT NULL DEFAULT 0,
			cost REAL NOT NULL DEFAULT 0,
			unpriced INTEGER NOT NULL DEFAULT 0,
			tools TEXT NOT NULL DEFAULT '{}',
			stop TEXT,
			day TEXT NOT NULL,
			started INTEGER NOT NULL,
			ended INTEGER
		)`);
		if (
			!this.sql
				.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'has_legacy_usage'")
				.toArray().length
		) {
			this.sql.exec("ALTER TABLE runs ADD COLUMN has_legacy_usage INTEGER");
		}
		for (const column of [...Object.values(backgroundModelColumn), "report_run"]) {
			if (
				!this.sql.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name = ?", column).toArray()
					.length
			) {
				this.sql.exec(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
			}
		}
		if (
			!this.sql.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'reviewed'").toArray()
				.length
		) {
			this.sql.exec("ALTER TABLE runs ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0");
		}
		this.sql.exec(
			"UPDATE runs SET status = 'aborted', ended = ? WHERE origin = 'skill review' AND status = 'running'",
			Date.now(),
		);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS run_model_usage (
			run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			purpose TEXT NOT NULL,
			model TEXT NOT NULL,
			input INTEGER NOT NULL,
			cached INTEGER NOT NULL,
			output INTEGER NOT NULL,
			cost REAL NOT NULL,
			unpriced INTEGER NOT NULL,
			PRIMARY KEY (run_id, purpose, model)
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS report_run_budgets (
			id TEXT PRIMARY KEY,
			token_limit INTEGER,
			charged REAL NOT NULL DEFAULT 0,
			updated INTEGER NOT NULL,
			model_selection TEXT
		)`);
		if (
			!this.sql
				.exec(
					"SELECT 1 FROM pragma_table_info('report_run_budgets') WHERE name = 'model_selection'",
				)
				.toArray().length
		) {
			this.sql.exec("ALTER TABLE report_run_budgets ADD COLUMN model_selection TEXT");
		}
		this.sql.exec(
			"CREATE INDEX IF NOT EXISTS report_run_budgets_updated ON report_run_budgets(updated)",
		);
	}

	snapshotReportBudget(id: string, limit?: number) {
		const now = Date.now();
		this.sql.exec("DELETE FROM report_run_budgets WHERE updated < ?", now - KEEP_RUNS_MS);
		this.sql.exec(
			"INSERT INTO report_run_budgets (id, token_limit, updated) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
			id,
			limit ?? null,
			now,
		);
	}

	// A report can be queued before its execution row exists.
	queuedReportModel(id: string) {
		const row = this.sql
			.exec<{ model_selection: string | null }>(
				"SELECT model_selection FROM report_run_budgets WHERE id = ?",
				id,
			)
			.toArray()[0];
		return row?.model_selection
			? modelSelectionSchema.parse(JSON.parse(row.model_selection))
			: undefined;
	}

	snapshotReportModel(id: string, selection: ModelSelection) {
		this.sql.exec(
			"UPDATE report_run_budgets SET model_selection = ? WHERE id = ? AND model_selection IS NULL",
			JSON.stringify(selection),
			id,
		);
	}

	/** Starts a run, or picks up the one a restart interrupted. */
	start(id: string, origin: RunOrigin, parent?: string, reportRun?: string) {
		const now = Date.now();
		this.sql.exec("DELETE FROM runs WHERE started < ?", now - KEEP_RUNS_MS);
		this.sql.exec(
			`INSERT INTO runs (id, parent, origin, day, started, report_run) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET status = 'running', ended = NULL`,
			id,
			parent ?? null,
			origin,
			this.today(),
			now,
			reportRun ?? null,
		);
	}

	/** Settles a run once, including when reset races with a response hook. */
	finish(id: string, status: RunStatus, stop?: string) {
		this.holds.delete(id);
		this.sql.exec(
			`UPDATE runs SET status = CASE status WHEN 'budget' THEN status ELSE ? END,
			stop = COALESCE(stop, ?), ended = ? WHERE id = ? AND ended IS NULL`,
			status,
			stop?.slice(0, ERROR_CHARS).toWellFormed() ?? null,
			Date.now(),
			id,
		);
	}

	get(id: string): Row | undefined {
		return this.sql.exec<Row>("SELECT * FROM runs WHERE id = ?", id).toArray()[0];
	}

	claimSkillReview(id: string) {
		return (
			this.sql
				.exec(
					"UPDATE runs SET reviewed = 1 WHERE id = ? AND status = 'completed' AND reviewed = 0 RETURNING id",
					id,
				)
				.toArray().length > 0
		);
	}

	skillReviewMeter(id: string, limit: number): Meter {
		const meter = this.meter(id);
		const key = "skill-review:tokens";
		return {
			admit: (estimate) => {
				const spent = this.storage.kv.get<number>(key) ?? 0;
				if (spent + estimate > limit) {
					const reason = "The background skill review token limit is reached.";
					this.stop(id, reason);
					throw new BudgetError(reason);
				}
				void meter.admit(estimate);
				// Keep the reservation if the worker stops or the provider returns no usage.
				this.storage.kv.put(key, spent + estimate);
			},
			settle: (estimate, usage) => {
				void meter.settle(estimate, usage);
				if (usage && usage.input > 0 && usage.output > 0) {
					const spent =
						(this.storage.kv.get<number>(key) ?? 0) - estimate + usage.input + usage.output;
					this.storage.kv.put(key, spent);
					if (spent > limit) {
						const reason = "The model exceeded the background skill review token limit.";
						this.stop(id, reason);
						throw new BudgetError(reason);
					}
				}
			},
		};
	}

	backgroundModel(id: string, origin: BackgroundModelPurpose) {
		const [row] = this.sql
			.exec<{ snapshot: string | null }>(
				`SELECT ${backgroundModelColumn[origin]} AS snapshot FROM runs WHERE id = ? AND origin = ?`,
				id,
				origin,
			)
			.toArray();
		return row?.snapshot ? modelSelectionSchema.parse(JSON.parse(row.snapshot)) : undefined;
	}

	saveBackgroundModel(id: string, origin: BackgroundModelPurpose, selection: ModelSelection) {
		const column = backgroundModelColumn[origin];
		const { snapshot } = this.sql
			.exec<{ snapshot: string }>(
				`UPDATE runs SET ${column} = COALESCE(${column}, ?)
				 WHERE id = ? AND origin = ? RETURNING ${column} AS snapshot`,
				JSON.stringify(selection),
				id,
				origin,
			)
			.one();
		return modelSelectionSchema.parse(JSON.parse(snapshot));
	}

	countTool(id: string, name: string) {
		const run = this.get(id);
		if (run) {
			const tools = toolCounts.parse(JSON.parse(run.tools));
			tools[name] = (tools[name] ?? 0) + 1;
			this.sql.exec("UPDATE runs SET tools = ? WHERE id = ?", JSON.stringify(tools), id);
		}
	}

	/** The run that pays: a delegate spends its parent's budget. */
	private payer(id: string): string {
		return this.get(id)?.parent ?? id;
	}

	private reportBudget(payer: string) {
		return this.sql
			.exec<ReportBudget>(
				`SELECT id, token_limit, charged FROM report_run_budgets
				 WHERE id = COALESCE((SELECT report_run FROM runs WHERE id = ?), ?) AND token_limit IS NOT NULL`,
				payer,
				payer,
			)
			.toArray()[0];
	}

	hasReportTokenCap(id: string) {
		return this.reportBudget(id) !== undefined;
	}

	private chargeReport(id: string, tokens: number) {
		return this.sql
			.exec<ReportBudget>(
				`UPDATE report_run_budgets SET charged = charged + ?, updated = ? WHERE id = ?
				 RETURNING id, token_limit, charged`,
				tokens,
				Date.now(),
				id,
			)
			.one();
	}

	private spent(payer: string) {
		return this.sql
			.exec<{ total: number }>(
				`SELECT COALESCE(SUM(${SPENT}), 0) AS total FROM runs WHERE id = ? OR parent = ?`,
				payer,
				payer,
			)
			.one().total;
	}

	private spentToday(day = this.today()) {
		return this.sql
			.exec<{ total: number; cost: number; unpriced: number }>(
				`SELECT COALESCE(SUM(${SPENT}), 0) AS total, COALESCE(SUM(cost), 0) AS cost,
				COALESCE(SUM(unpriced), 0) AS unpriced FROM runs WHERE day = ?`,
				day,
			)
			.one();
	}

	/** Why the run can't make a call that may use `estimate` tokens, if it can't. */
	private deploymentRefusal(id: string, estimate: number) {
		const payer = this.payer(id);
		let held = 0;
		let allHeld = 0;
		for (const [run, tokens] of this.holds) {
			allHeld += tokens;
			held += this.payer(run) === payer ? tokens : 0;
		}
		if (this.spent(payer) + held + estimate > this.limits.run) {
			return `This run reached its limit of ${this.limits.run} tokens.`;
		}
		if (this.spentToday().total + allHeld + estimate > this.limits.day) {
			return `Today's limit of ${this.limits.day} tokens is reached.`;
		}
	}

	private reportRefusal(budget: ReportBudget | undefined, estimate: number) {
		if (
			budget &&
			(budget.charged >= budget.token_limit || budget.charged + estimate > budget.token_limit)
		) {
			return `This run reached its report token cap of ${budget.token_limit}.`;
		}
	}

	refusal(id: string, estimate = 0) {
		return (
			this.deploymentRefusal(id, estimate) ??
			this.reportRefusal(this.reportBudget(this.payer(id)), estimate)
		);
	}

	stop(id: string, reason: string) {
		this.sql.exec("UPDATE runs SET status = 'budget', stop = ? WHERE id = ?", reason, id);
	}

	meter(id: string): Meter {
		return {
			admit: (estimate) => {
				const refusal = this.refusal(id, estimate);
				if (refusal) {
					this.stop(id, refusal);
					throw new BudgetError(refusal);
				}
				const budget = this.reportBudget(this.payer(id));
				if (budget) {
					// Keep the estimate if a restart or a provider failure leaves usage unknown.
					this.chargeReport(budget.id, estimate);
				}
				// Parallel calls see each other's holds, so they can't pass the limit together.
				this.holds.set(id, (this.holds.get(id) ?? 0) + estimate);
			},
			settle: (estimate, usage) => {
				const left = (this.holds.get(id) ?? 0) - estimate;
				if (left > 0) {
					this.holds.set(id, left);
				} else {
					this.holds.delete(id);
				}
				if (!usage) {
					return;
				}
				const refusal = this.storage.transactionSync(() => {
					this.record(id, usage);
					const budget = this.reportBudget(this.payer(id));
					if (budget && !usage.incomplete) {
						const actual =
							usage.input - usage.cached + usage.cached / CACHE_DISCOUNT + usage.output;
						const settled = this.chargeReport(budget.id, actual - estimate);
						if (settled.charged > settled.token_limit) {
							const reason = `The model exceeded this run's report token cap of ${settled.token_limit}.`;
							this.stop(id, reason);
							return reason;
						}
					}
				});
				if (refusal) {
					throw new BudgetError(refusal);
				}
			},
		};
	}

	private record(id: string, { model, purpose, input, cached, output }: ModelUsage) {
		const price = Object.hasOwn(this.prices, model) ? this.prices[model] : undefined;
		const cost = price
			? ((input - cached) * price.input + cached * price.cached + output * price.output) / 1_000_000
			: 0;
		const unpriced = price ? 0 : 1;
		this.sql.exec(
			`UPDATE runs SET has_legacy_usage = COALESCE(has_legacy_usage, model IS NOT NULL),
				model = ?, input = input + ?, cached = cached + ?, output = output + ?,
				cost = cost + ?, unpriced = unpriced + ? WHERE id = ?`,
			model,
			input,
			cached,
			output,
			cost,
			unpriced,
			id,
		);
		this.sql.exec(
			`INSERT INTO run_model_usage (run_id, purpose, model, input, cached, output, cost, unpriced)
				SELECT id, COALESCE(?, origin), ?, ?, ?, ?, ?, ? FROM runs WHERE id = ?
				ON CONFLICT (run_id, purpose, model) DO UPDATE SET
					input = input + excluded.input, cached = cached + excluded.cached,
					output = output + excluded.output,
					cost = cost + excluded.cost, unpriced = unpriced + excluded.unpriced`,
			purpose ?? null,
			model,
			input,
			cached,
			output,
			cost,
			unpriced,
			id,
		);
	}

	private modelReport(day: string) {
		const groups = this.sql
			.exec<{
				purpose: RunOrigin | AuxiliaryPurpose;
				model: string;
				input: number;
				cached: number;
				cost: number;
				unpriced: number;
			}>(
				`SELECT purpose, run_model_usage.model, SUM(run_model_usage.input) AS input,
				SUM(run_model_usage.cached) AS cached, SUM(run_model_usage.cost) AS cost,
				SUM(run_model_usage.unpriced) AS unpriced
				FROM runs JOIN run_model_usage ON runs.id = run_model_usage.run_id WHERE runs.day = ?
				GROUP BY purpose, run_model_usage.model ORDER BY purpose, run_model_usage.model`,
				day,
			)
			.toArray();
		// Runs with no new settlements still use the original model field as the migration signal.
		const legacy = this.sql
			.exec(
				"SELECT 1 FROM runs WHERE day = ? AND COALESCE(has_legacy_usage, model IS NOT NULL) LIMIT 1",
				day,
			)
			.toArray().length;
		if (!groups.length && !legacy) {
			return [];
		}
		return [
			"",
			"Today's model usage by purpose",
			...groups.map(({ purpose, model, input, cached, cost, unpriced }) => {
				const cache =
					input > 0 ? `${((100 * cached) / input).toFixed(1)}% cache hit` : "no input tokens";
				return `${purpose} · ${model}: ${cache}, ${money(cost, unpriced)}`;
			}),
			...(legacy ? ["Older usage is included in today's total without a breakdown."] : []),
		];
	}

	/** Lines for `/status`. */
	report(limit = 5) {
		const day = this.today();
		const today = this.spentToday(day);
		const rows = this.sql
			.exec<Row>("SELECT * FROM runs ORDER BY started DESC, rowid DESC LIMIT ?", limit)
			.toArray();
		return [
			`Today: ${Math.round(today.total)} of ${this.limits.day} budget tokens, ${money(today.cost, today.unpriced)}`,
			...rows.map((run) => {
				const seconds = Math.round(((run.ended ?? Date.now()) - run.started) / 1000);
				const calls = toolCounts.parse(JSON.parse(run.tools));
				const tools = Object.entries(calls).map(([name, count]) => `${name}×${count}`);
				return [
					`${run.origin} ${run.status} ${seconds}s`,
					`${run.input + run.output} tokens`,
					money(run.cost, run.unpriced),
					tools.join(", "),
					run.stop ?? "",
				]
					.filter(Boolean)
					.join(", ");
			}),
			...this.modelReport(day),
		];
	}

	private today() {
		return new Date().toLocaleDateString("en-CA", { timeZone: this.timeZone });
	}
}

function money(cost: number, unpriced: number) {
	const known = `$${cost.toFixed(4)}`;
	return unpriced === 0
		? known
		: cost > 0
			? `${known} plus calls with no known price`
			: "price unknown";
}
