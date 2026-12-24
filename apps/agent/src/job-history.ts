import { KEEP_SETTLED_MS, KEEP_UNRESOLVED_MS } from "./deliveries.ts";
import type { DeliveryState } from "./deliveries.ts";
import { filterCredentialText } from "./credential-filter.ts";
import {
	dispatchReminder,
	manualReminderOccurrence,
	manualReminderSchema,
	reminderOccurrence,
} from "./reminders.ts";
import type { Reminder, ReminderDispatchHost, ReminderState } from "./reminders.ts";
import { KEEP_RUNS_MS } from "./runs.ts";
import type { Runs, RunStatus } from "./runs.ts";

export type Timing = "one-shot" | "UTC cron" | "wall-clock";
type Dispatch = "observed" | "dispatched" | "expired" | "error";
type Job = {
	mode: Reminder["mode"];
	timing: Timing;
	zone?: string;
	next?: number;
	status?: "active" | "paused";
};
type Occurrence = {
	due: number;
	dispatch: Dispatch | null;
	timing: Timing | null;
	zone: string | null;
	conversation: string | null;
	execution: RunStatus | null;
	started: number | null;
	ended: number | null;
	delivery: DeliveryState | null;
	delivery_updated: number | null;
	mode: Reminder["mode"];
};
type ManualRun = {
	id: string;
	requested: number;
	payload: string | null;
};

const MAX_OCCURRENCES = 10;
const deliveryLabels: Record<DeliveryState, string> = {
	pending: "pending",
	sending: "send started, outcome unknown",
	sent: "accepted by Telegram",
	uncertain: "uncertain",
	failed: "failed",
	cancelled: "dismissed (receipt unknown)",
};

/** The callback records facts that the scheduler discards after advancing or cancelling a job. */
export class JobHistory {
	constructor(
		private sql: SqlStorage,
		private runs: Runs,
	) {}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS job_occurrences (
			occurrence TEXT PRIMARY KEY,
			due INTEGER NOT NULL,
			mode TEXT NOT NULL,
			timing TEXT NOT NULL,
			zone TEXT,
			conversation TEXT,
			dispatch TEXT NOT NULL
		)`);
		this.sql.exec("CREATE INDEX IF NOT EXISTS job_occurrences_due ON job_occurrences(due)");
		this.sql.exec(`CREATE TABLE IF NOT EXISTS job_manual_runs (
			request INTEGER PRIMARY KEY,
			id TEXT NOT NULL,
			occurrence TEXT NOT NULL UNIQUE,
			requested INTEGER NOT NULL,
			mode TEXT NOT NULL,
			payload TEXT,
			conversation TEXT,
			dispatch TEXT NOT NULL DEFAULT 'observed'
		)`);
		this.sql.exec(
			"CREATE INDEX IF NOT EXISTS job_manual_runs_history ON job_manual_runs(id, request)",
		);
	}

	manualRun(request: number) {
		return this.sql
			.exec<ManualRun>(
				"SELECT id, requested, payload FROM job_manual_runs WHERE request = ?",
				request,
			)
			.toArray()[0];
	}

	queueManual(
		id: string,
		request: number,
		requested: number,
		reminder: Reminder,
		recurring: ReminderState,
	) {
		const occurrence = manualReminderOccurrence(id, request);
		this.sql.exec("DELETE FROM job_manual_runs WHERE requested < ?", requested - KEEP_RUNS_MS);
		this.sql.exec(
			`INSERT INTO job_manual_runs (request, id, occurrence, requested, mode, payload)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			request,
			id,
			occurrence,
			requested,
			reminder.mode,
			JSON.stringify(reminder),
		);
		if (reminder.mode === "report") {
			const run = `schedule:${occurrence}`;
			this.runs.snapshotReportBudget(run, recurring.tokenCap(id));
			recurring.reportTools.snapshot(id, run);
		}
	}

	async dispatchManual(request: number, host: ReminderDispatchHost) {
		const entry = this.manualRun(request);
		if (!entry?.payload) {
			return;
		}
		try {
			const reminder = manualReminderSchema.parse(JSON.parse(entry.payload));
			const dispatch = await dispatchReminder(entry.id, reminder, entry.requested, host, request);
			this.sql.exec(
				"UPDATE job_manual_runs SET dispatch = ?, payload = NULL WHERE request = ?",
				dispatch,
				request,
			);
		} catch (error) {
			this.sql.exec("UPDATE job_manual_runs SET dispatch = 'error' WHERE request = ?", request);
			throw error;
		}
	}

	dispatchScheduled(
		id: string,
		reminder: Reminder,
		at: number,
		timing: Timing,
		recurring: ReminderState,
		host: ReminderDispatchHost,
	) {
		if (timing !== "one-shot" && !recurring.allowsOccurrence(id, at)) {
			return;
		}
		const text = recurring.text(id, reminder.text, at);
		return this.dispatch(
			id,
			at,
			{
				mode: reminder.mode,
				timing,
				zone: timing === "wall-clock" ? recurring.timeZone : undefined,
			},
			() =>
				dispatchReminder(id, { ...reminder, text }, at, {
					message: host.message,
					report: (conversation, run, prompt, metadata) => {
						this.runs.snapshotReportBudget(run, recurring.tokenCap(id));
						recurring.reportTools.snapshot(id, run);
						return host.report(conversation, run, prompt, metadata);
					},
				}),
		);
	}

	private async dispatch(
		id: string,
		at: number,
		job: Job,
		run: () => Promise<"dispatched" | "expired">,
	) {
		const cutoff = Math.floor((Date.now() - KEEP_RUNS_MS) / 1000);
		this.sql.exec("DELETE FROM job_occurrences WHERE due < ?", cutoff);
		const due = Math.floor(at / 1000);
		if (due < cutoff) {
			return;
		}
		const key = reminderOccurrence(id, at);
		this.sql.exec(
			`INSERT INTO job_occurrences (occurrence, due, mode, timing, zone, dispatch)
			 VALUES (?, ?, ?, ?, ?, 'observed') ON CONFLICT (occurrence) DO NOTHING`,
			key,
			due,
			job.mode,
			job.timing,
			job.zone ?? null,
		);
		const { dispatch } = this.sql
			.exec<{ dispatch: Dispatch }>(
				"SELECT dispatch FROM job_occurrences WHERE occurrence = ?",
				key,
			)
			.one();
		if (dispatch === "dispatched" || dispatch === "expired") {
			return;
		}
		try {
			this.recordDispatch(key, await run());
		} catch (error) {
			this.recordDispatch(key, "error");
			throw error;
		}
	}

	private recordDispatch(key: string, dispatch: Dispatch) {
		this.sql.exec(
			`UPDATE job_occurrences SET dispatch = ?
			 WHERE occurrence = ? AND dispatch IN ('observed', 'error')`,
			dispatch,
			key,
		);
	}

	startReport(run: string, conversation: string) {
		const occurrence = run.slice("schedule:".length);
		if (occurrence.includes(":manual:")) {
			this.sql.exec(
				"UPDATE job_manual_runs SET conversation = ? WHERE occurrence = ?",
				conversation,
				occurrence,
			);
			return;
		}
		this.sql.exec(
			"UPDATE job_occurrences SET conversation = ? WHERE occurrence = ?",
			conversation,
			occurrence,
		);
	}

	report(id: string, active?: Job) {
		const now = Date.now();
		const rows = this.sql
			.exec<Occurrence>(
				`WITH delivery_evidence AS (
					SELECT substr(key, length('turn:schedule:') + 1) AS occurrence, kind, state, updated
					FROM deliveries
					WHERE key >= 'turn:schedule:' || ?1 || ':' AND key < 'turn:schedule:' || ?1 || ';'
					  AND kind = 'turn'
					  AND (state IN ('pending', 'sending') OR updated >= CASE
					       WHEN state IN ('sent', 'cancelled') THEN ?4 ELSE ?3 END)
					UNION ALL
					SELECT substr(key, length('reminder:') + 1), kind, state, updated
					FROM deliveries
					WHERE key >= 'reminder:' || ?1 || ':' AND key < 'reminder:' || ?1 || ';'
					  AND kind = 'reminder'
					  AND (state IN ('pending', 'sending') OR updated >= CASE
					       WHEN state IN ('sent', 'cancelled') THEN ?4 ELSE ?3 END)
				), keys(occurrence) AS (
					SELECT occurrence FROM job_occurrences
					WHERE occurrence >= ?1 || ':' AND occurrence < ?1 || ';'
					UNION
					SELECT substr(id, length('schedule:') + 1) FROM runs
					WHERE id >= 'schedule:' || ?1 || ':' AND id < 'schedule:' || ?1 || ';'
					  AND origin = 'schedule'
					UNION
					SELECT occurrence FROM delivery_evidence
				), due_keys AS (
					SELECT occurrence, CAST(substr(occurrence, length(?1) + 2) AS INTEGER) AS due
					FROM keys
				)
				SELECT o.due, o.dispatch, o.timing, o.zone, o.conversation,
					o.execution, o.started, o.ended, o.mode, d.state AS delivery, d.updated AS delivery_updated
				FROM (
					SELECT k.occurrence, k.due, j.dispatch, j.timing, j.zone, j.conversation,
						r.status AS execution, r.started, r.ended,
						COALESCE(j.mode, CASE WHEN r.id IS NULL AND reminder.state IS NOT NULL
						                     THEN 'message' ELSE 'report' END) AS mode
					FROM due_keys AS k
					LEFT JOIN job_occurrences AS j ON j.occurrence = k.occurrence
					LEFT JOIN runs AS r ON r.id = 'schedule:' || k.occurrence AND r.origin = 'schedule'
					LEFT JOIN delivery_evidence AS reminder ON reminder.occurrence = k.occurrence AND reminder.kind = 'reminder'
					WHERE k.due BETWEEN ?2 AND 8640000000000
						AND k.occurrence = ?1 || ':' || k.due
					ORDER BY k.due DESC LIMIT ?5
				) AS o
				LEFT JOIN delivery_evidence AS d ON d.occurrence = o.occurrence
					AND d.kind = CASE o.mode WHEN 'message' THEN 'reminder' ELSE 'turn' END
				ORDER BY o.due DESC`,
				id,
				Math.max(0, Math.floor((now - KEEP_RUNS_MS) / 1000)),
				now - KEEP_UNRESOLVED_MS,
				now - KEEP_SETTLED_MS,
				MAX_OCCURRENCES,
			)
			.toArray();
		const manual = this.sql
			.exec<Occurrence & { request: number }>(
				`SELECT j.request, j.requested / 1000.0 AS due, j.mode, j.dispatch, j.conversation,
					NULL AS timing, NULL AS zone, r.status AS execution, r.started, r.ended,
					d.state AS delivery, d.updated AS delivery_updated
				FROM job_manual_runs AS j
				LEFT JOIN runs AS r ON r.id = 'schedule:' || j.occurrence AND r.origin = 'schedule'
				LEFT JOIN deliveries AS d
					ON d.key = (CASE j.mode WHEN 'message' THEN 'reminder:' ELSE 'turn:schedule:' END) || j.occurrence
					AND d.kind = CASE j.mode WHEN 'message' THEN 'reminder' ELSE 'turn' END
					AND (d.state IN ('pending', 'sending') OR d.updated >= CASE
						WHEN d.state IN ('sent', 'cancelled') THEN ?4 ELSE ?3 END)
				WHERE j.id = ?1 AND j.requested >= ?2
				ORDER BY j.request DESC LIMIT ?5`,
				id,
				now - KEEP_RUNS_MS,
				now - KEEP_UNRESOLVED_MS,
				now - KEEP_SETTLED_MS,
				MAX_OCCURRENCES,
			)
			.toArray();
		if (!active && rows.length === 0 && manual.length === 0) {
			return "No active job or retained history matches that ID. Check the ID in your reminders and reports.";
		}
		const paused = active?.status === "paused";
		const status = active
			? `${paused ? "Paused" : "Active"} ${label(active.mode)} · ${active.timing}${active.zone ? ` · ${active.zone}` : ""}`
			: "No active schedule.";
		return [
			`Job ${id}`,
			status,
			...(paused ? [`Use /reminders resume ${id} to start it again.`] : []),
			...(active?.next === undefined ? [] : [`Next due ${new Date(active.next).toISOString()}`]),
			...rows.map((row) => formatOccurrence(row)),
			...(manual.length
				? ["Manual runs", ...manual.map((row) => formatOccurrence(row, row.request))]
				: rows.length
					? []
					: ["No recorded occurrences."]),
		].join("\n\n");
	}
}

function label(mode: Reminder["mode"]) {
	return mode === "message" ? "reminder" : "scheduled report";
}

function formatOccurrence(row: Occurrence, request?: number) {
	const due = new Date(row.due * 1000);
	const local = row.zone
		? ` (${new Intl.DateTimeFormat("en-GB", {
				dateStyle: "medium",
				timeStyle: "short",
				timeZone: row.zone,
			}).format(due)} · ${row.zone})`
		: "";
	const dispatch: Record<Dispatch, string> = {
		observed: request === undefined ? "callback recorded, outcome unknown" : "queued for dispatch",
		dispatched: row.mode === "message" ? "callback completed" : "queued",
		expired: "skipped after the 24-hour cutoff",
		error: "dispatch attempt failed",
	};
	const execution = row.execution ?? (row.dispatch && dispatch[row.dispatch]) ?? "unknown";
	const executionTime =
		row.started === null
			? ""
			: ` · started ${new Date(row.started).toISOString()}${row.ended === null ? "" : ` · ended ${new Date(row.ended).toISOString()}`}`;
	const deliveryTime =
		row.delivery_updated === null ? "" : ` · ${new Date(row.delivery_updated).toISOString()}`;
	return [
		request === undefined
			? `Due ${due.toISOString()}${local} · ${label(row.mode)}${row.timing ? ` · ${row.timing}` : ""}`
			: `Requested ${due.toISOString()} · ${label(row.mode)} · request ${request}`,
		`Execution: ${execution}${row.conversation ? ` · chat ${filterCredentialText(row.conversation)}` : ""}${executionTime}`,
		`Delivery: ${row.delivery ? deliveryLabels[row.delivery] : "unknown"}${deliveryTime}`,
	].join("\n");
}
