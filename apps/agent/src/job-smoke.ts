import type { ThinkScheduledTask } from "@cloudflare/think";
import { routeModel } from "@h82/models";
import { webSearchTool } from "agents/websearch/ai-sdk";
import { Approvals } from "./approvals.ts";
import { JobHistory } from "./job-history.ts";
import { ReminderState } from "./reminders.ts";
import type { ReminderDispatchHost, ReminderScheduler, ScheduledReport } from "./reminders.ts";
import { ReportSkill } from "./report-skill.ts";
import { allowsReportTool, REPORT_TOOL_DENIED } from "./report-tools.ts";
import { BudgetError, meterCalls, Runs } from "./runs.ts";
import type { SkillRevision, Skills } from "./skills.ts";
import { bindWebTools, UrlGrants } from "./web.ts";

const conversation = "job-smoke-report";
const originalText = "Count the parcels.";
const editedText = "Count the sealed parcels.";
const originalSchedule = "every day at 08:00";
const editedSchedule = "every day at 09:00";
const request = 4;
const manualCap = 90;
const automaticCap = 120;
const limits = { run: 200, day: 220 };
const interrupted = new Error("Synthetic report submission interrupted");
type Generation = Awaited<ReturnType<ReturnType<typeof routeModel>["doGenerate"]>>;

function check(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Scheduled job smoke assertion failed");
	}
}

function unexpected(): never {
	throw new Error("Unexpected scheduled job smoke boundary");
}

function attempt(runs: Runs, run: string, estimate: number, generate: () => Generation) {
	const model = routeModel(
		{
			specificationVersion: "v4",
			provider: "local",
			modelId: "synthetic-report",
			supportedUrls: {},
			doGenerate: async () => generate(),
			doStream: unexpected,
		},
		{ meter: meterCalls(runs.meter(run)) },
	);
	// The serialized empty prompt contributes one token to the estimate.
	return model.doGenerate({ prompt: [], maxOutputTokens: estimate - 1 });
}

function generation(input: number, cached: number, output?: number): Generation {
	return {
		content: [],
		finishReason: { unified: "stop", raw: undefined },
		usage: {
			inputTokens: { total: input, noCache: input - cached, cacheRead: cached, cacheWrite: 0 },
			outputTokens: { total: output, text: output, reasoning: undefined },
		},
		warnings: [],
	};
}

async function expectBudget(runs: Runs, run: string, call: PromiseLike<unknown>, reason: string) {
	try {
		await call;
	} catch (error) {
		const row = runs.get(run);
		check(error instanceof BudgetError && error.message === reason);
		check(row?.status === "budget" && row.stop === reason);
		return;
	}
	unexpected();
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
	const runs = new Runs(storage, limits, {}, "UTC");
	const jobs = new JobHistory(sql, runs);
	recurring.setUp();
	jobs.setUp();
	runs.setUp();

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
	const history = new JobHistory(sql, runs);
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
	const tasks = (state: ReminderState, dispatch = history, receiver = host) =>
		state.schedules((id, reminder, at) =>
			dispatch.dispatchScheduled(id, reminder, at, "wall-clock", state, receiver),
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

	recurring.setTokenCap(id, manualCap);
	check(reopened.tokenCap(id) === manualCap);
	const payload = { ...saved, text: reopened.text(id, saved.text) };
	storage.transactionSync(() => jobs.queueManual(id, request, at, payload, reopened));
	reopened.setTokenCap(id, automaticCap);
	check(history.manualRun(request)?.payload);
	await history.dispatchManual(request, host);
	check(history.manualRun(request)?.payload === null);
	await new JobHistory(sql, runs).dispatchManual(request, host);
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
	runs.start(manualRun, "schedule");
	check(runs.refusal(manualRun, manualCap) === undefined);
	await expectBudget(
		runs,
		manualRun,
		attempt(runs, manualRun, manualCap + 1, unexpected),
		`This run reached its report token cap of ${manualCap}.`,
	);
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
	const interruptedTask = tasks(afterManual, history, {
		message: unexpected,
		report: async (_, run) => {
			check(run === `schedule:${scheduledKey}`);
			runs.start(run, "schedule");
			await attempt(runs, run, 40, () => generation(30, 20, 8)); // Settles to 20.
			try {
				await attempt(runs, run, 25, () => {
					throw interrupted;
				});
			} catch (error) {
				check(error === interrupted);
			}
			await attempt(runs, run, 15, () => generation(4, 0)); // Keeps the estimate.
			await runs.meter(run).admit(10); // No settlement before interruption.
			throw interrupted;
		},
	})[backend];
	try {
		await fire(backend, interruptedTask, at);
		unexpected();
	} catch (error) {
		check(error === interrupted);
	}
	check(automaticHistory()[0]?.dispatch === "error" && !readSubmission(scheduledKey));

	const afterRetry = new ReminderState(storage, "UTC");
	afterRetry.setTokenCap(id, undefined);
	const reopenedRuns = new Runs(storage, limits, {}, "UTC");
	const reopenedHistory = new JobHistory(sql, reopenedRuns);
	const retried = tasks(afterRetry, reopenedHistory, {
		...host,
		report: async (target, run, text, metadata) => {
			reopenedRuns.start(run, "schedule");
			await expectBudget(
				reopenedRuns,
				run,
				attempt(reopenedRuns, run, 51, unexpected),
				`This run reached its report token cap of ${automaticCap}.`,
			);
			await expectBudget(
				reopenedRuns,
				run,
				attempt(reopenedRuns, run, 50, () => generation(59, 0, 1)),
				`The model exceeded this run's report token cap of ${automaticCap}.`,
			);
			await expectBudget(
				reopenedRuns,
				run,
				attempt(reopenedRuns, run, 1, unexpected),
				`This run reached its report token cap of ${automaticCap}.`,
			);
			await host.report(target, run, text, metadata);
		},
	})[backend];
	await fire(backend, retried, at);
	await fire(backend, retried, at);
	check(readSubmission(scheduledKey)?.text === `A scheduled report is due. Request: ${editedText}`);
	const scheduledHistory = automaticHistory();
	check(scheduledHistory.length === 1);
	const [automatic] = scheduledHistory;
	check(automatic.occurrence === scheduledKey && automatic.dispatch === "dispatched");
	check(automatic.conversation === conversation);

	storage.transactionSync(() =>
		reopenedHistory.queueManual(id, request + 1, at, payload, afterRetry),
	);
	const uncapped = `schedule:${id}:manual:${request + 1}`;
	await reopenedHistory.dispatchManual(request + 1, host);
	check(readSubmission(`${id}:manual:${request + 1}`));
	reopenedRuns.start(uncapped, "schedule");
	check(!reopenedRuns.hasReportTokenCap(uncapped));
	await expectBudget(
		reopenedRuns,
		uncapped,
		attempt(reopenedRuns, uncapped, 201, unexpected),
		"This run reached its limit of 200 tokens.",
	);
	// A hold on a different run exercises the daily budget even across midnight.
	const otherRun = "job-smoke-daily-hold";
	reopenedRuns.start(otherRun, "chat");
	const dailyHold = reopenedRuns.meter(otherRun);
	await dailyHold.admit(100);
	check(reopenedRuns.refusal(uncapped, 36) === undefined);
	await expectBudget(
		reopenedRuns,
		uncapped,
		attempt(reopenedRuns, uncapped, 121, unexpected),
		"Today's limit of 220 tokens is reached.",
	);
	await dailyHold.settle(100);

	const literal = { mode: "message", text: "Unload the parcels." } as const;
	const literalId = afterRetry.add({ ...literal, schedule: originalSchedule });
	check(literalId);
	// Even a stray cap in scratch state must have no effect on a literal message.
	afterRetry.setTokenCap(literalId, 1);
	storage.transactionSync(() =>
		reopenedHistory.queueManual(literalId, request + 2, at, literal, afterRetry),
	);
	let messages = 0;
	await reopenedHistory.dispatchManual(request + 2, {
		report: unexpected,
		message: async ({ key, kind, text }) => {
			check(key === `reminder:${literalId}:manual:${request + 2}`);
			check(kind === "reminder" && text === literal.text);
			messages++;
			return true;
		},
	});
	check(messages === 1 && reopenedHistory.manualRun(request + 2)?.payload === null);
	check(
		sql
			.exec(
				"SELECT id FROM report_run_budgets WHERE id = ?",
				`schedule:${literalId}:manual:${request + 2}`,
			)
			.toArray().length === 0,
	);

	await exerciseReportTools(storage, afterRetry, reopenedHistory, at);
}

async function exerciseReportTools(
	storage: DurableObjectStorage,
	state: ReminderState,
	history: JobHistory,
	at: number,
) {
	const payload = { mode: "report", conversation, text: originalText } as const;
	const id = state.add({ ...payload, schedule: editedSchedule });
	const sibling = state.add({ ...payload, text: editedText, schedule: editedSchedule });
	check(id && sibling && id !== sibling);
	const manualRequest = request + 3;
	const futureRequest = manualRequest + 1;
	const manualRun = `schedule:${id}:manual:${manualRequest}`;
	const scheduledRun = `schedule:${id}:${at / 1000}`;
	const siblingRun = `schedule:${sibling}:${at / 1000}`;
	const child = "delegate:job-smoke-combine";
	const execution = "job-smoke-browser";
	const continuation = `decision-continue:${execution}`;

	let tools = state.reportTools;
	const openApprovals = () =>
		new Approvals(
			storage,
			"synthetic",
			async () => true,
			async () => {},
			unexpected,
			undefined,
			undefined,
			(target, run) => tools.parent(target, run),
		);
	let approvals = openApprovals();
	approvals.setUp();
	const scope = (run: string) => tools.scope(approvals.scheduleRun(conversation, run));
	const expectScope = (run: string, expected: Array<string>) => {
		const actual = scope(run);
		check(actual?.length === expected.length && expected.every((name) => actual.includes(name)));
	};
	const dispatch = (job: string, receiver: ReminderDispatchHost, due: number, source = state) => {
		const saved = source.get(job);
		check(saved);
		return history.dispatchScheduled(job, saved, due, "wall-clock", source, receiver);
	};
	const receiver = (report: ReminderDispatchHost["report"]): ReminderDispatchHost => ({
		message: unexpected,
		report,
	});

	// Seed a narrower legacy scope so missing snapshots cannot pass via the legacy fallback.
	tools.set(id, ["web_search"]);
	tools.set(id, ["browser_open", "web_search"]);
	storage.transactionSync(() => history.queueManual(id, manualRequest, at, payload, state));
	expectScope(manualRun, ["browser_open", "web_search"]);
	tools.set(sibling, ["web_search"]);
	await dispatch(
		sibling,
		receiver(async (_, run) => expectScope(run, ["web_search"])),
		at,
	);
	tools.set(id, ["browser_open", "web_fetch", "web_search"]);

	try {
		await dispatch(
			id,
			receiver(async (_, run) => {
				check(run === scheduledRun);
				expectScope(run, ["browser_open", "web_fetch", "web_search"]);
				throw interrupted;
			}),
			at,
		);
		unexpected();
	} catch (error) {
		check(error === interrupted);
	}
	expectScope(manualRun, ["browser_open", "web_search"]);
	tools.linkChild(conversation, child, scheduledRun);
	expectScope(child, ["browser_open", "web_fetch", "web_search"]);
	await approvals.ask(
		conversation,
		[
			{
				executionId: execution,
				run: child,
				action: "browser_open",
				summary: "Inspect parcels",
				input: "{}",
			},
		],
		() => false,
	);
	const [approval] = approvals.queue().split(" ");

	let searches = 0;
	const grants = new UrlGrants(storage.sql);
	grants.setUp();
	const { web_search } = bindWebTools(
		{
			search: webSearchTool({
				source: {
					async search({ query }) {
						searches++;
						return { items: [], metadata: { query, requestId: "fixture", latencyMs: 0 } };
					},
				},
			}),
			page: { fetch: unexpected },
		},
		grants,
		() => true,
		(name) => allowsReportTool(scope(scheduledRun), name),
	);
	const search = () => web_search.execute({ query: originalText }, {});
	await search();
	check(searches === 1);

	tools.set(id, ["web_fetch"]);
	expectScope(manualRun, []);
	expectScope(scheduledRun, ["web_fetch"]);
	tools.set(id, null);

	const reopened = new ReminderState(storage, "UTC");
	tools = reopened.reportTools;
	approvals = openApprovals();
	check(tools.setting(id) === null);
	expectScope(child, ["web_fetch"]);
	check((await approvals.record(approval, "approve")) === "Approved.");
	expectScope(continuation, ["web_fetch"]);
	check(approvals.turnAccess(conversation, continuation) === "browser");
	check(!allowsReportTool(scope(continuation), "browser_open"));
	await search().then(unexpected, (error: unknown) => {
		check(error instanceof Error && error.message === REPORT_TOOL_DENIED);
	});
	check(searches === 1);

	let submissions = 0;
	const verify = (expectedRun: string, expectedScope: Array<string> | null) =>
		receiver(async (_, run) => {
			check(run === expectedRun);
			if (expectedScope === null) {
				check(scope(run) === null);
			} else {
				expectScope(run, expectedScope);
			}
			submissions++;
		});
	await history.dispatchManual(manualRequest, verify(manualRun, []));
	await dispatch(id, verify(scheduledRun, ["web_fetch"]), at, reopened);
	storage.transactionSync(() => history.queueManual(id, futureRequest, at, payload, reopened));
	await history.dispatchManual(
		futureRequest,
		verify(`schedule:${id}:manual:${futureRequest}`, null),
	);
	const next = at + 24 * 60 * 60 * 1000;
	await dispatch(id, verify(`schedule:${id}:${next / 1000}`, null), next, reopened);
	await dispatch(
		sibling,
		verify(`schedule:${sibling}:${next / 1000}`, ["web_search"]),
		next,
		reopened,
	);
	expectScope(siblingRun, ["web_search"]);
	check(submissions === 5);
}
