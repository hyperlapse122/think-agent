import type { ThinkScheduledTask } from "@cloudflare/think";
import { JobHistory } from "./job-history.ts";
import { ReminderState } from "./reminders.ts";
import type { ReminderDispatchHost, ReminderScheduler, ScheduledReport } from "./reminders.ts";
import { ReportSkill } from "./report-skill.ts";
import type { SkillRevision, Skills } from "./skills.ts";

const conversation = "job-smoke-report";
const originalText = "Count the parcels.";
const editedText = "Count the sealed parcels.";
const originalSchedule = "every day at 08:00";
const editedSchedule = "every day at 09:00";
const request = 4;

function check(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Scheduled job smoke assertion failed");
	}
}

function unexpected(): never {
	throw new Error("Unexpected scheduled job smoke boundary");
}

async function fire(taskId: string, task: ThinkScheduledTask, at: number) {
	check(task.handler);
	await task.handler({
		taskId,
		scheduledFor: at,
		scheduledForDate: new Date(at),
		occurrenceKey: String(at),
		idempotencyKey: `${taskId}:${at}`,
		schedule: task.schedule,
		scheduleKind: "wall-clock",
	});
}

export async function exerciseSavedReport(
	storage: DurableObjectStorage,
	skills: Skills,
	skill: SkillRevision,
) {
	const { kv, sql } = storage;
	const recurring = new ReminderState(storage, "UTC");
	const jobs = new JobHistory(sql);
	recurring.setUp();
	jobs.setUp();

	let schedulerRefreshes = 0;
	const scheduler: ReminderScheduler = {
		add: unexpected,
		cancel: unexpected,
		get: unexpected,
		list: unexpected,
		reschedule: async () => {
			schedulerRefreshes++;
		},
	};
	const id = recurring.add({
		mode: "report",
		conversation,
		text: originalText,
		skill,
		schedule: originalSchedule,
	});
	check(id);
	const original = recurring.get(id);
	check(original);

	const reopened = new ReminderState(storage, "UTC");
	const history = new JobHistory(sql);
	const host: ReminderDispatchHost = {
		message: unexpected,
		report: async (target, run, text, metadata) => {
			check(target === conversation);
			check(!kv.get(`job-smoke-submission:${run}`));
			check(metadata.origin === "schedule");
			check(metadata.skill?.name === skill.name && metadata.skill.revision === skill.revision);
			kv.put(`job-smoke-submission:${run}`, { text, metadata });
			history.startReport(run, target);
		},
	};
	const tasks = (state: ReminderState) =>
		state.schedules((id, reminder, at) =>
			history.dispatchScheduled(id, reminder, at, "wall-clock", state, host),
		);
	const stale = tasks(recurring)[id];
	check(stale?.schedule === originalSchedule);
	check(recurring.edit(id, editedText, 1) === "updated");
	await recurring.reschedule(scheduler, id, editedSchedule, 2, original);
	const saved = reopened.get(id);
	check(saved?.schedule === editedSchedule);
	const [[backend, task], ...extra] = Object.entries(tasks(reopened));
	check(extra.length === 0 && backend !== id && task.schedule === editedSchedule);
	const refreshesAfterEdit = schedulerRefreshes;

	const due = new Date();
	due.setUTCDate(due.getUTCDate() + 1);
	const at = due.setUTCHours(9, 0, 0, 0);
	const scheduledKey = `${id}:${at / 1000}`;
	const manualKey = `${id}:manual:${request}`;
	const readSubmission = (key: string) =>
		kv.get<{ text: string; metadata: ScheduledReport }>(`job-smoke-submission:schedule:${key}`);
	const automaticHistory = () =>
		sql.exec("SELECT occurrence, dispatch, conversation FROM job_occurrences").toArray();

	await fire(id, stale, at);
	check(automaticHistory().length === 0 && !readSubmission(scheduledKey));
	check(recurring.setStatus(id, "paused", 3) === "changed");
	await fire(backend, task, at);
	check(automaticHistory().length === 0 && !readSubmission(scheduledKey));

	jobs.queueManual(id, request, at, { ...saved, text: reopened.text(id, saved.text) });
	check(history.manualRun(request)?.payload);
	await history.dispatchManual(request, host);
	check(history.manualRun(request)?.payload === null);
	await new JobHistory(sql).dispatchManual(request, host);
	const manual = readSubmission(manualKey);
	check(
		manual?.text ===
			`The owner requested a manual run of a scheduled report. Request: ${editedText}`,
	);
	check(!readSubmission(scheduledKey) && automaticHistory().length === 0);
	const manualHistory = sql
		.exec("SELECT occurrence, requested, dispatch, conversation FROM job_manual_runs")
		.toArray();
	check(manualHistory.length === 1);
	const [row] = manualHistory;
	check(row.occurrence === manualKey && row.requested === at);
	check(row.dispatch === "dispatched" && row.conversation === conversation);

	const report = new ReportSkill({
		metadata: async (run) =>
			kv.get<{ metadata: ScheduledReport }>(`job-smoke-submission:${run}`)?.metadata,
		continuation: unexpected,
		read: async (binding) => skills.readReportSkill(binding),
	});
	const manualRun = `schedule:${manualKey}`;
	await report.begin(manualRun, manual.text);
	check((await report.instructions(manualRun))?.includes(skill.revision));
	const pinned = report.pinRead(manualRun, { request: { operation: "read", name: skill.name } });
	check(pinned?.action === "allow" && pinned.input.request.revision === skill.revision);

	const afterManual = new ReminderState(storage, "UTC");
	check(afterManual.status(id) === "paused" && schedulerRefreshes === refreshesAfterEdit);
	const retained = tasks(afterManual);
	check(Object.keys(retained).length === 1 && retained[backend]?.schedule === editedSchedule);
	await fire(backend, retained[backend], at);
	check(automaticHistory().length === 0 && !readSubmission(scheduledKey));

	check(afterManual.setStatus(id, "active", 5) === "changed");
	check(new ReminderState(storage, "UTC").status(id) === "active");
	await fire(backend, retained[backend], at);
	await fire(backend, retained[backend], at);
	check(readSubmission(scheduledKey)?.text === `A scheduled report is due. Request: ${editedText}`);
	const scheduledHistory = automaticHistory();
	check(scheduledHistory.length === 1);
	const [automatic] = scheduledHistory;
	check(automatic.occurrence === scheduledKey && automatic.dispatch === "dispatched");
	check(automatic.conversation === conversation);
}
