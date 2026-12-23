import "../src/index.ts";
import { getAgentByName } from "agents";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { eventWebhook, EVENT_LIMIT, EVENT_PATH } from "../src/events.ts";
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
