import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { EventLog, eventWebhook, EVENT_LIMIT, EVENT_PATH } from "../src/events.ts";
import { fakeTelegram, model, resetFakes } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

function submit(body: string, secret = "event-secret") {
	return exports.default.fetch(`https://agent.test${EVENT_PATH}`, {
		method: "POST",
		headers: { "x-owner-event-secret": secret },
		body,
	});
}

it("disables ingress without its own secret", async () => {
	const enqueue = vi.fn();
	const request = new Request(`https://agent.test${EVENT_PATH}`, { method: "POST" });
	expect((await eventWebhook(request, undefined, enqueue)).status).toBe(404);
	expect(enqueue).not.toHaveBeenCalled();
});

it("rejects Telegram credentials, oversized bodies, and unsupported event fields", async () => {
	expect((await submit("{}", "test-secret")).status).toBe(401);
	expect((await submit("x".repeat(4097))).status).toBe(413);
	expect((await submit(JSON.stringify({ id: "test", text: "hello", mode: "report" }))).status).toBe(
		400,
	);
});

it("deduplicates concurrent submissions and sends literal text only to the owner", async () => {
	const sent = fakeTelegram();
	const body = JSON.stringify({ id: "job-1", text: "/status https://example.com" });
	const responses = await Promise.all([submit(body), submit(body)]);
	expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 202]);
	await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
	expect(JSON.parse(sent[0])).toEqual({
		chat_id: "42",
		rich_message: { blocks: [{ type: "paragraph", text: "Event: /status https://example.com" }] },
		link_preview_options: { is_disabled: true },
	});
	expect((await submit(body)).status).toBe(200);
});

const batch = (id: number) => ({ id: `batch-${id}`, text: "completed", mode: "notify" as const });

it.each(["notify", "task"] as const)(
	"joins a concurrent %s retry of a notification",
	async (mode) => {
		const assistant = await getAgentByName(exports.Assistant, `event-join-${mode}`);
		await runInDurableObject(assistant, async (_, { storage }) => {
			const log = new EventLog(storage.sql);
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const start = vi.fn(() => {
				started.resolve();
				return gate.promise;
			});
			const first = log.accept(batch(1), start);
			await started.promise;
			const retry = log.accept({ ...batch(1), mode }, start);
			gate.resolve();
			expect(await Promise.all([first, retry])).toEqual([202, 200]);
			expect(start).toHaveBeenCalledExactlyOnceWith(batch(1));
		});
	},
);

it("reserves the last slot while an event starts", async () => {
	const assistant = await getAgentByName(exports.Assistant, "event-last-slot");
	await runInDurableObject(assistant, async (_, { storage }) => {
		const log = new EventLog(storage.sql);
		for (let id = 1; id < EVENT_LIMIT; id++) {
			log.add(batch(id).id);
		}
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const start = vi.fn(() => {
			started.resolve();
			return gate.promise;
		});
		const first = log.accept(batch(50), start);
		await started.promise;
		const next = log.accept(batch(51), start);
		gate.resolve();
		expect(await Promise.all([first, next])).toEqual([202, 429]);
		expect(start).toHaveBeenCalledExactlyOnceWith(batch(50));
	});
});

it("propagates a failed start to duplicates and allows a retry", async () => {
	const assistant = await getAgentByName(exports.Assistant, "event-failure");
	await runInDurableObject(assistant, async (_, { storage }) => {
		const log = new EventLog(storage.sql);
		const gate = Promise.withResolvers<void>();
		const first = log.accept(batch(1), () => gate.promise);
		const retry = log.accept({ ...batch(1), mode: "task" }, async () => {});
		gate.reject(new Error("start failed"));
		const results = await Promise.allSettled([first, retry]);
		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(await log.accept(batch(1), async () => {})).toBe(202);
		for (let id = 2; id < EVENT_LIMIT; id++) {
			log.add(batch(id).id);
		}
		await expect(
			log.accept(batch(50), async () => {
				throw new Error("failed");
			}),
		).rejects.toThrow();
		expect(await log.accept(batch(51), async () => {})).toBe(202);
	});
});

it("retries a notification after queue insertion without switching modes or sending twice", async () => {
	const sent = fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "event-queued");
	await runInDurableObject(assistant, async (agent, { storage }) => {
		const tell = agent.tell.bind(agent);
		const queued = vi.spyOn(agent, "tell").mockImplementationOnce(async (message) => {
			await tell(message);
			throw new Error("lost acknowledgement");
		});
		try {
			await expect(agent.enqueueOwnerEvent(batch(1))).rejects.toThrow("lost acknowledgement");
		} finally {
			queued.mockRestore();
		}
		expect(await agent.enqueueOwnerEvent({ ...batch(1), mode: "task" })).toBe(409);
		expect(await agent.enqueueOwnerEvent(batch(1))).toBe(202);
		expect(await agent.enqueueOwnerEvent(batch(1))).toBe(200);
		expect(storage.sql.exec("SELECT key FROM deliveries WHERE kind = 'event'").toArray()).toEqual([
			{ key: "event:batch-1" },
		]);
	});
	await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
	expect(sent[0]).toContain("Event: completed");
	expect(model.prompts).toHaveLength(0);
});

it("releases an interrupted reservation at exactly 24 hours", async () => {
	const name = "event-reservation-expiry";
	const assistant = await getAgentByName(exports.Assistant, name);
	const now = Date.now();
	await runInDurableObject(assistant, async (_, { storage }) => {
		const log = new EventLog(storage.sql);
		const started = Promise.withResolvers<void>();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			void log.accept(batch(50), () => {
				started.resolve();
				return new Promise<void>(() => {});
			});
			await started.promise;
		} finally {
			clock.mockRestore();
		}
		await storage.sync();
	});
	await abortAllDurableObjects();
	await runInDurableObject(
		await getAgentByName(exports.Assistant, name),
		async (_, { storage }) => {
			const log = new EventLog(storage.sql);
			const expires = now + 86_400_000;
			for (let id = 1; id < EVENT_LIMIT; id++) {
				log.add(batch(id).id, expires - 1);
			}
			const start = vi.fn(async () => {});
			const clock = vi.spyOn(Date, "now").mockReturnValue(expires - 1);
			try {
				expect(await log.accept(batch(51), start)).toBe(429);
				clock.mockReturnValue(expires);
				expect(await log.accept(batch(51), start)).toBe(202);
				expect(await log.accept(batch(52), start)).toBe(429);
				expect(start).toHaveBeenCalledExactlyOnceWith(batch(51));
			} finally {
				clock.mockRestore();
			}
		},
	);
});

it("retries an interrupted task in its reserved slot without starting another turn", async () => {
	const sent = fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "event-interrupted");
	const event = { ...batch(50), mode: "task" as const };
	await runInDurableObject(assistant, async (agent, { storage }) => {
		const log = new EventLog(storage.sql);
		for (let id = 1; id < EVENT_LIMIT; id++) {
			log.add(batch(id).id);
		}
		const started = Promise.withResolvers<void>();
		void log.accept(event, async ({ id, text }) => {
			await agent.startTurn(`event:${id}`, text);
			started.resolve();
			await new Promise<void>(() => {});
		});
		await started.promise;
	});
	await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
	await runInDurableObject(assistant, (_, { storage }) => storage.sync());
	await abortAllDurableObjects();
	const restarted = await getAgentByName(exports.Assistant, "event-interrupted");
	expect(await restarted.enqueueOwnerEvent(batch(51))).toBe(429);
	expect(await restarted.enqueueOwnerEvent(batch(50))).toBe(409);
	expect(await restarted.enqueueOwnerEvent(event)).toBe(202);
	expect(await restarted.enqueueOwnerEvent(batch(50))).toBe(200);
	expect(await restarted.size()).toMatchObject({ turns: 0 });
	expect(model.prompts).toHaveLength(1);
	expect(sent).toHaveLength(1);
});

it("expires receipts after 24 hours", async () => {
	const assistant = await getAgentByName(exports.Assistant, "event-expiry");
	await runInDurableObject(assistant, async (_, { storage }) => {
		const log = new EventLog(storage.sql);
		log.add(batch(1).id, Date.now() - 86_400_000);
		log.add(batch(2).id, Date.now() - 86_340_000);
		const start = vi.fn(async () => {});
		expect(await log.accept(batch(1), start)).toBe(202);
		expect(await log.accept(batch(2), start)).toBe(200);
		expect(start).toHaveBeenCalledExactlyOnceWith(batch(1));
	});
});

it("caps distinct events while still acknowledging accepted IDs", async () => {
	fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "event-capacity");
	for (let id = 0; id < EVENT_LIMIT; id++) {
		expect(await assistant.enqueueOwnerEvent(batch(id))).toBe(202);
	}
	expect(await assistant.enqueueOwnerEvent(batch(EVENT_LIMIT))).toBe(429);
	expect(await assistant.enqueueOwnerEvent(batch(0))).toBe(200);
});

it("tells the owner when a task uses all its steps without an answer", async () => {
	const sent = fakeTelegram();
	for (let step = 0; step < 30; step++) {
		model.toolCalls.push({ toolName: "list_reminders", input: {} });
	}
	await submit(JSON.stringify({ id: "endless", text: "Look around", mode: "task" }));
	await vi.waitFor(() => expect(sent.join()).toContain("without an answer"), { timeout: 10_000 });
	expect(sent).toHaveLength(1);
});
