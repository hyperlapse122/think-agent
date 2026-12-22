import "../src/index.ts";
import { exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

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

type Update = ReturnType<typeof update>;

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

const getUpdatesBody = z.object({ offset: z.number().optional() });
const ok = (result: unknown) => Response.json({ ok: true, result });

/** A Telegram Bot API that keeps updates until an offset confirms them. */
function fakeTelegram(pending: Array<Update>) {
	const sent: Array<string> = [];
	const offsets: Array<number | undefined> = [];
	const handle = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const method = new URL(request.url).pathname.split("/").at(-1);
		const text = await request.text();
		switch (method) {
			case "getUpdates": {
				const { offset } = getUpdatesBody.parse(JSON.parse(text));
				offsets.push(offset);
				const updates = pending.filter((item) => item.update_id >= (offset ?? 0));
				if (updates.length === 0) {
					await scheduler.wait(100);
				}
				return ok(updates);
			}
			case "getMe":
				return ok({ id: 1, is_bot: true, first_name: "Bot", username: "think_agent" });
			case "sendChatAction":
				return ok(true);
			default:
				sent.push(text);
				return ok({
					message_id: 1000 + sent.length,
					date: 1_800_000_000,
					chat: { id: 42, type: "private" },
					text: "pong",
				});
		}
	};
	vi.stubGlobal("fetch", handle);
	return { sent, offsets };
}

beforeEach(() => {
	model.prompts.length = 0;
});
afterEach(() => {
	vi.unstubAllGlobals();
});

it("answers the owner once, even when polled again", async () => {
	const telegram = fakeTelegram([update(10, "ping")]);
	const assistant = await getAgentByName(exports.Assistant, "owner");

	await assistant.pollTelegram(Date.now() + 2500);
	await vi.waitFor(() => expect(telegram.sent.join()).toContain("pong"), { timeout: 5000 });
	await assistant.pollTelegram(Date.now() + 1500);

	expect(model.prompts).toHaveLength(1);
	expect(model.prompts[0]).toContain("ping");
	expect(telegram.offsets.at(0)).toBeUndefined();
	expect(telegram.offsets.at(-1)).toBe(11);
});

it("drops strangers and group chats, and still confirms them", async () => {
	const telegram = fakeTelegram([update(20, "hi", 7), update(21, "hi", 42, "group")]);
	const assistant = await getAgentByName(exports.Assistant, "stranger");

	await assistant.pollTelegram(Date.now() + 2500);

	expect(telegram.offsets.at(-1)).toBe(22);
	expect(model.prompts).toHaveLength(0);
	expect(telegram.sent).toHaveLength(0);
});

it("rejects a request that poses as Telegram", async () => {
	fakeTelegram([]);
	const assistant = await getAgentByName(exports.Assistant, "forged");

	const response = await assistant.fetch("https://assistant/messengers/telegram/webhook", {
		method: "POST",
		headers: { "x-telegram-bot-api-secret-token": "guess" },
		body: JSON.stringify(update(30, "ping")),
	});

	expect(response.status).toBe(401);
	expect(model.prompts).toHaveLength(0);
});
