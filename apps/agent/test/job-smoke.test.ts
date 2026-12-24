import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { JobHistory } from "../src/job-history.ts";
import { ReminderState } from "../src/reminders.ts";
import { ReportSkill } from "../src/report-skill.ts";
import { Runs } from "../src/runs.ts";

const probe = () =>
	exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.skills-smoke+json",
			authorization: "Bearer client-secret",
			"if-match": `"${env.RELEASE_SHA}"`,
		},
	});

async function expectClean() {
	await runInDurableObject(exports.SkillSmoke.getByName("skills-smoke"), async (_, { storage }) => {
		expect(Array.from(storage.kv.list())).toEqual([]);
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		).toEqual([]);
	});
}

afterEach(() => vi.restoreAllMocks());

it.each([
	"edited text is lost",
	"rescheduling is skipped",
	"automatic callbacks ignore pause",
	"manual requests can replay",
	"manual dispatch is skipped",
	"manual report loses its pinned procedure",
	"resume leaves the job paused",
	"manual report cap snapshots are lost",
	"automatic report cap snapshots are lost",
	"missing usage refunds the reservation",
	"an unsettled reservation is lost on retry",
	"partial usage refunds the reservation",
	"report cap denial is bypassed",
	"deployment run limit is bypassed",
	"deployment daily limit is bypassed",
] as const)("fails the skills smoke and cleans up when %s", async (fault) => {
	const { manualRun } = JobHistory.prototype;
	const { begin } = ReportSkill.prototype;
	const { setStatus } = ReminderState.prototype;
	const { snapshotReportBudget, meter, refusal } = Runs.prototype;
	const regression = {
		"edited text is lost": () =>
			vi.spyOn(ReminderState.prototype, "text").mockImplementation((_, original) => original),
		"rescheduling is skipped": () =>
			vi.spyOn(ReminderState.prototype, "reschedule").mockResolvedValue("Not rescheduled"),
		"automatic callbacks ignore pause": () =>
			vi.spyOn(ReminderState.prototype, "allowsOccurrence").mockReturnValue(true),
		"manual requests can replay": () => {
			let admitted: ReturnType<JobHistory["manualRun"]>;
			return vi.spyOn(JobHistory.prototype, "manualRun").mockImplementation(function (
				this: JobHistory,
				request,
			) {
				const entry = manualRun.call(this, request);
				if (entry?.payload) {
					admitted = entry;
				}
				return admitted ?? entry;
			});
		},
		"manual dispatch is skipped": () =>
			vi.spyOn(JobHistory.prototype, "dispatchManual").mockResolvedValue(undefined),
		"manual report loses its pinned procedure": () =>
			vi.spyOn(ReportSkill.prototype, "begin").mockImplementation(function (
				this: ReportSkill,
				run,
				instructions,
			) {
				return begin.call(this, run?.includes(":manual:") ? undefined : run, instructions);
			}),
		"resume leaves the job paused": () =>
			vi.spyOn(ReminderState.prototype, "setStatus").mockImplementation(function (
				this: ReminderState,
				id,
				status,
				message,
			) {
				return setStatus.call(this, id, status === "active" ? "paused" : status, message);
			}),
		"manual report cap snapshots are lost": () =>
			vi.spyOn(Runs.prototype, "snapshotReportBudget").mockImplementation(function (
				this: Runs,
				id,
				limit,
			) {
				snapshotReportBudget.call(this, id, id.includes(":manual:") ? undefined : limit);
			}),
		"automatic report cap snapshots are lost": () =>
			vi.spyOn(Runs.prototype, "snapshotReportBudget").mockImplementation(function (
				this: Runs,
				id,
				limit,
			) {
				snapshotReportBudget.call(this, id, id.includes(":manual:") ? limit : undefined);
			}),
		"missing usage refunds the reservation": () =>
			vi.spyOn(Runs.prototype, "meter").mockImplementation(function (this: Runs, id) {
				const real = meter.call(this, id);
				return !id.includes(":manual:")
					? {
							...real,
							settle: (estimate, usage) =>
								real.settle(
									estimate,
									usage ?? {
										model: "synthetic",
										input: 0,
										cached: 0,
										output: 0,
									},
								),
						}
					: real;
			}),
		"an unsettled reservation is lost on retry": () =>
			vi.spyOn(Runs.prototype, "meter").mockImplementation(function (this: Runs, id) {
				const real = meter.call(this, id);
				return {
					...real,
					admit: (estimate) => {
						if (estimate !== 10) {
							return real.admit(estimate);
						}
					},
				};
			}),
		"partial usage refunds the reservation": () =>
			vi.spyOn(Runs.prototype, "meter").mockImplementation(function (this: Runs, id) {
				const real = meter.call(this, id);
				return {
					...real,
					settle: (estimate, usage) =>
						real.settle(estimate, usage && { ...usage, incomplete: false }),
				};
			}),
		"report cap denial is bypassed": () =>
			vi.spyOn(Runs.prototype, "refusal").mockImplementation(function (this: Runs, id, estimate) {
				const reason = refusal.call(this, id, estimate);
				return estimate === 1 && reason?.includes("report token cap") ? undefined : reason;
			}),
		"deployment run limit is bypassed": () =>
			vi.spyOn(Runs.prototype, "refusal").mockImplementation(function (this: Runs, id, estimate) {
				const reason = refusal.call(this, id, estimate);
				return reason === "This run reached its limit of 200 tokens." ? undefined : reason;
			}),
		"deployment daily limit is bypassed": () =>
			vi.spyOn(Runs.prototype, "refusal").mockImplementation(function (this: Runs, id, estimate) {
				const reason = refusal.call(this, id, estimate);
				return reason === "Today's limit of 220 tokens is reached." ? undefined : reason;
			}),
	}[fault]();
	const model = vi.spyOn(env.AI, "run").mockRejectedValue(new Error("Unexpected model call"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	const response = await probe();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "failed" } });
	await expectClean();

	regression.mockRestore();
	expect((await probe()).status).toBe(200);
	await expectClean();
	expect(model).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
});
