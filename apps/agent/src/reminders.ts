import { tool } from "ai";
import type { Schedule } from "agents";
import { z } from "zod";

const callback = "deliverReminder";

const inputSchema = z.object({
	when: z.string().describe("ISO 8601 timestamp with explicit offset, or five-field UTC cron"),
	text: z.string().trim().min(1).max(3500),
	mode: z
		.enum(["message", "report"])
		.describe("Send literal text, or generate a report from this prompt"),
});

type Reminder = Pick<z.infer<typeof inputSchema>, "text" | "mode"> & { dueAt?: string };
type ReminderSchedule = Schedule<Reminder>;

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
};

export function reminderTools(scheduler: Scheduler, timeZone: string) {
	return {
		schedule_reminder: tool({
			description: `Create a Telegram reminder or recurring report only on the owner's explicit request. Interpret local times in ${timeZone}. Reports generate fresh text without tools. Cron runs in UTC.`,
			inputSchema,
			execute: async ({ when, text, mode }) => {
				const value = when.trim();
				const date = z.iso.datetime({ offset: true }).safeParse(value);
				if (!date.success && value.split(/\s+/).length !== 5) {
					return { error: "Provide a timestamp with an explicit offset or five-field UTC cron." };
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
			execute: async () => (await scheduler.list()).filter(isReminder).map(describe),
		}),
		cancel_reminder: tool({
			description: "Cancel an upcoming reminder or report using its ID.",
			inputSchema: z.object({ id: z.string() }),
			execute: async ({ id }) => ({
				cancelled: isReminder(await scheduler.get(id)) && (await scheduler.cancel(id)),
			}),
		}),
	};
}

export type { Reminder, ReminderSchedule };
