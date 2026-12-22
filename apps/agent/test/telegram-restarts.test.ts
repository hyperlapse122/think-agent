import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("suppresses a replay of a recurring occurrence after the Assistant restarts", async () => {
	const sent = fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "main");
	const reminder = { mode: "message", text: "Recurring delivery" } as const;
	const schedule = await runInDurableObject(assistant, async (instance, state) => {
		const created = await instance.schedule("0 0 * * *", "deliverReminder", reminder);
		await instance.deliverReminder(reminder, created);
		expect(JSON.stringify(state.storage.kv.get(`reminder-delivery:${created.id}`))).not.toContain(
			reminder.text,
		);
		return created;
	});

	await abortAllDurableObjects();
	const restarted = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(restarted, async (instance) => {
		await instance.deliverReminder(reminder, schedule);
		await instance.cancelSchedule(schedule.id);
	});
	expect(sent.filter((body) => body.includes(reminder.text))).toHaveLength(1);
});

it(
	"drains a queued message without resending an unconfirmed Telegram reply",
	{ timeout: 60_000 },
	async () => {
		const ack = Promise.withResolvers<void>();
		const sent = fakeTelegram(undefined, ack.promise);
		try {
			expect((await deliver(update(501, "first"))).status).toBe(200);
			await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
			await abortAllDurableObjects();
		} finally {
			ack.resolve();
		}

		model.answer = "next answer";
		expect((await deliver(update(502, "second"))).status).toBe(200);
		// The patched Chat SDK polls for the abandoned lock (30 s TTL) for up to 35 s.
		await vi.waitFor(() => expect(sent.join()).toContain("next answer"), { timeout: 45_000 });
		expect(model.prompts).toHaveLength(2);
		expect(model.prompts[1]).toContain("second");
		expect(sent.filter((body) => body.includes("pong"))).toHaveLength(1);
		expect(sent.filter((body) => body.includes("next answer"))).toHaveLength(1);
	},
);
