import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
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
