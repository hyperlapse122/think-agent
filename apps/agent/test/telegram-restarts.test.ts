import "../src/index.ts";
import { getAgentByName } from "agents";
import { Tasks } from "agents/tasks";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const telegramDelivery = "__cf_delivery:channels:telegram";
const main = () => getAgentByName(exports.Assistant, "main");
async function wake() {
	await runInDurableObject(await main(), () => {});
}

// The fetch stub sees a send before workerd's output gate would let it leave the object.
// Keep the acknowledgement blocked, but commit the posting checkpoint before the crash.
async function restartAfterPost() {
	await runInDurableObject(await main(), (_, { storage }) => storage.sync());
	await abortAllDurableObjects();
}

async function waitForDeliveries() {
	await vi.waitFor(
		async () => {
			const active = await runInDurableObject(await main(), (agent) =>
				agent.tasks.list({
					definition: telegramDelivery,
					status: ["pending", "running"],
				}),
			);
			expect(active).toEqual([]);
		},
		{ timeout: 30_000 },
	);
}

it(
	"does not replay a posted answer when a restart interrupts task settlement",
	{ timeout: 60_000 },
	async () => {
		const sent = fakeTelegram();
		const telegram = fetch;
		let requests = 0;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (request.url.endsWith("/sendRichMessage") && ++requests === 1) {
				return Response.json({ ok: false, error_code: 429 }, { status: 429 });
			}
			return telegram(request);
		});
		const resume = Promise.withResolvers<void>();
		let recovered = false;
		const register = Tasks.prototype.register;
		let first: string | undefined;
		const spy = vi.spyOn(Tasks.prototype, "register").mockImplementation(function (
			this: Tasks,
			name,
			handler,
			options,
		) {
			if (name !== telegramDelivery) {
				return register.call(this, name, handler, options);
			}
			register.call(
				this,
				name,
				async (input, step) => {
					const result = await handler(input, step);
					if (!first && sent.length > 0) {
						first = step.id;
						await resume.promise;
					} else if (first === step.id && step.attempt > 3) {
						recovered = true;
					}
					return result;
				},
				options,
			);
		});
		try {
			await deliver(update(491, "first"));
			await vi.waitFor(() => expect(first).toBeDefined(), { timeout: 15_000 });
			expect(requests).toBe(2);
			expect(sent).toHaveLength(1);
			await restartAfterPost();
			await wake();
			await vi.waitFor(() => expect(recovered).toBe(true), { timeout: 30_000 });
			expect(requests).toBe(2);
			expect(sent).toHaveLength(1);
			model.answer = "second reply";
			await ask(492, "second", sent, "second reply");
			await waitForDeliveries();
			await ask(493, "third", sent, "second reply");
			await waitForDeliveries();
			expect(sent).toEqual([
				expect.stringContaining("pong"),
				expect.stringContaining("second reply"),
				expect.stringContaining("second reply"),
			]);
		} finally {
			spy.mockRestore();
			resume.resolve();
		}
	},
);

it(
	"answers a waiting message without a resend of an unconfirmed reply after a restart",
	{ timeout: 60_000 },
	async () => {
		const ack = Promise.withResolvers<void>();
		const sent = fakeTelegram(undefined, ack.promise);
		try {
			expect((await deliver(update(501, "first"))).status).toBe(200);
			await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
			await restartAfterPost();
		} finally {
			ack.resolve();
		}

		model.answer = "next answer";
		expect((await deliver(update(502, "second"))).status).toBe(200);
		await vi.waitFor(() => expect(sent.join()).toContain("next answer"), { timeout: 10_000 });
		await waitForDeliveries();
		expect(sent).toEqual([expect.stringContaining("pong"), expect.stringContaining("next answer")]);
	},
);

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
		model.respond = (prompt) =>
			prompt.includes("waiting question") ? "waiting reply" : "first reply";
		await wake();
		await vi.waitFor(
			() => expect(model.prompts.some((prompt) => prompt.includes("waiting question"))).toBe(true),
			{ timeout: 20_000 },
		);
		await vi.waitFor(() => expect(sent.join()).toContain("waiting reply"), { timeout: 5000 });
		await waitForDeliveries();
		expect(sent).toEqual([
			expect.stringContaining("first reply"),
			expect.stringContaining("waiting reply"),
		]);
		const rows = await runInDurableObject(await main(), (_agent, { storage }) =>
			storage.sql
				.exec(
					`SELECT id, status, ended FROM runs
					 WHERE id IN ('messenger:telegram:message:telegram:42:42:601',
					              'messenger:telegram:message:telegram:42:42:602')
					 ORDER BY id`,
				)
				.toArray(),
		);
		expect(rows).toEqual(
			[601, 602].map((id) => ({
				id: `messenger:telegram:message:telegram:42:42:${id}`,
				status: "completed",
				ended: expect.any(Number),
			})),
		);
		gate.resolve();
	},
);

it("keeps the order of messages sent close together", async () => {
	const sent = fakeTelegram();
	const gate = Promise.withResolvers<void>();
	model.hold = gate.promise;
	model.respond = (prompt) => {
		if (prompt.includes("gamma message")) {
			return "gamma reply";
		}
		if (prompt.includes("beta message")) {
			return "beta reply";
		}
		return "alpha reply";
	};
	await deliver(update(611, "alpha message"));
	await vi.waitFor(() => expect(model.prompts).toHaveLength(1), { timeout: 5000 });
	await deliver(update(612, "beta message"));
	await deliver(update(613, "gamma message"));
	gate.resolve();
	await vi.waitFor(() => expect(sent.join()).toContain("gamma reply"), {
		timeout: 10_000,
	});
	expect(sent).toEqual([
		expect.stringContaining("alpha reply"),
		expect.stringContaining("beta reply"),
		expect.stringContaining("gamma reply"),
	]);
	expect(model.prompts).toHaveLength(3);
	expect(model.prompts[0]).toContain("alpha message");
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
	expect(await reply.json()).toEqual({ chat_id: "42", text: "Stopped." });
	model.hold = undefined;
	gate.resolve();
	await scheduler.wait(500);
	expect(model.prompts).toHaveLength(1);
	expect(sent.join()).not.toContain("pong");
	model.answer = "new reply";
	await ask(624, "new question", sent, "new reply");
	expect(model.prompts[1]).toContain("new question");
	expect(sent).toEqual([expect.stringContaining("Stopped."), expect.stringContaining("new reply")]);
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
