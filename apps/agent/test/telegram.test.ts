import "../src/index.ts";
import { exports } from "cloudflare:workers";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const model = vi.hoisted(() => ({ prompts: [] as Array<string> }));

vi.mock("../src/model.ts", () => ({
	createModel: () =>
		new MockLanguageModelV4({
			doStream: async ({ prompt }) => {
				model.prompts.push(JSON.stringify(prompt));
				return {
					stream: simulateReadableStream({
						chunks: [
							{ type: "stream-start", warnings: [] },
							{ type: "text-start", id: "1" },
							{ type: "text-delta", id: "1", delta: "pong" },
							{ type: "text-end", id: "1" },
							{
								type: "finish",
								finishReason: { unified: "stop", raw: "end_turn" },
								usage: {
									inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
									outputTokens: { total: 1, text: 1, reasoning: 0 },
								},
							},
						],
					}),
				};
			},
		}),
}));

function update(id: number, text: string, from = 42, chatType = "private") {
	const user = { id: from, is_bot: false, first_name: "User" };
	return {
		update_id: id,
		message: {
			message_id: id,
			date: 1_800_000_000,
			from: user,
			chat: { id: from, type: chatType, first_name: "User" },
			text,
		},
	};
}

const ok = (result: unknown) => Response.json({ ok: true, result });

function fakeTelegram() {
	const sent: Array<string> = [];
	const handle = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		switch (new URL(request.url).pathname.split("/").at(-1)) {
			case "getMe":
				return ok({ id: 1, is_bot: true, first_name: "Bot", username: "think_agent" });
			case "sendChatAction":
				return ok(true);
			default:
				sent.push(await request.text());
				return ok({
					message_id: 1000 + sent.length,
					date: 1_800_000_000,
					chat: { id: 42, type: "private" },
					text: "pong",
				});
		}
	};
	vi.stubGlobal("fetch", handle);
	return sent;
}

function deliver(body: unknown, secret = "test-secret") {
	return exports.default.fetch("https://agent.test/messengers/telegram/webhook", {
		method: "POST",
		headers: { "x-telegram-bot-api-secret-token": secret },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	model.prompts.length = 0;
});
afterEach(() => {
	vi.unstubAllGlobals();
});

it("answers the owner once, even when Telegram delivers the update twice", async () => {
	const sent = fakeTelegram();

	expect((await deliver(update(10, "ping"))).status).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect((await deliver(update(10, "ping"))).status).toBe(200);
	// Nothing signals that a message was ignored, so give a second answer time to start.
	await scheduler.wait(1500);

	expect(model.prompts).toHaveLength(1);
	expect(model.prompts[0]).toContain("ping");
});

it("acknowledges strangers and group chats without answering", async () => {
	const sent = fakeTelegram();

	expect((await deliver(update(20, "hi", 7))).status).toBe(200);
	expect((await deliver(update(21, "hi", 42, "group"))).status).toBe(200);
	await scheduler.wait(1500);

	expect(model.prompts).toHaveLength(0);
	expect(sent).toHaveLength(0);
});

it("rejects a request that poses as Telegram", async () => {
	fakeTelegram();

	expect((await deliver(update(30, "ping"), "guess")).status).toBe(401);
	expect((await deliver(update(30, "ping"), "")).status).toBe(401);
	expect(model.prompts).toHaveLength(0);
});

it("serves nothing but the webhook", async () => {
	const webhook = "https://agent.test/messengers/telegram/webhook";

	expect((await exports.default.fetch(webhook)).status).toBe(404);
	expect((await exports.default.fetch("https://agent.test/", { method: "POST" })).status).toBe(404);
	expect((await exports.default.fetch("https://agent.test/agents/assistant/main")).status).toBe(
		404,
	);
});
