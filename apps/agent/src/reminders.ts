import type { ThinkWallClockSchedule, ThinkScheduledTasks } from "@cloudflare/think";
import { tool } from "ai";
import type { Schedule } from "agents";
import { z } from "zod";
import { ownerRefusal } from "./dispatch-policy.ts";
import type { TurnAccess } from "./dispatch-policy.ts";

const callback = "deliverReminder";
const RECURRING_KEY = "recurring:v1";
const MAX_RECURRING = 50;

const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const TIME = String.raw`(?:[01]\d|2[0-3]):[0-5]\d`;
const LOCAL = new RegExp(`^every (?:day|weekday|week on ${DAY}(?:,${DAY})*) at ${TIME}$`, "u");

function isLocalSchedule(value: string): value is ThinkWallClockSchedule {
	return LOCAL.test(value);
}

const inputSchema = z.object({
	when: z
		.string()
		.describe(
			"One of: an ISO 8601 timestamp with an explicit offset; `every day at HH:mm`, `every weekday at HH:mm` or `every week on monday,friday at HH:mm` in the owner's local time; or a five-field UTC cron for anything else",
		),
	text: z.string().trim().min(1).max(3500),
	mode: z
		.enum(["message", "report"])
		.describe("Send literal text, or start a turn with all tools that does what the text asks"),
});

export type Reminder = Pick<z.infer<typeof inputSchema>, "text" | "mode"> & {
	dueAt?: string;
	/** Where a report runs. */
	conversation?: string;
};
export type ReminderSchedule = Schedule<Reminder>;
type Recurring = Pick<Reminder, "text" | "mode" | "conversation"> & {
	schedule: ThinkWallClockSchedule;
};

function isReminder(schedule: Schedule<unknown> | undefined): schedule is ReminderSchedule {
	return schedule?.callback === callback;
}

function describe(schedule: ReminderSchedule) {
	return {
		id: schedule.id,
		nextRun: new Date(schedule.time * 1000).toISOString(),
		cron: schedule.type === "cron" ? schedule.cron : undefined,
		...schedule.payload,
	};
}

type Scheduler = {
	add: (when: Date | string, reminder: Reminder) => Promise<ReminderSchedule>;
	list: () => Promise<Array<Schedule<unknown>>>;
	get: (id: string) => Promise<Schedule<unknown> | undefined>;
	cancel: (id: string) => Promise<boolean>;
	/** Makes the Agents scheduler read the recurring entries again. */
	reschedule: () => Promise<void>;
};

/** Reminders that repeat at a local time, which cron in UTC can't follow through summer time. */
export class RecurringReminders {
	constructor(
		private kv: SyncKvStorage,
		private timeZone: string,
	) {}

	entries() {
		return this.kv.get<Record<string, Recurring>>(RECURRING_KEY) ?? {};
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
		const { [id]: removed, ...rest } = this.entries();
		if (removed) {
			this.kv.put(RECURRING_KEY, rest);
		}
		return removed !== undefined;
	}

	schedules(
		run: (id: string, reminder: Reminder, at: number) => Promise<void>,
	): ThinkScheduledTasks {
		return Object.fromEntries(
			Object.entries(this.entries()).map(([id, { schedule, ...reminder }]) => [
				id,
				{
					schedule,
					timezone: this.timeZone,
					handler: ({ scheduledFor }: { scheduledFor: number }) => run(id, reminder, scheduledFor),
				},
			]),
		);
	}
}

export function reminderTools(
	scheduler: Scheduler,
	recurring: RecurringReminders,
	timeZone: string,
	conversation: string,
	access: () => TurnAccess,
) {
	return {
		schedule_reminder: tool({
			description: `Create a Telegram reminder or a recurring report only on the owner's explicit request. The owner's time zone is ${timeZone}.`,
			inputSchema,
			execute: async ({ when, text, mode }) => {
				const error = ownerRefusal(access(), "reminders");
				if (error) {
					return { error };
				}
				const value = when.trim();
				const local = value.toLowerCase().replaceAll(/\s*,\s*/gu, ",");
				if (isLocalSchedule(local)) {
					const id = recurring.add({ schedule: local, text, mode, conversation });
					if (!id) {
						return { error: `At most ${MAX_RECURRING} recurring reminders are allowed.` };
					}
					await scheduler.reschedule();
					return { id, schedule: local, timeZone, text, mode };
				}
				const date = z.iso.datetime({ offset: true }).safeParse(value);
				if (!date.success && value.split(/\s+/).length !== 5) {
					return { error: "Provide one of the forms that `when` describes." };
				}
				const timing = date.success ? new Date(value) : value;
				if (typeof timing !== "string" && timing.getTime() < Date.now() + 1000) {
					return { error: "Choose a future time at least one second away." };
				}
				try {
					return describe(
						await scheduler.add(timing, {
							mode,
							text,
							conversation,
							...(typeof timing === "string" ? null : { dueAt: timing.toISOString() }),
						}),
					);
				} catch (error) {
					if (typeof timing !== "string") {
						throw error;
					}
					// The Agents scheduler validates the cron expression before writing it.
					return { error: "Could not schedule this UTC cron expression." };
				}
			},
		}),
		list_reminders: tool({
			description: "List the owner's upcoming Telegram reminders and reports.",
			inputSchema: z.object({}),
			execute: async () => [
				...(await scheduler.list()).filter(isReminder).map(describe),
				...Object.entries(recurring.entries()).map(([id, entry]) => ({ id, timeZone, ...entry })),
			],
		}),
		cancel_reminder: tool({
			description:
				"Cancel an upcoming reminder or report using its ID only on the owner's explicit request.",
			inputSchema: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				const error = ownerRefusal(access(), "reminders");
				if (error) {
					return { error };
				}
				if (recurring.remove(id)) {
					await scheduler.reschedule();
					return { cancelled: true };
				}
				return { cancelled: isReminder(await scheduler.get(id)) && (await scheduler.cancel(id)) };
			},
		}),
	};
}
