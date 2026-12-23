import type { Meter as CallMeter } from "@h82/models";
import { z } from "zod";

const toolCounts = z.record(z.string(), z.number());

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const CHARS_PER_TOKEN = 4;
const FILE_TOKENS = 3000;
const ERROR_CHARS = 200;

export type RunOrigin =
	| "chat"
	| "client"
	| "schedule"
	| "event"
	| "monitor"
	| "delegate"
	| "approval"
	| "other";
export type RunStatus = "running" | "completed" | "error" | "aborted" | "budget";

export interface ModelUsage {
	model: string;
	input: number;
	cached: number;
	output: number;
}

/** What the model wrapper calls around each model call. */
export interface Meter {
	/** Reserves an estimate. Throws when the budget is spent. */
	admit(estimate: number): void | Promise<void>;
	/** Replaces the reservation with what the call used, if it got that far. */
	settle(estimate: number, usage?: ModelUsage): void | Promise<void>;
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

export function meterCalls(meter: Meter): CallMeter {
	return {
		admit: ({ prompt, maxOutputTokens }) => meter.admit(estimateTokens(prompt, maxOutputTokens)),
		settle: ({ prompt, maxOutputTokens }, { modelId }, usage) =>
			meter.settle(
				estimateTokens(prompt, maxOutputTokens),
				usage && {
					model: modelId,
					input: usage.inputTokens.total ?? 0,
					cached: usage.inputTokens.cacheRead ?? 0,
					output: usage.outputTokens.total ?? 0,
				},
			),
	};
}

// A cached token costs about a tenth of a new one, and most of a long conversation is cached.
const SPENT = "input - cached + cached / 10 + output";

/** One record for every run: chat, schedule, event, monitor and delegate. Holds no message text. */
export class Runs {
	// What calls in flight may use, by run. A restart ends the calls and so the holds.
	private holds = new Map<string, number>();

	constructor(
		private sql: SqlStorage,
		private limits: { run: number; day: number },
		private prices: Prices,
		private timeZone: string,
	) {}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS runs (
			id TEXT PRIMARY KEY,
			parent TEXT,
			origin TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'running',
			model TEXT,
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
	}

	/** Starts a run, or picks up the one a restart interrupted. */
	start(id: string, origin: RunOrigin, parent?: string) {
		const now = Date.now();
		this.sql.exec("DELETE FROM runs WHERE started < ?", now - KEEP_MS);
		this.sql.exec(
			`INSERT INTO runs (id, parent, origin, day, started) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET status = 'running', ended = NULL`,
			id,
			parent ?? null,
			origin,
			this.today(),
			now,
		);
	}

	finish(id: string, status: RunStatus, stop?: string) {
		this.holds.delete(id);
		this.sql.exec(
			`UPDATE runs SET status = CASE status WHEN 'budget' THEN status ELSE ? END,
			stop = COALESCE(stop, ?), ended = ? WHERE id = ?`,
			status,
			stop?.slice(0, ERROR_CHARS).toWellFormed() ?? null,
			Date.now(),
			id,
		);
	}

	get(id: string): Row | undefined {
		return this.sql.exec<Row>("SELECT * FROM runs WHERE id = ?", id).toArray()[0];
	}

	any() {
		return this.sql.exec("SELECT 1 FROM runs LIMIT 1").toArray().length > 0;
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

	private spent(payer: string) {
		return this.sql
			.exec<{ total: number }>(
				`SELECT COALESCE(SUM(${SPENT}), 0) AS total FROM runs WHERE id = ? OR parent = ?`,
				payer,
				payer,
			)
			.one().total;
	}

	private spentToday() {
		return this.sql
			.exec<{ total: number; cost: number; unpriced: number }>(
				`SELECT COALESCE(SUM(${SPENT}), 0) AS total, COALESCE(SUM(cost), 0) AS cost,
				COALESCE(SUM(unpriced), 0) AS unpriced FROM runs WHERE day = ?`,
				this.today(),
			)
			.one();
	}

	/** Why the run can't make a call that may use `estimate` tokens, if it can't. */
	refusal(id: string, estimate = 0) {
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
				if (usage) {
					this.record(id, usage);
				}
			},
		};
	}

	private record(id: string, { model, input, cached, output }: ModelUsage) {
		const price = this.prices[model];
		const cost = price
			? ((input - cached) * price.input + cached * price.cached + output * price.output) / 1_000_000
			: 0;
		this.sql.exec(
			`UPDATE runs SET model = ?, input = input + ?, cached = cached + ?, output = output + ?,
			cost = cost + ?, unpriced = unpriced + ? WHERE id = ?`,
			model,
			input,
			cached,
			output,
			cost,
			price ? 0 : 1,
			id,
		);
	}

	/** Lines for `/status`. */
	report(limit = 5) {
		const today = this.spentToday();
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
