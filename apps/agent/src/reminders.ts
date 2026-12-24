import type { ThinkWallClockSchedule, ThinkScheduledTasks } from "@cloudflare/think";
import { tool } from "ai";
import type { Schedule } from "agents";
import { z } from "zod";
import { containsCredential, CREDENTIAL_BLOCKED } from "./credential-filter.ts";
import { blockedInstruction, INSTRUCTION_BLOCKED } from "./instruction-scan.ts";
import type { Outgoing } from "./deliveries.ts";
import { ownerRefusal } from "./dispatch-policy.ts";
import type { TurnAccess } from "./dispatch-policy.ts";
import { skillRevisionSchema } from "./skills.ts";
import type { Skills } from "./skills.ts";

const callback = "deliverReminder";
const RECURRING_KEY = "recurring:v1";
const MAX_RECURRING = 50;
const MISSED_AFTER_MS = 24 * 60 * 60 * 1000;

const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const TIME = String.raw`(?:[01]\d|2[0-3]):[0-5]\d`;
const LOCAL = new RegExp(`^every (?:day|weekday|week on ${DAY}(?:,${DAY})*) at ${TIME}$`, "u");

function isLocalSchedule(value: string): value is ThinkWallClockSchedule {
	return LOCAL.test(value);
}

const textSchema = z.string().trim().min(1).max(3500);

const inputSchema = z.object({
	when: z
		.string()
		.describe(
			"One of: an ISO 8601 timestamp with an explicit offset; `every day at HH:mm`, `every weekday at HH:mm` or `every week on monday,friday at HH:mm` in the owner's local time; or a five-field UTC cron for anything else",
		),
	text: textSchema,
	mode: z
		.enum(["message", "report"])
		.describe("Send literal text, or start a turn with all tools that does what the text asks"),
	skill: z
		.object({ name: z.string(), revision: z.string() })
		.pipe(skillRevisionSchema)
		.optional()
		.describe(
			"Reports only, on explicit owner request. Copy name and exact approved revision from skills.",
		),
});

export type Reminder = Pick<z.infer<typeof inputSchema>, "text" | "mode" | "skill"> & {
	dueAt?: string;
	/** Where a report runs. */
	conversation?: string;
};
export type ScheduledReport = { origin: "schedule"; skill?: Reminder["skill"] };

export function reminderOccurrence(id: string, at: number) {
	return `${id}:${Math.floor(at / 1000)}`;
}

export async function dispatchReminder(
	id: string,
	{ mode, text, conversation, skill }: Reminder,
	at: number,
	host: {
		report: (
			conversation: string | undefined,
			run: string,
			text: string,
			metadata: ScheduledReport,
		) => Promise<void>;
		message: (message: Outgoing) => Promise<boolean>;
	},
) {
	// The scheduler keeps the original time through an outage. A day later it's no reminder.
	if (Date.now() - at > MISSED_AFTER_MS) {
		return "expired";
	}
	const occurrence = reminderOccurrence(id, at);
	if (mode === "report") {
		await host.report(
			conversation,
			`schedule:${occurrence}`,
			`A scheduled report is due. Request: ${text}`,
			{
				origin: "schedule",
				...(skill && { skill }),
			},
		);
	} else {
		await host.message({ key: `reminder:${occurrence}`, kind: "reminder", text });
	}
	return "dispatched";
}

export type ReminderSchedule = Schedule<Reminder>;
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
	const { id, time, payload } = schedule;
	return {
		id,
		...(state.allowsOccurrence(id, time * 1000) && {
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
				error: `${schedule.id} already uses edited text. Use /reminders edit ${schedule.id} TEXT to change it.`,
			};
}

export type ReminderScheduler = {
	add: (when: Date | string, reminder: Reminder) => Promise<ReminderSchedule>;
	list: () => Promise<Array<Schedule<unknown>>>;
	get: (id: string) => Promise<Schedule<unknown> | undefined>;
	cancel: (id: string) => Promise<boolean>;
	/** Makes the Agents scheduler read the recurring entries again. */
	reschedule: () => Promise<void>;
};

export class ReminderState {
	private mutations = Promise.resolve();
	private readonly kv: SyncKvStorage;
	private readonly sql: SqlStorage;

	constructor(
		private readonly storage: DurableObjectStorage,
		readonly timeZone: string,
	) {
		this.kv = storage.kv;
		this.sql = storage.sql;
	}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS reminder_text_edits (
			id TEXT NOT NULL,
			effective_at INTEGER NOT NULL,
			message_id INTEGER NOT NULL,
			text TEXT NOT NULL,
			expires_at INTEGER,
			PRIMARY KEY (id, effective_at)
		)`);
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
		this.kv.put(RECURRING_KEY, entries);
		this.clear(id);
		return true;
	}

	clear(id: string) {
		this.kv.delete(`reminder-control:${id}`);
		this.sql.exec("DELETE FROM reminder_text_edits WHERE id = ?", id);
	}

	schedules(
		run: (id: string, reminder: Reminder, at: number) => void | Promise<void>,
	): ThinkScheduledTasks {
		return Object.fromEntries(
			Object.entries(this.entries()).map(([id, { schedule }]) => [
				id,
				{
					schedule,
					timezone: this.timeZone,
					handler: async ({ scheduledFor }: { scheduledFor: number }) => {
						const entry = this.get(id);
						if (entry) {
							await run(id, entry, scheduledFor);
						}
					},
				},
			]),
		);
	}
}

export async function listReminders(scheduler: ReminderScheduler, recurring: ReminderState) {
	return [
		...(await scheduler.list()).filter(isReminder).map((schedule) => describe(schedule, recurring)),
		...Object.entries(recurring.entries()).map(([id, entry]) => ({
			id,
			timeZone: recurring.timeZone,
			...entry,
			text: recurring.text(id, entry.text),
			status: recurring.status(id),
		})),
	];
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
		if (isReminder(await scheduler.get(id)) && (await scheduler.cancel(id))) {
			recurring.clear(id);
			return true;
		}
		return false;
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

export function reminderTools(
	scheduler: ReminderScheduler,
	recurring: ReminderState,
	timeZone: string,
	conversation: string,
	access: () => TurnAccess,
	skills: Skills,
) {
	return {
		schedule_reminder: tool({
			description: `Create a Telegram reminder or a recurring report only on the owner's explicit request. The owner's time zone is ${timeZone}.`,
			inputSchema,
			execute: async ({ when, text, mode, skill }) => {
				const error = ownerRefusal(access(), "reminders");
				if (error) {
					return { error };
				}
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
				const local = value.toLowerCase().replaceAll(/\s*,\s*/gu, ",");
				if (isLocalSchedule(local)) {
					const id = recurring.add({ schedule: local, ...reminder });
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
				return recurring.mutate(async () => {
					let originalMatch: ReminderSchedule | undefined;
					for (const schedule of await scheduler.list()) {
						if (!isReminder(schedule) || !matchesSchedule(schedule, timing, payload)) {
							continue;
						}
						const current = recurring.text(schedule.id, schedule.payload.text);
						if (current === schedule.payload.text) {
							continue;
						}
						if (current === text) {
							return describe(schedule, recurring);
						}
						if (schedule.payload.text === text) {
							originalMatch ??= schedule;
						}
					}
					if (originalMatch) {
						return editedMatch(originalMatch, recurring, text);
					}
					let schedule: ReminderSchedule;
					try {
						schedule = await scheduler.add(timing, payload);
					} catch (error) {
						if (typeof timing !== "string") {
							throw error;
						}
						// The Agents scheduler validates the cron expression before writing it.
						return { error: "Could not schedule this UTC cron expression." };
					}
					return editedMatch(schedule, recurring, text);
				});
			},
		}),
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
