import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Runs } from "../src/runs.ts";
import {
	command,
	deliver,
	fakeTelegram,
	model,
	resetFakes,
	spyOnGateway,
	update,
} from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const report = { mode: "report", text: "Report on the orchards" } as const;
// Exercise distinct reports due in the same second on the shared main assistant.
const scheduledSecond = Math.floor(Date.now() / 1000);
const specific = "@cf/test/report-model";
const fallback = "@cf/test/report-default";
const plain = "@cf/test/plain-text";

function worker(name: string, tools: boolean) {
	return {
		name,
		id: name,
		description: "",
		source: 1,
		tags: [],
		task: { id: "1", name: "Text Generation", description: "" },
		properties: [{ property_id: "function_calling", value: String(tools) }],
	};
}

function catalogs() {
	spyOnGateway().mockImplementation(async () => Response.json({ data: [], has_more: false }));
	const defaults = worker(fallback, true);
	const workers = vi
		.spyOn(env.AI, "models")
		.mockResolvedValue([worker(specific, true), defaults, worker(plain, false)]);
	return () => workers.mockResolvedValue([defaults]);
}

async function jobs() {
	return runInDurableObject(
		await main(),
		async (agent) =>
			[
				await agent.schedule("0 0 1 1 *", "deliverReminder", report),
				await agent.schedule("0 0 1 1 *", "deliverReminder", {
					...report,
					text: "A sibling report",
				}),
				await agent.schedule("0 0 1 1 *", "deliverReminder", { ...report, mode: "message" }),
			] as const,
	);
}

function send(id: number, text: string) {
	return deliver(update(id, text)).then((response) => response.text());
}

it("selects, inspects and clears one report model through the owner command", async () => {
	catalogs();
	fakeTelegram();
	const [job, sibling, literal] = await jobs();
	const setting = `/reminders model ${job.id}`;
	expect(await command(setting)).toContain(`Conversation model: ${env.ASSISTANT_MODEL}`);
	const available = await command(`${setting} choices`);
	expect(available).toContain(specific);
	expect(available).not.toContain(plain);
	expect(await command(`${setting} set ${specific}`)).toContain(`Report model: ${specific}`);
	expect(await command(`/reminders model ${sibling.id}`)).toContain("Conversation model");
	expect(await command(`/reminders model ${literal.id}`)).toContain("scheduled reports");
	expect(await command(`${setting} set ${plain}`)).toContain("tool calling");
	const forwarded = update(700_001, `${setting} clear`);
	expect(
		await (
			await deliver({ ...forwarded, message: { ...forwarded.message, forward_date: 1 } })
		).text(),
	).toContain("private chat");
	expect(await (await deliver(update(700_002, `${setting} clear`, 43))).text()).toBe("");
	expect(await (await deliver(update(700_002, `${setting} clear`, 42, "group"))).text()).toBe("");
	expect(await command(setting)).toContain(`Report model: ${specific}`);
	expect(await send(700_004, `${setting} set ${specific}`)).toContain(specific);
	expect(await send(700_003, `${setting} clear`)).toContain("expired");
	expect(await command(`/reminders edit ${job.id} Updated orchard report`)).toContain("Updated");
	expect(await command(`/reminders reschedule ${job.id} 0 0 2 1 *`)).toContain("Rescheduled");
	expect(await command(setting)).toContain(`Report model: ${specific}`);
	expect(await send(700_005, `${setting} clear`)).toContain("Conversation model");
	expect(await send(700_006, `${setting} set ${specific}`)).toContain(specific);
	expect(await command(`/reminders cancel ${job.id}`)).toContain("Cancelled");
	expect(await command(setting)).toContain("No reminder or scheduled report");
	await runInDurableObject(await main(), (_agent, { storage }) => {
		expect(storage.kv.get(`reminder-model:${job.id}`)).toBeUndefined();
	});
});

it("pins manual and scheduled routing and recovers an unavailable override through report defaults", async () => {
	const removeSpecific = catalogs();
	const sent = fakeTelegram();
	const [job, sibling] = await jobs();
	const setting = `/reminders model ${job.id}`;
	await runInDurableObject(await main(), (_agent, { storage }) => {
		storage.kv.put("owner-model-settings", {
			fallback,
			schedule: { id: fallback, provider: "fallback" },
		});
	});
	expect(await send(800_000, `${setting} set ${specific}`)).toContain(specific);
	expect(await send(800_001, `/reminders tools ${job.id} none`)).toContain("No tools");
	const snapshot = async (run: string) =>
		runInDurableObject(await main(), (_agent, { storage }) =>
			new Runs(storage, { run: 1, day: 1 }, {}, "UTC").backgroundModel(run, "schedule"),
		);
	const expectCompleted = async (run: string) => {
		const submission = await runInDurableObject(await main(), (agent) =>
			agent.waitForSubmission(run, { timeoutMs: 1000 }),
		);
		expect(submission?.status).toBe("completed");
	};
	const manual = `schedule:${job.id}:manual:800002`;
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
	try {
		expect(await send(800_002, `/reminders run ${job.id}`)).toContain("Queued");
		expect(await send(800_003, `${setting} clear`)).toContain(
			`Scheduled report default: ${fallback}`,
		);
	} finally {
		vi.useRealTimers();
	}
	await abortAllDurableObjects();
	// Keep the manual turn active so the scheduled turn must wait in the queue.
	const hold = Promise.withResolvers<void>();
	model.hold = hold.promise;
	const now = scheduledSecond;
	const automatic = `schedule:${job.id}:${now}`;
	try {
		await runInDurableObject(await main(), (agent) => agent.deliverManualReminder(800_002));
		await vi.waitFor(
			async () =>
				expect(await snapshot(manual)).toMatchObject({
					primary: specific,
					provider: "workers-ai",
					fallback: { id: fallback, tools: true },
				}),
			{ timeout: 5000 },
		);
		await vi.waitFor(() => expect(model.tools[0]).toEqual([]));

		expect(await send(800_004, `${setting} set ${specific}`)).toContain(specific);
		await runInDurableObject(await main(), (agent) =>
			agent.deliverReminder(report, { ...job, time: now }),
		);
		await runInDurableObject(await main(), (_agent, { storage }) => {
			const runs = new Runs(storage, { run: 1, day: 1 }, {}, "UTC");
			expect(runs.queuedReportModel(automatic)).toMatchObject({ primary: specific });
			expect(runs.backgroundModel(automatic, "schedule")).toBeUndefined();
		});
	} finally {
		hold.resolve();
	}
	// Think runs these turns serially. Check settlement in submission order.
	await expectCompleted(manual);
	await expectCompleted(automatic);
	await vi.waitFor(() => expect(sent.filter((body) => body.includes("pong"))).toHaveLength(2));
	expect(await snapshot(automatic)).toMatchObject({ primary: specific });

	removeSpecific();
	expect(await send(800_005, `${setting} set ${specific}`)).toContain(
		"available model with tool calling",
	);
	await abortAllDurableObjects();
	expect(await command(setting)).toContain(`Report model ${specific} is unavailable`);
	expect(await command(setting)).toContain(`Scheduled report default: ${fallback}`);
	await runInDurableObject(await main(), async (agent) => {
		await agent.deliverReminder(report, { ...job, time: now - 5 });
		await agent.deliverReminder(sibling.payload, { ...sibling, time: now });
	});
	await expectCompleted(`schedule:${job.id}:${now - 5}`);
	await expectCompleted(`schedule:${sibling.id}:${now}`);
	await vi.waitFor(() => expect(sent.filter((body) => body.includes("pong"))).toHaveLength(4));
	expect(await snapshot(`schedule:${job.id}:${now - 5}`)).toMatchObject({ primary: fallback });
	expect(await snapshot(`schedule:${sibling.id}:${now}`)).toMatchObject({ primary: fallback });
	expect(await snapshot(automatic)).toMatchObject({ primary: specific });
});

it("preserves legacy report budget rows when adding queued routes", async () => {
	await runInDurableObject(
		exports.CheckpointSmoke.getByName("report-model-upgrade"),
		(_, { storage }) => {
			const id = "schedule:legacy-report:1";
			storage.sql.exec(`CREATE TABLE report_run_budgets (
			id TEXT PRIMARY KEY, token_limit INTEGER, charged REAL NOT NULL DEFAULT 0,
			updated INTEGER NOT NULL
		)`);
			storage.sql.exec(
				"INSERT INTO report_run_budgets (id, token_limit, charged, updated) VALUES (?, 8, 3, ?)",
				id,
				Date.now(),
			);
			const runs = new Runs(storage, { run: 100, day: 100 }, {}, "UTC");
			runs.setUp();
			expect(runs.queuedReportModel(id)).toBeUndefined();
			runs.snapshotReportModel(id, { primary: specific, provider: "workers-ai", warnings: [] });
			runs.snapshotReportModel(id, { primary: fallback, provider: "workers-ai", warnings: [] });
			expect(runs.queuedReportModel(id)).toMatchObject({ primary: specific });
			runs.start(id, "schedule");
			expect(() => runs.meter(id).admit(6)).toThrow("report token cap of 8");
		},
	);
});

it("keeps a scheduled route when submission fails and the report setting changes before retry", async () => {
	catalogs();
	const sent = fakeTelegram();
	const job = await runInDurableObject(await main(), (agent) =>
		agent.schedule("0 0 1 1 *", "deliverReminder", report, { idempotent: false }),
	);
	const setting = `/reminders model ${job.id}`;
	expect(await send(900_001, `${setting} set ${specific}`)).toContain(specific);
	const occurrence = { ...job, time: scheduledSecond };
	const run = `schedule:${job.id}:${scheduledSecond}`;
	await runInDurableObject(await main(), async (agent, { storage }) => {
		const start = vi
			.spyOn(agent, "startTurn")
			.mockRejectedValueOnce(new Error("submission failed"));
		try {
			await expect(agent.deliverReminder(report, occurrence)).rejects.toThrow("submission failed");
			expect(start).toHaveBeenCalledTimes(1);
			expect(start.mock.calls[0]?.[0]).toBe(run);
			expect(new Runs(storage, { run: 1, day: 1 }, {}, "UTC").queuedReportModel(run)).toMatchObject(
				{
					primary: specific,
				},
			);
		} finally {
			start.mockRestore();
		}
	});
	expect(await send(900_002, `${setting} set ${fallback}`)).toContain(fallback);
	model.answer = "Retried report sent";
	await abortAllDurableObjects();
	await runInDurableObject(await main(), (agent) => agent.deliverReminder(report, occurrence));
	await vi.waitFor(() => expect(sent.join()).toContain("Retried report sent"));
	await vi.waitFor(async () => {
		const route = await runInDurableObject(await main(), (_agent, { storage }) =>
			new Runs(storage, { run: 1, day: 1 }, {}, "UTC").backgroundModel(run, "schedule"),
		);
		expect(route).toMatchObject({ primary: specific });
	});
});
