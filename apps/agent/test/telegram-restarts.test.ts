import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
async function wake() {
	await runInDurableObject(await main(), () => {});
}

it("answers a waiting message without a resend of an unconfirmed reply after a restart", async () => {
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
	await vi.waitFor(() => expect(sent.join()).toContain("next answer"), { timeout: 10_000 });
	expect(sent.filter((body) => body.includes("pong"))).toHaveLength(1);
	expect(sent.filter((body) => body.includes("next answer"))).toHaveLength(1);
});

it(
	"answers a waiting message after two restarts and no further message",
	{ timeout: 60_000 },
	async () => {
		const gate = Promise.withResolvers<void>();
		const sent = fakeTelegram();
		model.hold = gate.promise;
		expect((await deliver(update(601, "first question"))).status).toBe(200);
		await vi.waitFor(() => expect(model.prompts).toHaveLength(1), { timeout: 5000 });
		expect((await deliver(update(602, "waiting question"))).status).toBe(200);
		// Nothing signals that a message joined the queue.
		await scheduler.wait(500);
		const running = model.prompts.length;
		await abortAllDurableObjects();
		await wake();
		await vi.waitFor(() => expect(model.prompts.length).toBeGreaterThan(running), {
			timeout: 40_000,
		});
		await abortAllDurableObjects();

		model.hold = undefined;
		model.answer = "after restarts";
		await wake();
		await vi.waitFor(
			() => expect(model.prompts.some((prompt) => prompt.includes("waiting question"))).toBe(true),
			{ timeout: 20_000 },
		);
		await vi.waitFor(() => expect(sent.join()).toContain("after restarts"), { timeout: 5000 });
		gate.resolve();
	},
);

it("keeps the order of messages sent close together", async () => {
	const sent = fakeTelegram();
	const gate = Promise.withResolvers<void>();
	model.hold = gate.promise;
	await deliver(update(611, "alpha message"));
	await vi.waitFor(() => expect(model.prompts).toHaveLength(1), { timeout: 5000 });
	await deliver(update(612, "beta message"));
	await deliver(update(613, "gamma message"));
	gate.resolve();
	await vi.waitFor(() => expect(sent.filter((body) => body.includes("pong"))).toHaveLength(3), {
		timeout: 10_000,
	});
	expect(model.prompts[1]).toContain("beta message");
	expect(model.prompts[1]).not.toContain("gamma message");
	expect(model.prompts[2]).toContain("gamma message");
});

it("stops the running turn and the waiting ones, then answers the next message", async () => {
	const sent = fakeTelegram();
	const gate = Promise.withResolvers<void>();
	model.hold = gate.promise;
	await deliver(update(621, "long work"));
	await vi.waitFor(() => expect(model.prompts).toHaveLength(1), { timeout: 5000 });
	await deliver(update(622, "queued work"));
	// Nothing signals that a message joined the queue.
	await scheduler.wait(500);
	const reply = await deliver(update(623, "/stop"));
	expect(await reply.json()).toEqual({ method: "sendMessage", chat_id: "42", text: "Stopped." });
	model.hold = undefined;
	gate.resolve();
	await scheduler.wait(500);
	expect(model.prompts).toHaveLength(1);
	expect(sent.join()).not.toContain("pong");
	await ask(624, "new question", sent);
	expect(model.prompts).toHaveLength(2);
});

it("splits a long reply and keeps its parts in order", async () => {
	const sent = fakeTelegram();
	const lines = Array.from({ length: 900 }, (_, index) => `line ${index} pong`);
	model.answer = `Start\n\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n\nEnd`;
	await deliver(update(631, "Write a lot"));
	await vi.waitFor(() => expect(sent.join()).toContain("line 899 pong"), { timeout: 10_000 });
	const seen = sent.join("\n").match(/line \d+ pong/gu) ?? [];
	expect([...new Set(seen)]).toEqual(lines);
});
