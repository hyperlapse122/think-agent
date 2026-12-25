import type { ThinkWallClockSchedule, ThinkScheduledTasks } from "@cloudflare/think";
import { tool } from "ai";
import type { Schedule } from "agents";
import { z } from "zod";
import { containsCredential, CREDENTIAL_BLOCKED } from "./credential-filter.ts";
import { blockedInstruction, INSTRUCTION_BLOCKED } from "./instruction-scan.ts";
import type { Outgoing } from "./deliveries.ts";
import { ownerRefusal } from "./dispatch-policy.ts";
import type { TurnAccess } from "./dispatch-policy.ts";
import type { ModelPick } from "./model-settings.ts";
import { ReportTools } from "./report-tools.ts";
import { skillRevisionSchema } from "./skills.ts";
import type { Skills } from "./skills.ts";

const callback = "deliverReminder";
const RECURRING_KEY = "recurring:v1";
const TOKEN_CAP_PREFIX = "reminder-token-cap:";
const MODEL_PREFIX = "reminder-model:";
const RECEIPT_PREFIX = "reminder-creation:";
const MAX_RECURRING = 50;
const MISSED_AFTER_MS = 24 * 60 * 60 * 1000;

const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const TIME = String.raw`(?:[01]\d|2[0-3]):[0-5]\d`;
const LOCAL = new RegExp(`^every (?:day|weekday|week on ${DAY}(?:,${DAY})*) at ${TIME}$`, "u");

function isLocalSchedule(value: string): value is ThinkWallClockSchedule {
	return LOCAL.test(value);
}

function localTiming(input: string) {
	return input.toLowerCase().replaceAll(/\s*,\s*/gu, ",");
}

export function parseLocalSchedule(value: string): ThinkWallClockSchedule | undefined {
	const normalized = localTiming(value);
	if (isLocalSchedule(normalized)) {
		return normalized;
	}
}

const textSchema = z.string().trim().min(1).max(3500);

export const reminderInput = z.object({
	when: z
		.string()
		.trim()
		.max(120)
		.describe("ISO datetime with offset, local recurrence, or 5-field UTC cron"),
	text: textSchema,
	mode: z.enum(["message", "report"]).describe("Literal reminder or generated report"),
	skill: z
		.object({ name: z.string(), revision: z.string() })
		.pipe(skillRevisionSchema)
		.optional()
		.describe("Approved report skill"),
});

export const manualReminderSchema = reminderInput.pick({ mode: true, skill: true }).extend({
	text: z.string(),
	conversation: z.string().optional(),
	proposalEpoch: z.string().optional(),
});

export type Reminder = z.infer<typeof manualReminderSchema> & {
	dueAt?: string;
};
export type ScheduledReport = {
	origin: "schedule";
	skill?: Reminder["skill"];
	proposalEpoch?: string;
};
export type ReminderDispatchHost = {
	report: (
		conversation: string | undefined,
		run: string,
		text: string,
		metadata: ScheduledReport,
	) => Promise<void>;
	message: (message: Outgoing) => Promise<boolean>;
};

export function reminderOccurrence(id: string, at: number) {
	return `${id}:${Math.floor(at / 1000)}`;
}

export function manualReminderOccurrence(id: string, request: number) {
	return `${id}:manual:${request}`;
}

export async function dispatchReminder(
	id: string,
	{ mode, text, conversation, skill, proposalEpoch }: Reminder,
	at: number,
	host: ReminderDispatchHost,
	request?: number,
) {
	// The scheduler keeps the original time through an outage. A day later it's no reminder.
	if (Date.now() - at > MISSED_AFTER_MS) {
		return "expired";
	}
	const occurrence =
		request === undefined ? reminderOccurrence(id, at) : manualReminderOccurrence(id, request);
	if (mode === "report") {
		await host.report(
			conversation,
			`schedule:${occurrence}`,
			request === undefined
				? `A scheduled report is due. Request: ${text}`
				: `The owner requested a manual run of a scheduled report. Request: ${text}`,
			{
				origin: "schedule",
				...(skill && { skill }),
				...(proposalEpoch !== undefined && { proposalEpoch }),
			},
		);
	} else {
		await host.message({ key: `reminder:${occurrence}`, kind: "reminder", text });
	}
	return "dispatched";
}

type ScheduledReminder = Reminder & { replacementFor?: string; creationKey?: string };
export type ReminderSchedule = Schedule<ScheduledReminder>;
type Recurring = Omit<Reminder, "dueAt"> & {
	schedule: ThinkWallClockSchedule;
};
type ReminderControl = {
	messageId: number;
	resumedAt?: number;
	status: "active" | "paused";
};

export const REMINDER_ID = /^[A-Za-z0-9_-]{1,64}$/u;

export function isReminder(schedule: Schedule<unknown> | undefined): schedule is ReminderSchedule {
	return schedule?.callback === callback;
}

function describe(schedule: ReminderSchedule, state: ReminderState) {
	const {
		time,
		payload: { replacementFor, creationKey: _creationKey, ...payload },
	} = schedule;
	const id = replacementFor ?? schedule.id;
	return {
		id,
		...(state.isCurrent(id, schedule.id, time * 1000) &&
			state.allowsOccurrence(id, time * 1000) && {
				nextRun: new Date(time * 1000).toISOString(),
			}),
		cron: schedule.type === "cron" ? schedule.cron : undefined,
		...payload,
		text: state.text(id, payload.text),
		status: state.status(id),
	};
}

function matchesSchedule(schedule: ReminderSchedule, when: Date | string, reminder: Reminder) {
	const saved = schedule.payload;
	return (
		saved.mode === reminder.mode &&
		saved.conversation === reminder.conversation &&
		saved.skill?.name === reminder.skill?.name &&
		saved.skill?.revision === reminder.skill?.revision &&
		(typeof when === "string"
			? schedule.type === "cron" && schedule.cron === when
			: schedule.type === "scheduled" &&
				(saved.dueAt ?? new Date(schedule.time * 1000).toISOString()) === reminder.dueAt)
	);
}

function editedMatch(schedule: ReminderSchedule, state: ReminderState, requestedText: string) {
	const current = describe(schedule, state);
	return current.text === requestedText
		? current
		: {
				...current,
				error: `${current.id} already uses edited text. Use /reminders edit ${current.id} TEXT to change it.`,
			};
}

export type ReminderScheduler = {
	add: (when: Date | string, reminder: ScheduledReminder) => Promise<ReminderSchedule>;
	list: () => Promise<Array<Schedule<unknown>>>;
	get: (id: string) => Promise<Schedule<unknown> | undefined>;
	cancel: (id: string) => Promise<boolean>;
	/** Makes the Agents scheduler read the recurring entries again. */
	reschedule: () => Promise<void>;
};

type TimingRevision = { backend_id: string; message_id: number; changed_at: number };

export class ReminderState {
	private mutations = Promise.resolve();
	private readonly kv: SyncKvStorage;
	private readonly sql: SqlStorage;
	readonly reportTools: ReportTools;
	private stagedLocal?: { name: string; id: string; schedule: ThinkWallClockSchedule };

	constructor(
		private readonly storage: DurableObjectStorage,
		readonly timeZone: string,
	) {
		this.kv = storage.kv;
		this.sql = storage.sql;
		this.reportTools = new ReportTools(this.sql);
	}

	setUp() {
		this.reportTools.setUp();
		this.sql.exec(`CREATE TABLE IF NOT EXISTS reminder_text_edits (
			id TEXT NOT NULL,
			effective_at INTEGER NOT NULL,
			message_id INTEGER NOT NULL,
			text TEXT NOT NULL,
			expires_at INTEGER,
			PRIMARY KEY (id, effective_at)
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS reminder_timing (
			id TEXT PRIMARY KEY,
			backend_id TEXT NOT NULL,
			message_id INTEGER NOT NULL,
			changed_at INTEGER NOT NULL
		)`);
	}

	private timing(id: string) {
		return this.sql
			.exec<TimingRevision>("SELECT * FROM reminder_timing WHERE id = ?", id)
			.toArray()[0];
	}

	private writeTiming(id: string, backend: string, messageId: number, at = Date.now()) {
		this.sql.exec(
			"INSERT OR REPLACE INTO reminder_timing (id, backend_id, message_id, changed_at) VALUES (?, ?, ?, ?)",
			id,
			backend,
			messageId,
			at,
		);
	}

	isCurrent(id: string, backend: string, at?: number) {
		const timing = this.timing(id);
		return timing
			? timing.backend_id === backend && (at === undefined || at > timing.changed_at)
			: id === backend;
	}

	async findSchedule(scheduler: ReminderScheduler, id: string) {
		const schedule = await scheduler.get(this.timing(id)?.backend_id ?? id);
		if (
			isReminder(schedule) &&
			(schedule.payload.replacementFor ?? schedule.id) === id &&
			this.isCurrent(id, schedule.id)
		) {
			return schedule;
		}
	}

	async cleanSchedules(scheduler: ReminderScheduler, only?: string) {
		const active = new Set<string>();
		for (const schedule of await scheduler.list()) {
			if (!isReminder(schedule)) {
				continue;
			}
			const id = schedule.payload.replacementFor ?? schedule.id;
			if (this.isCurrent(id, schedule.id)) {
				active.add(id);
			} else if (!only || id === only) {
				await scheduler.cancel(schedule.id);
			}
		}
		if (!only) {
			const local = this.entries();
			for (const { id } of this.sql
				.exec<{ id: string }>("SELECT id FROM reminder_timing")
				.toArray()) {
				if (!active.has(id) && !Object.hasOwn(local, id)) {
					this.sql.exec("DELETE FROM reminder_timing WHERE id = ?", id);
				}
			}
			for (const [key] of this.kv.list({ prefix: TOKEN_CAP_PREFIX })) {
				const id = key.slice(TOKEN_CAP_PREFIX.length);
				if (!active.has(id) && !Object.hasOwn(local, id)) {
					this.kv.delete(key);
				}
			}
			for (const [key] of this.kv.list({ prefix: MODEL_PREFIX })) {
				const id = key.slice(MODEL_PREFIX.length);
				if (!active.has(id) && !Object.hasOwn(local, id)) {
					this.kv.delete(key);
				}
			}
		}
	}

	async reschedule(
		scheduler: ReminderScheduler,
		id: string,
		input: string,
		messageId: number,
		current: Recurring | ReminderSchedule,
	) {
		const prior = this.timing(id);
		if (prior && messageId <= prior.message_id) {
			return messageId === prior.message_id
				? `This timing change was already saved for ${id}.`
				: `A newer command already changed the timing of ${id}. Check /reminders.`;
		}
		if ("schedule" in current) {
			const timing = localTiming(input);
			if (!isLocalSchedule(timing)) {
				return "Enter a local schedule such as every weekday at 09:00.";
			}
			if (timing === current.schedule) {
				this.writeTiming(id, prior?.backend_id ?? id, messageId, prior?.changed_at ?? 0);
				return `${id} is already scheduled for ${timing} · ${this.timeZone}.`;
			}
			const name = `reminder-${crypto.randomUUID()}`;
			// Declare both names until the new occurrence is armed.
			this.stagedLocal = { name, id, schedule: timing };
			try {
				await scheduler.reschedule();
				this.storage.transactionSync(() => {
					this.kv.put(RECURRING_KEY, { ...this.entries(), [id]: { ...current, schedule: timing } });
					this.writeTiming(id, name, messageId);
				});
			} finally {
				this.stagedLocal = undefined;
				await scheduler.reschedule().catch(() => console.error("Reminder schedule cleanup failed"));
			}
			return `Rescheduled ${id} for ${timing} · ${this.timeZone}.`;
		}

		const cron = current.type === "cron";
		if (!cron && current.time * 1000 <= Date.now()) {
			return `${id} is already due. Check /status jobs ${id}.`;
		}
		const date = z.iso.datetime({ offset: true }).safeParse(input);
		const value = input.replaceAll(/\s+/gu, " ");
		if (cron ? value.split(" ").length !== 5 : !date.success) {
			return cron
				? "Enter a five-field UTC cron expression such as 0 8 * * 1."
				: "Enter an ISO 8601 timestamp with an explicit offset.";
		}
		const when = cron ? value : new Date(input);
		if (typeof when !== "string" && when.getTime() < Date.now() + 1000) {
			return "Choose a future time at least one second away.";
		}
		const label = typeof when === "string" ? `${when} UTC` : when.toISOString();
		if (
			cron
				? current.cron === value
				: (current.payload.dueAt ?? new Date(current.time * 1000).toISOString()) === label
		) {
			this.writeTiming(id, current.id, messageId, prior?.changed_at ?? 0);
			return `${id} is already scheduled for ${label}.`;
		}

		this.recordEnqueued(current);
		try {
			let replacement: ReminderSchedule;
			try {
				replacement = await scheduler.add(when, {
					...current.payload,
					replacementFor: id,
					...(typeof when !== "string" && { dueAt: when.toISOString() }),
				});
			} catch (error) {
				if (cron) {
					return "Could not save the UTC cron schedule. Check the expression and try again.";
				}
				throw error;
			}
			if (!cron && Math.min(current.time, replacement.time) * 1000 <= Date.now()) {
				return "The reminder is too close to its due time. Check /reminders and try again.";
			}
			this.storage.transactionSync(() => {
				this.writeTiming(id, replacement.id, messageId);
				if (!cron) {
					this.sql.exec(
						"UPDATE reminder_text_edits SET expires_at = ? WHERE id = ?",
						replacement.time * 1000 + MISSED_AFTER_MS,
						id,
					);
				}
			});
		} finally {
			await this.cleanSchedules(scheduler, id).catch(() =>
				console.error("Reminder schedule cleanup failed"),
			);
		}
		return `Rescheduled ${id} for ${label}.`;
	}

	mutate<T>(write: () => Promise<T>) {
		const result = this.mutations.then(write);
		this.mutations = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	private textEdit(id: string, before: number) {
		return this.sql
			.exec<{ text: string; message_id: number; effective_at: number }>(
				`SELECT text, message_id, effective_at FROM reminder_text_edits
				 WHERE id = ? AND effective_at < ? ORDER BY effective_at DESC LIMIT 1`,
				id,
				before,
			)
			.toArray()[0];
	}

	text(id: string, original: string, at = Number.MAX_SAFE_INTEGER) {
		return this.textEdit(id, at)?.text ?? original;
	}

	edit(id: string, text: string, messageId: number, due?: number) {
		const latest = this.textEdit(id, Number.MAX_SAFE_INTEGER);
		if (latest && messageId <= latest.message_id) {
			return messageId === latest.message_id ? "replayed" : "superseded";
		}
		const now = Date.now();
		if (due !== undefined && due <= now) {
			return "due";
		}
		this.storage.transactionSync(() => {
			this.sql.exec(
				`INSERT OR REPLACE INTO reminder_text_edits
				 (id, effective_at, message_id, text, expires_at) VALUES (?, ?, ?, ?, ?)`,
				id,
				Math.max(now, latest?.effective_at ?? 0),
				messageId,
				text,
				due === undefined ? null : due + MISSED_AFTER_MS,
			);
			// Keep the baseline revision for callbacks that are still eligible to run.
			const cutoff = now - MISSED_AFTER_MS;
			const baseline = this.textEdit(id, cutoff);
			if (baseline) {
				this.sql.exec(
					"DELETE FROM reminder_text_edits WHERE id = ? AND effective_at < ?",
					id,
					baseline.effective_at,
				);
			}
			this.sql.exec("DELETE FROM reminder_text_edits WHERE expires_at < ?", now);
		});
		return "updated";
	}

	entries() {
		return this.kv.get<Record<string, Recurring>>(RECURRING_KEY) ?? {};
	}

	get(id: string) {
		const entries = this.entries();
		return Object.hasOwn(entries, id) ? entries[id] : undefined;
	}

	private control(id: string) {
		return this.kv.get<ReminderControl>(`reminder-control:${id}`);
	}

	status(id: string) {
		return this.control(id)?.status ?? "active";
	}

	tokenCap(id: string) {
		return this.kv.get<number>(TOKEN_CAP_PREFIX + id);
	}

	reportModel(id: string) {
		return this.kv.get<ModelPick>(MODEL_PREFIX + id);
	}

	setReportModel(id: string, model?: ModelPick) {
		if (model) {
			this.kv.put(MODEL_PREFIX + id, model);
		} else {
			this.kv.delete(MODEL_PREFIX + id);
		}
	}

	setTokenCap(id: string, limit: number | undefined) {
		const key = TOKEN_CAP_PREFIX + id;
		if (limit === undefined) {
			this.kv.delete(key);
		} else {
			this.kv.put(key, limit);
		}
	}

	allowsOccurrence(id: string, at: number) {
		const control = this.control(id);
		return control?.status !== "paused" && at > (control?.resumedAt ?? 0);
	}

	setStatus(id: string, status: ReminderControl["status"], messageId: number) {
		const previous = this.control(id);
		if (previous?.messageId === messageId) {
			return "unchanged";
		}
		if (previous && messageId < previous.messageId) {
			return "superseded";
		}
		const changed = status !== (previous?.status ?? "active");
		const resumedAt =
			changed && status === "active"
				? Math.max(Date.now(), previous?.resumedAt ?? 0)
				: previous?.resumedAt;
		this.kv.put(`reminder-control:${id}`, { status, messageId, resumedAt });
		return changed ? "changed" : "unchanged";
	}

	creationReceipt(key: string) {
		return this.kv.get<string | null>(RECEIPT_PREFIX + key);
	}

	recordCreation(key: string, id: string | null) {
		this.kv.put(RECEIPT_PREFIX + key, id);
	}

	recordEnqueued(schedule: ReminderSchedule) {
		const { creationKey, replacementFor } = schedule.payload;
		if (creationKey !== undefined && !this.creationReceipt(creationKey)) {
			this.recordCreation(creationKey, replacementFor ?? schedule.id);
		}
	}

	addLocalForAction(entry: Recurring, key: string) {
		return this.storage.transactionSync(() => {
			const id = this.add(entry);
			if (id) {
				this.recordCreation(key, id);
			}
			return id;
		});
	}

	add(entry: Recurring) {
		const entries = this.entries();
		if (Object.keys(entries).length >= MAX_RECURRING) {
			return;
		}
		const id = `recurring-${crypto.randomUUID().slice(0, 8)}`;
		this.kv.put(RECURRING_KEY, { ...entries, [id]: entry });
		return id;
	}

	remove(id: string) {
		const entries = this.entries();
		if (!Object.hasOwn(entries, id)) {
			return false;
		}
		delete entries[id];
		this.storage.transactionSync(() => {
			this.kv.put(RECURRING_KEY, entries);
			this.sql.exec("DELETE FROM reminder_timing WHERE id = ?", id);
			this.clear(id);
		});
		return true;
	}

	clear(id: string) {
		this.kv.delete(`reminder-control:${id}`);
		this.setTokenCap(id, undefined);
		this.setReportModel(id);
		this.reportTools.set(id, null);
		this.sql.exec("DELETE FROM reminder_text_edits WHERE id = ?", id);
	}

	schedules(
		run: (id: string, reminder: Reminder, at: number) => void | Promise<void>,
	): ThinkScheduledTasks {
		const entries = Object.entries(this.entries()).map(([id, { schedule }]) => ({
			id,
			name: this.timing(id)?.backend_id ?? id,
			schedule,
		}));
		if (this.stagedLocal) {
			entries.push(this.stagedLocal);
		}
		return Object.fromEntries(
			entries.map(({ id, name, schedule }) => [
				name,
				{
					schedule,
					timezone: this.timeZone,
					handler: ({ scheduledFor }: { scheduledFor: number }) =>
						this.mutate(async () => {
							const entry = this.get(id);
							if (entry && this.isCurrent(id, name, scheduledFor)) {
								await run(id, entry, scheduledFor);
							}
						}),
				},
			]),
		);
	}
}

export function listReminders(scheduler: ReminderScheduler, recurring: ReminderState) {
	return recurring.mutate(async () => [
		...(await scheduler.list())
			.filter(isReminder)
			.filter((schedule) =>
				recurring.isCurrent(schedule.payload.replacementFor ?? schedule.id, schedule.id),
			)
			.map((schedule) => describe(schedule, recurring)),
		...Object.entries(recurring.entries()).map(([id, entry]) => ({
			id,
			timeZone: recurring.timeZone,
			...entry,
			text: recurring.text(id, entry.text),
			status: recurring.status(id),
		})),
	]);
}

export async function cancelReminder(
	scheduler: ReminderScheduler,
	recurring: ReminderState,
	id: string,
) {
	if (!REMINDER_ID.test(id)) {
		return false;
	}
	return recurring.mutate(async () => {
		if (recurring.remove(id)) {
			await scheduler.reschedule();
			return true;
		}
		const schedule = await recurring.findSchedule(scheduler, id);
		if (!schedule) {
			return false;
		}
		recurring.recordEnqueued(schedule);
		if (!(await scheduler.cancel(schedule.id))) {
			return false;
		}
		recurring.clear(id);
		return true;
	});
}

export function editReminderText(input: string): { text: string } | { error: string } {
	const parsed = textSchema.safeParse(input);
	if (!parsed.success) {
		return { error: "Enter between 1 and 3500 characters of text." };
	}
	const text = parsed.data;
	if (containsCredential(text)) {
		return { error: CREDENTIAL_BLOCKED };
	}
	if (blockedInstruction(text)) {
		return { error: INSTRUCTION_BLOCKED };
	}
	return { text };
}

export type ReminderInput = z.infer<typeof reminderInput>;

export async function scheduleReminder(
	scheduler: ReminderScheduler,
	recurring: ReminderState,
	conversation: string,
	skills: Skills,
	{ when, text, mode, skill }: ReminderInput,
	authorize: () => void,
	actionKey?: string,
) {
	return recurring.mutate(async () => {
		authorize();
		const receipt = actionKey === undefined ? undefined : recurring.creationReceipt(actionKey);
		if (receipt !== undefined) {
			const local = receipt && recurring.get(receipt);
			if (local) {
				await scheduler.reschedule();
				return {
					id: receipt,
					schedule: local.schedule,
					timeZone: recurring.timeZone,
					text: recurring.text(receipt, local.text),
					mode: local.mode,
					...(local.skill && { skill: local.skill }),
				};
			}
			const existing = receipt
				? await recurring.findSchedule(scheduler, receipt)
				: (await scheduler.list()).find(
						(schedule): schedule is ReminderSchedule =>
							isReminder(schedule) &&
							schedule.payload.creationKey === actionKey &&
							recurring.isCurrent(schedule.payload.replacementFor ?? schedule.id, schedule.id),
					);
			authorize();
			if (existing) {
				recurring.recordEnqueued(existing);
				return describe(existing, recurring);
			}
			if (receipt !== null) {
				return {
					error:
						"This scheduling request was already used. Check /reminders or make a new request.",
				};
			}
		}
		const timeZone = recurring.timeZone;
		if (skill) {
			if (mode !== "report") {
				return {
					error: "Only reports can use a skill. Schedule a report or remove the attachment.",
				};
			}
			const checked = skills.readReportSkill(skill);
			if ("error" in checked) {
				return {
					error: `${checked.error} Use /skills usage to find an active revision. Use /skills archived to find skills you can restore.`,
				};
			}
		}
		const reminder: Reminder = { mode, text, conversation, ...(skill && { skill }) };
		const value = when.trim();
		const local = parseLocalSchedule(value);
		if (local) {
			const entry = { schedule: local, ...reminder };
			const id =
				actionKey === undefined
					? recurring.add(entry)
					: recurring.addLocalForAction(entry, actionKey);
			if (!id) {
				return { error: `At most ${MAX_RECURRING} recurring reminders are allowed.` };
			}
			await scheduler.reschedule();
			return { id, schedule: local, timeZone, text, mode, ...(skill && { skill }) };
		}
		const date = z.iso.datetime({ offset: true }).safeParse(value);
		if (!date.success && value.split(/\s+/).length !== 5) {
			return { error: "Provide one of the forms that `when` describes." };
		}
		const timing = date.success ? new Date(value) : value;
		if (typeof timing !== "string" && timing.getTime() < Date.now() + 1000) {
			return { error: "Choose a future time at least one second away." };
		}
		const payload = {
			...reminder,
			...(typeof timing === "string" ? null : { dueAt: timing.toISOString() }),
		};
		let originalMatch: ReminderSchedule | undefined;
		for (const schedule of await scheduler.list()) {
			if (!isReminder(schedule) || !matchesSchedule(schedule, timing, payload)) {
				continue;
			}
			const id = schedule.payload.replacementFor ?? schedule.id;
			if (!recurring.isCurrent(id, schedule.id)) {
				continue;
			}
			const current = recurring.text(id, schedule.payload.text);
			if (current === text) {
				authorize();
				if (actionKey !== undefined) {
					recurring.recordCreation(actionKey, id);
				}
				return describe(schedule, recurring);
			}
			if (schedule.payload.text === text) {
				originalMatch ??= schedule;
			}
		}
		authorize();
		if (originalMatch) {
			if (actionKey !== undefined) {
				recurring.recordCreation(
					actionKey,
					originalMatch.payload.replacementFor ?? originalMatch.id,
				);
			}
			return editedMatch(originalMatch, recurring, text);
		}
		if (actionKey !== undefined) {
			// Null means the SDK enqueue has not been observed. Cancellation and delivery
			// save the logical ID before the SDK can remove an observed row.
			recurring.recordCreation(actionKey, null);
		}
		let schedule: ReminderSchedule;
		try {
			schedule = await scheduler.add(timing, { ...payload, creationKey: actionKey });
		} catch (error) {
			if (typeof timing !== "string") {
				throw error;
			}
			// The Agents scheduler validates the cron expression before writing it.
			return { error: "Could not schedule this UTC cron expression." };
		}
		if (actionKey !== undefined) {
			recurring.recordCreation(actionKey, schedule.id);
		}
		return describe(schedule, recurring);
	});
}

export type ScheduleResult = Awaited<ReturnType<typeof scheduleReminder>>;

export function reminderTools(
	scheduler: ReminderScheduler,
	recurring: ReminderState,
	access: () => TurnAccess,
) {
	return {
		list_reminders: tool({
			description:
				"List the owner's Telegram reminders and scheduled reports, including paused jobs and any attached skill name and revision.",
			inputSchema: z.object({}),
			execute: () => listReminders(scheduler, recurring),
		}),
		cancel_reminder: tool({
			description:
				"Cancel a reminder or scheduled report, including a paused job, by ID on the owner's explicit request.",
			inputSchema: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				const error = ownerRefusal(access(), "reminders");
				if (error) {
					return { error };
				}
				return { cancelled: await cancelReminder(scheduler, recurring, id) };
			},
		}),
	};
}
