import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Runs } from "../src/runs.ts";
import { command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const report = { mode: "report", text: "Report on the orchards" } as const;
const cron = "0 0 1 1 *";

it("keeps a report cap across restart and applies it to automatic and manual runs", async () => {
	const sent = fakeTelegram();
	const job = await runInDurableObject(await main(), (agent) =>
		agent.schedule(cron, "deliverReminder", report),
	);
	const budget = `/reminders budget ${job.id}`;
	expect(await command(`${budget} 1`)).toContain("1 token per run");
	await abortAllDurableObjects();

	const next = await main();
	const settlement = (occurrence: string) =>
		runInDurableObject(next, (agent) =>
			agent.waitForSubmission(`schedule:${job.id}:${occurrence}`, { timeoutMs: 5000 }),
		);
	const capped = { status: "error", error: expect.stringContaining("report token cap of 1") };
	const now = Math.floor(Date.now() / 1000);
	await runInDurableObject(next, (agent) => agent.deliverReminder(report, { ...job, time: now }));
	await expect(settlement(String(now))).resolves.toMatchObject(capped);
	await vi.waitFor(() => expect(sent.join()).toContain("report token cap of 1"));
	expect(model.prompts).toHaveLength(0);

	expect(await command(`${budget}`)).toContain("1 token per run");
	expect(await command(`/reminders pause ${job.id}`)).toContain("Paused");
	expect(await command(`/reminders edit ${job.id} Check the orchard tools`)).toContain("Updated");
	expect(await (await deliver(update(700_001, `/reminders run ${job.id}`))).text()).toContain(
		"Queued",
	);
	expect(await (await deliver(update(700_002, `${budget} clear`))).text()).toContain("Cleared");
	await runInDurableObject(next, (agent) => agent.deliverManualReminder(700_001));
	await expect(settlement("manual:700001")).resolves.toMatchObject(capped);
	await vi.waitFor(async () => {
		const history = await command(`/status jobs ${job.id}`);
		expect(history.match(/Execution: budget/gu)).toHaveLength(2);
	});
	expect(model.prompts).toHaveLength(0);

	expect(await (await deliver(update(800_001, `/reminders run ${job.id}`))).text()).toContain(
		"Queued",
	);
	await runInDurableObject(next, (agent) => agent.deliverManualReminder(800_001));
	await expect(settlement("manual:800001")).resolves.toMatchObject({ status: "completed" });
	expect(model.prompts).toHaveLength(1);
	expect(model.prompts[0]).toContain("Check the orchard tools");
});

it("rejects forwarded, stale and invalid changes and literal reminders", async () => {
	fakeTelegram();
	const agent = await main();
	const [job, reminder] = await runInDurableObject(agent, async (instance) => [
		await instance.schedule(cron, "deliverReminder", report),
		await instance.schedule(cron, "deliverReminder", { ...report, mode: "message" }),
	]);
	const budget = `/reminders budget ${job.id}`;
	expect(await command(`/reminders budget ${reminder.id} 5`)).toContain("scheduled reports");
	for (const invalid of ["0", "1.5", "-1", "1e4", "9007199254740992", "5 extra"]) {
		expect(await command(`${budget} ${invalid}`)).toContain("Use /reminders budget");
	}
	const forwarded = update(900_001, `${budget} 7`);
	expect(
		await (
			await deliver({ ...forwarded, message: { ...forwarded.message, forward_date: 1 } })
		).text(),
	).toContain("private chat");
	expect(await (await deliver(update(900_003, `${budget} clear`))).text()).toContain("Cleared");
	expect(await (await deliver(update(900_002, `${budget} 7`))).text()).toContain("expired");
	expect(await command(budget)).toContain("No report token cap");
});

it("charges the original occurrence when an approval continues after a cap change and restart", async () => {
	const sent = fakeTelegram();
	const payload = { ...report, conversation: "orchard" };
	await command("/new orchard");
	const job = await runInDurableObject(await main(), (agent) =>
		agent.schedule(cron, "deliverReminder", payload),
	);
	const budget = `/reminders budget ${job.id}`;
	expect(await (await deliver(update(1_100_001, `${budget} 30000`))).text()).toContain(
		"30000 tokens",
	);
	model.inputTokens = 20_000;
	model.toolCalls.push({
		toolName: "browser_open",
		input: { purpose: "Check the orchard form", domains: ["forms.example.com"] },
	});
	const browser = vi.spyOn(env.BROWSER, "fetch");
	await runInDurableObject(await main(), (agent) =>
		agent.deliverReminder(payload, { ...job, time: Math.floor(Date.now() / 1000) }),
	);
	await vi.waitFor(() => expect(sent.join()).toContain("Approval needed: Use a browser"));
	const approval = (await command("/approvals")).split(" ")[0];
	expect(await (await deliver(update(1_100_002, `${budget} clear`))).text()).toContain("Cleared");
	await abortAllDurableObjects();
	const before = model.prompts.length;
	expect(await command(`/approvals reject ${approval}`)).toBe("Rejected.");
	await vi.waitFor(() => expect(sent.join()).toContain("report token cap of 30000"));
	expect(model.prompts).toHaveLength(before);
	expect(browser).not.toHaveBeenCalled();
});

it("keeps unknown usage across a restart and still applies deployment limits independently", async () => {
	const agent = await getAgentByName(exports.Assistant, "report-budget-accounting");
	await runInDurableObject(agent, (_agent, { storage }) => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T09:59:59Z") });
		try {
			const limits = { run: 100, day: 125 };
			const runs = new Runs(storage, limits, {}, env.OWNER_TIME_ZONE);
			const id = "schedule:budget-accounting:1";
			runs.snapshotReportBudget(id, 90);
			runs.start(id, "schedule");
			const meter = runs.meter(id);
			void meter.admit(40);
			void meter.settle(40, { model: "mock", input: 30, cached: 20, output: 8 });
			void meter.admit(50);

			const reopened = new Runs(storage, limits, {}, env.OWNER_TIME_ZONE);
			reopened.snapshotReportBudget(id);
			reopened.start(id, "schedule");
			const resumed = reopened.meter(id);
			expect(() => resumed.admit(21)).toThrow("report token cap of 90");
			void resumed.admit(20);
			expect(() => resumed.settle(20, { model: "mock", input: 45, cached: 0, output: 1 })).toThrow(
				"model exceeded this run's report token cap of 90",
			);
			expect(reopened.get(id)?.status).toBe("budget");

			const fresh = "schedule:budget-accounting:manual:2";
			reopened.snapshotReportBudget(fresh, 120);
			reopened.start(fresh, "schedule");
			expect(() => reopened.meter(fresh).admit(101)).toThrow("limit of 100 tokens");
			expect(() => reopened.meter(fresh).admit(60)).toThrow("Today's limit of 125 tokens");
			void reopened.meter(fresh).admit(59);

			vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));
			const tomorrow = new Runs(storage, limits, {}, env.OWNER_TIME_ZONE);
			expect(tomorrow.report()[0]).toContain("Today: 0 of 125 budget tokens");
			expect(() => tomorrow.meter(id).admit(1)).toThrow("report token cap of 90");
			expect(() => tomorrow.meter(fresh).admit(62)).toThrow("report token cap of 120");
			const next = "schedule:budget-accounting:3";
			tomorrow.start(next, "schedule");
			void tomorrow.meter(next).admit(100);
		} finally {
			vi.useRealTimers();
		}
	});
});

it("applies a report cap to model work before Think starts the turn", async () => {
	const agent = await main();
	await runInDurableObject(agent, async (instance, { storage }) => {
		const run = "schedule:compaction-budget:1";
		const runs = new Runs(storage, { run: 200, day: 500 }, {}, "UTC");
		runs.snapshotReportBudget(run, 10);
		await expect(instance.admitRun(run, 11)).rejects.toThrow("report token cap of 10");
		expect(runs.get(run)).toMatchObject({ origin: "schedule", status: "budget" });
	});
});
