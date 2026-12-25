import "../src/index.ts";
import { getAgentByName } from "agents";
import { z } from "zod";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { GoalLedger } from "../src/goal-ledger.ts";
import { goalScope } from "../src/owner-goals.ts";
import { deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const definition = "/goal create 3 1000 | Check stock | Every row verified";
const ownerUpdate = (id: number, text: string) => {
	const event = update(id, text);
	event.message.date = Math.floor(Date.now() / 1000);
	return event;
};
const send = async (event: unknown) => {
	const response = await deliver(event);
	expect(response.status).toBe(200);
	const { text } = await response.json<{ text: string }>();
	return text;
};
const goal = (id: number, text: string) => send(ownerUpdate(id, text));
const main = () => getAgentByName(exports.Assistant, "main");

it("stores a pending goal and keeps its budgets, progress and cancellation across restart", async () => {
	fakeTelegram();
	expect(await goal(100, definition)).toContain("Saved g-100");
	expect(await goal(100, definition)).toContain("already handled or expired");
	await abortAllDurableObjects();
	const status = await goal(101, "/goal status g-100");
	expect(status).toContain("Pending");
	expect(status).toContain("Check stock");
	expect(status).toContain("Every row verified");
	expect(status).toContain("Runs 0 / 3");
	expect(status).toContain("Tokens 0 / 1000");
	expect(status).toContain("No progress yet");
	await runInDurableObject(await main(), (_, { storage }) => {
		const ledger = new GoalLedger(storage);
		const scope = { conversation: goalScope("main", ""), id: "g-100" };
		expect(ledger.claim(scope, "synthetic", 200)).toBe("claimed");
		expect(
			ledger.settle(scope, "synthetic", {
				outcome: "continue",
				tokens: 180,
				progress: "Checked 2 rows.",
			}),
		).toBe(true);
	});
	const progress = await goal(102, "/goal status g-100");
	expect(progress).toContain("Runs 1 / 3");
	expect(progress).toContain("Tokens 180 / 1000");
	expect(progress).toContain("Checked 2 rows.");
	expect(await goal(103, "/goal cancel g-100")).toContain("confirm");
	expect(await goal(104, "/goal cancel g-100 confirm")).toContain("Cancelled g-100");
	expect(await goal(104, "/goal cancel g-100 confirm")).toContain("already handled or expired");
	expect(await goal(105, "/goal status g-100")).toContain("Cancelled");
	expect(model.prompts).toEqual([]);
	expect(model.background).toEqual([]);
});

it("isolates siblings and clears goals on reset and deletion before a name can be reused", async () => {
	fakeTelegram();
	await goal(200, "/new orchard");
	expect(await goal(201, definition)).toContain("g-201");
	await goal(202, "/new sibling");
	expect(await goal(203, "/goal status g-201")).toContain("No goal");
	expect(await goal(204, "/goal cancel g-201 confirm")).toContain("No goal");
	expect(await goal(205, "/goal list")).toContain("No goals");
	expect(await goal(201, definition)).toContain("already handled or expired");
	await goal(206, "/reset orchard confirm");
	await goal(207, "/resume orchard");
	expect(await goal(208, "/goal list")).toContain("No goals");
	expect(await goal(209, definition)).toContain("g-209");
	await goal(210, "/resume sibling");
	await runInDurableObject(await main(), async (agent, { storage }) => {
		storage.sql.exec("UPDATE conversations SET used = 0 WHERE name = 'orchard'");
		await agent.expireConversations(1);
	});
	await goal(211, "/new orchard");
	expect(await goal(212, "/goal status g-209")).toContain("No goal");
	expect(await goal(209, definition)).toContain("already handled or expired");
	expect(await goal(213, "/goal list")).toContain("No goals");
	await runInDurableObject(await main(), (_, { storage }) =>
		expect(
			storage.sql.exec("SELECT 1 FROM goals WHERE id IN ('g-201', 'g-209')").toArray(),
		).toEqual([]),
	);
	expect(model.prompts).toEqual([]);
});

it("rejects an unseen command delivered after the owner switches through a Telegram menu", async () => {
	fakeTelegram();
	await goal(400, "/new orchard");
	await goal(401, "/new sibling");
	const response = await deliver(ownerUpdate(402, "/resume"));
	const menu = await response.json<{
		reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
	}>();
	const button = menu.reply_markup.inline_keyboard
		.flat()
		.find(({ text }) => text.startsWith("orchard"));
	expect(button).toBeDefined();
	const delayed = ownerUpdate(403, definition);
	const pressed = await deliver({
		update_id: 404,
		callback_query: {
			id: "resume",
			data: button?.callback_data,
			from: { id: 42 },
			message: { message_id: 5000, chat: { type: "private" } },
		},
	});
	expect(await pressed.json()).toMatchObject({ text: "You are in orchard." });
	expect(await send(delayed)).toContain("already handled or expired");
	expect(await goal(405, "/goal list")).toContain("No goals");
	expect(await goal(406, definition)).toContain("Saved g-406");
});

it("caps saved goals and rejects credentials and out-of-range token budgets", async () => {
	fakeTelegram();
	await goal(499, "/new goal-cap");
	expect(await goal(500, "/goal create 1 1000001 | Objective | Evidence")).toContain("1,000,000");
	expect(await goal(501, "/goal create 1 1000 | password=my-password-1 | Evidence")).toContain(
		"Remove credentials",
	);
	for (let id = 502; id < 522; id++) {
		expect(await goal(id, definition)).toContain(`Saved g-${id}`);
	}
	expect(await goal(522, definition)).toContain("20 saved goals");
	expect(await goal(523, "/goal list")).toContain("g-521");
	expect(model.prompts).toEqual([]);
});

it("blocks unauthorized, forwarded, stale and invalid commands without model calls", async () => {
	const sent = fakeTelegram();
	expect((await deliver(ownerUpdate(600, definition), "wrong")).status).toBe(401);
	expect((await deliver(update(600, definition, 43))).status).toBe(200);
	expect((await deliver(update(600, definition, 42, "group"))).status).toBe(200);
	expect(sent).toEqual([]);
	await goal(600, "/new goal-authorization");
	const forwarded = ownerUpdate(601, definition);
	expect(
		await send({ ...forwarded, message: { ...forwarded.message, forward_origin: {} } }),
	).toContain("Type /goal");
	const old = ownerUpdate(602, definition);
	old.message.date -= 601;
	expect(await send(old)).toContain("already handled or expired");
	expect(await goal(603, "/goal create 0 1000 | Check stock | Every row verified")).toContain("1–");
	expect(await goal(604, "/goal create 3 1000 | | Every row verified")).toContain("Objective");
	expect(await goal(605, "/goal create 3 1000 | Check stock | " + "x".repeat(501))).toContain(
		"500",
	);
	expect(await goal(606, "/goal list")).toContain("No goals");
	expect(model.prompts).toEqual([]);
});

it("starts only after owner confirmation and carries progress into a second durable wake", async () => {
	const sent = fakeTelegram();
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	const start = Date.now();
	try {
		await goal(700, "/goal create 3 12000 | Draft an inventory checklist | Include a recount step");
		expect(await goal(701, "/goal start g-700")).toContain("/goal start g-700 confirm");
		expect(model.background).toEqual([]);
		expect(await goal(702, "/goal start g-700 confirm")).toContain("Started g-700");
		model.backgroundAnswer = '{"status":"continue","progress":"Drafted an item list."}';
		vi.setSystemTime(start + 10_000);
		expect(await runDurableObjectAlarm(await main())).toBe(true);
		expect(await goal(703, "/goal status g-700")).toContain("Drafted an item list.");
		await abortAllDurableObjects();
		model.backgroundAnswer =
			'{"status":"complete","progress":"Recount mismatches.","evidence":"The checklist includes a recount step."}';
		vi.setSystemTime(start + 20_000);
		expect(await runDurableObjectAlarm(await main())).toBe(true);
		expect(await goal(704, "/goal status g-700")).toContain("Completed");
		expect(model.background.map(({ tools }) => tools)).toEqual([0, 0]);
		expect(model.background[1].prompt).toContain("Drafted an item list.");
		await vi.waitFor(() =>
			expect(sent.filter((body) => body.includes("Goal g-700 in"))).toHaveLength(1),
		);
	} finally {
		vi.useRealTimers();
	}
});

const continuing = '{"status":"continue","progress":"Drafted a step."}';

async function startGoal(id: number, runs: number, tokens: number) {
	await goal(id, `/goal create ${runs} ${tokens} | Draft a checklist | Include review`);
	expect(await goal(id + 1, `/goal start g-${id} confirm`)).toContain(`Started g-${id}`);
	const agent = await main();
	const schedule = await runInDurableObject(agent, async (instance) => {
		const rows = await instance.listSchedules();
		return rows.find(
			({ callback, payload }) =>
				callback === "runGoal" &&
				payload &&
				typeof payload === "object" &&
				"id" in payload &&
				payload.id === `g-${id}`,
		);
	});
	if (!schedule) {
		throw new Error("Expected a durable goal schedule");
	}
	const payload = z
		.object({ name: z.string(), epoch: z.string(), id: z.string() })
		.parse(schedule.payload);
	return { agent, schedule: { ...schedule, payload }, payload };
}

it("refuses a request that does not fit and never bills a replayed or exhausted wake", async () => {
	const sent = fakeTelegram();
	const tooSmall = await startGoal(800, 4, 100);
	await tooSmall.agent.runGoal(tooSmall.payload, tooSmall.schedule);
	expect(await goal(802, "/goal status g-800")).toContain("Token cap reached");
	expect(await goal(803, "/goal status g-800")).toContain("Runs 0 / 4");
	expect(model.background).toEqual([]);

	const limited = await startGoal(810, 1, 12_000);
	model.backgroundAnswer = continuing;
	await limited.agent.runGoal(limited.payload, limited.schedule);
	await limited.agent.runGoal(limited.payload, limited.schedule);
	expect(await goal(812, "/goal status g-810")).toContain("Run cap reached");
	expect(model.background).toHaveLength(1);
	await vi.waitFor(() => {
		expect(sent.filter((body) => body.includes("Goal g-800 in"))).toHaveLength(1);
		expect(sent.filter((body) => body.includes("Goal g-810 in"))).toHaveLength(1);
	});
});

it("keeps the reservation when usage is unknown and rejects completion without evidence", async () => {
	fakeTelegram();
	const unknown = await startGoal(820, 3, 1800);
	model.backgroundInput = undefined;
	model.backgroundOutput = undefined;
	model.backgroundAnswer = continuing;
	await unknown.agent.runGoal(unknown.payload, unknown.schedule);
	const status = await goal(822, "/goal status g-820");
	expect(status).toMatch(/Tokens 1\d{3} \/ 1800/u);
	await unknown.agent.runGoal(unknown.payload, {
		...unknown.schedule,
		time: unknown.schedule.time + 5,
	});
	expect(await goal(823, "/goal status g-820")).toContain("Token cap reached");
	expect(model.background).toHaveLength(1);

	const malformed = await startGoal(830, 3, 12_000);
	model.backgroundInput = 200;
	model.backgroundOutput = 13;
	model.backgroundAnswer = '{"status":"complete","progress":"Done."}';
	await malformed.agent.runGoal(malformed.payload, malformed.schedule);
	const failed = await goal(832, "/goal status g-830");
	expect(failed).toContain("Run failed");
	expect(failed).toContain("Tokens 213 / 12000");
	expect(failed).toContain("No progress yet.");
});

it("fences duplicate wakes and late results after cancellation", async () => {
	const sent = fakeTelegram();
	const running = await startGoal(840, 3, 12_000);
	const pause = Promise.withResolvers<void>();
	model.backgroundHold = pause.promise;
	model.backgroundAnswer = continuing;

	const pending = running.agent.runGoal(running.payload, running.schedule);
	try {
		await vi.waitFor(() => expect(model.background).toHaveLength(1));
		await running.agent.runGoal(running.payload, running.schedule);
		expect(await goal(842, "/goal cancel g-840 confirm")).toContain("Cancelled g-840");
	} finally {
		pause.resolve();
		await pending;
	}
	await running.agent.runGoal(running.payload, {
		...running.schedule,
		time: running.schedule.time + 5,
	});
	expect(await goal(843, "/goal status g-840")).toContain("No progress yet");
	expect(model.background).toHaveLength(1);
	await vi.waitFor(() =>
		expect(sent.filter((body) => body.includes("Goal g-840 in"))).toHaveLength(1),
	);
});

it("stops an interrupted durable claim on restart and delivers the reason once", async () => {
	const sent = fakeTelegram();
	const { agent, schedule, payload } = await startGoal(850, 3, 12_000);
	await runInDurableObject(agent, (_, { storage }) => {
		const ledger = new GoalLedger(storage);
		expect(
			ledger.claim(
				{ conversation: goalScope(payload.name, payload.epoch), id: payload.id },
				String(schedule.time),
				2200,
			),
		).toBe("claimed");
	});
	await abortAllDurableObjects();
	const status = await goal(852, "/goal status g-850");
	expect(status).toContain("Run interrupted");
	expect(status).toContain("Runs 1 / 3");
	expect(status).toContain("Tokens 2200 / 12000");
	const restarted = await main();
	await restarted.runGoal(payload, schedule);
	await restarted.runGoal(payload, schedule);
	expect(model.background).toEqual([]);
	await vi.waitFor(() =>
		expect(sent.filter((body) => body.includes("Goal g-850 in"))).toHaveLength(1),
	);
});

it("pins terminal delivery to the original conversation and suppresses stale work after reset", async () => {
	const sent = fakeTelegram();
	await goal(860, "/new original");
	const original = await startGoal(861, 1, 12_000);
	await goal(863, "/new goal-delivery-sibling");
	expect(await goal(864, "/goal start g-861 confirm")).toContain("No goal");
	model.backgroundAnswer = continuing;
	await original.agent.runGoal(original.payload, original.schedule);
	await vi.waitFor(() =>
		expect(sent.filter((body) => body.includes("Goal g-861 in original"))).toHaveLength(1),
	);

	await goal(865, "/resume original");
	const resetting = await startGoal(866, 3, 12_000);
	const pause = Promise.withResolvers<void>();
	model.backgroundHold = pause.promise;
	const pending = resetting.agent.runGoal(resetting.payload, resetting.schedule);
	try {
		await vi.waitFor(() => expect(model.background).toHaveLength(2));
		await goal(868, "/reset original confirm");
	} finally {
		pause.resolve();
		await pending;
	}
	await resetting.agent.runGoal(resetting.payload, resetting.schedule);
	expect(await goal(869, "/goal list")).toContain("No goals");
	expect(model.background).toHaveLength(2);
	expect(sent.filter((body) => body.includes("Goal g-866 in"))).toEqual([]);
});

it("stops an observed token overrun and honors the deployment guard before dispatch", async () => {
	fakeTelegram();
	const over = await startGoal(880, 4, 1800);
	model.backgroundAnswer = continuing;
	model.backgroundInput = 1900;
	await over.agent.runGoal(over.payload, over.schedule);
	const status = await goal(882, "/goal status g-880");
	expect(status).toContain("Token cap reached");
	expect(status).toContain("Tokens 1901 / 1800");

	const blocked = await startGoal(883, 4, 12_000);
	await runInDurableObject(blocked.agent, (_, { storage }) => {
		storage.sql.exec(
			"UPDATE runs SET input = ? WHERE id LIKE ?",
			Number(env.DAILY_TOKEN_BUDGET),
			"%:g-880:%",
		);
	});
	try {
		await blocked.agent.runGoal(blocked.payload, blocked.schedule);
		const denied = await goal(885, "/goal status g-883");
		expect(denied).toContain("Deployment token cap reached");
		expect(denied).toContain("Runs 0 / 4");
		expect(model.background).toHaveLength(1);
	} finally {
		await runInDurableObject(blocked.agent, (_, { storage }) => {
			storage.sql.exec("UPDATE runs SET input = 1900 WHERE id LIKE ?", "%:g-880:%");
		});
	}
});

it("retires a committed but unsent notification when the conversation is deleted", async () => {
	const sent = fakeTelegram();
	await goal(890, "/new goal-retention");
	const terminal = await startGoal(891, 1, 12_000);
	model.backgroundAnswer = continuing;
	await runInDurableObject(terminal.agent, async (instance) => {
		const launch = vi
			.spyOn(instance.tasks, "run")
			.mockRejectedValueOnce(new Error("launch interrupted"));
		try {
			await expect(instance.runGoal(terminal.payload, terminal.schedule)).rejects.toThrow(
				"launch interrupted",
			);
		} finally {
			launch.mockRestore();
		}
	});

	await goal(893, "/new goal-retention-sibling");
	await runInDurableObject(terminal.agent, async (instance, { storage }) => {
		storage.sql.exec("UPDATE conversations SET used = 0 WHERE name = 'goal-retention'");
		await instance.expireConversations(1);
		expect(
			storage.sql.exec("SELECT state, parts FROM deliveries WHERE key LIKE '%:g-891'").one(),
		).toEqual({
			state: "cancelled",
			parts: "[]",
		});
	});
	await abortAllDurableObjects();
	await goal(894, "/new goal-retention");
	await (await main()).runGoal(terminal.payload, terminal.schedule);
	expect(await goal(895, "/goal list")).toContain("No goals");
	expect(model.background).toHaveLength(1);
	expect(sent.filter((body) => body.includes("Goal g-891 in"))).toEqual([]);
});

it("keeps a cancelled durable reservation from reaching the model provider", async () => {
	fakeTelegram();
	const queued = await startGoal(900, 3, 12_000);
	await runInDurableObject(queued.agent, async (instance, { storage }) => {
		const admitted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sync = vi.spyOn(storage, "sync").mockImplementationOnce(async () => {
			admitted.resolve();
			await release.promise;
		});
		const pending = instance.runGoal(queued.payload, queued.schedule);
		try {
			await admitted.promise;
			expect(await goal(902, "/goal cancel g-900 confirm")).toContain("Cancelled g-900");
		} finally {
			release.resolve();
			await pending;
			sync.mockRestore();
		}
	});
	const status = await goal(903, "/goal status g-900");
	expect(status).toContain("Runs 1 / 3");
	expect(status).toContain("Cancelled");
	expect(model.background).toEqual([]);
});
