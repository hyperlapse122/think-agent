import { action } from "@cloudflare/think";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { reminderInput, parseLocalSchedule } from "./reminders.ts";
import type { ReminderInput, ScheduleResult } from "./reminders.ts";
import { z } from "zod";

export const SCHEDULE_REMINDER = "schedule_reminder";
const EXACT_PREFIX = "Schedule:\n";

export const scheduleTerms = reminderInput.extend({
	conversation: z.string(),
	timeZone: z.string(),
	epoch: z.string(),
	direct: z.boolean(),
});
export type ScheduleTerms = z.infer<typeof scheduleTerms>;

export function exactScheduleRequest(ownerText: string, input: ReminderInput) {
	if (!ownerText.startsWith(EXACT_PREFIX)) {
		return false;
	}
	try {
		const value: unknown = JSON.parse(ownerText.slice(EXACT_PREFIX.length));
		const requests = Array.isArray(value) ? value : [value];
		return requests.some((request: unknown) => {
			const parsed = reminderInput.strict().safeParse(request);
			return parsed.success && isDeepStrictEqual(parsed.data, input);
		});
	} catch {
		return false;
	}
}

export function scheduleApprovalKey(terms: ScheduleTerms, run: string) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				SCHEDULE_REMINDER,
				run,
				terms.conversation,
				terms.epoch,
				terms.timeZone,
				terms.mode,
				terms.when,
				terms.text,
				terms.skill?.name,
				terms.skill?.revision,
				terms.direct,
			]),
		)
		.digest("hex");
}

export function scheduleApprovalPreview(terms: ScheduleTerms) {
	const zone = parseLocalSchedule(terms.when)
		? terms.timeZone
		: "UTC cron or explicit timestamp offset";
	return [
		`Mode: ${terms.mode === "report" ? "Scheduled report" : "Literal reminder"}`,
		`Timing: ${terms.when} · ${zone}`,
		`Target: ${terms.conversation} conversation → owner's private Telegram`,
		...(terms.mode === "report"
			? [
					`Limits: existing report tools, permissions and deployment budgets. Skill: ${terms.skill ? `${terms.skill.name} @ ${terms.skill.revision}` : "none"}.`,
				]
			: []),
		`Request:\n${terms.text}`,
	].join("\n");
}

export function scheduleAction(
	prepare: (input: ReminderInput, run: string) => Promise<ScheduleTerms>,
	dispatch: (terms: ScheduleTerms, run: string, signal: AbortSignal) => Promise<ScheduleResult>,
) {
	return action({
		description:
			"Schedule a reminder or report on the owner's explicit request. If the exact mode, timing, request or skill was inferred, the owner sees the exact terms for one-time approval. To suggest a recurring text report on your own, use propose_report.",
		inputSchema: reminderInput,
		kind: "durable-pause",
		approvalSummary: "Confirm reminder or report schedule",
		approvalRisk: "medium",
		approval: async ({ input, ctx }) => {
			const terms = await prepare(input, ctx.requestId);
			ctx.signal.throwIfAborted();
			Object.assign(input, terms);
			return !terms.direct;
		},
		idempotencyKey: ({ input, ctx }) =>
			scheduleApprovalKey(scheduleTerms.parse(input), ctx.requestId),
		execute: (input, ctx) => dispatch(scheduleTerms.parse(input), ctx.requestId, ctx.signal),
	});
}
