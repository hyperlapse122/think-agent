import { env, exports } from "cloudflare:workers";
import { routeModel } from "@h82/models";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { meterCalls } from "../src/runs.ts";
import type { Meter } from "../src/runs.ts";

export const model = {
	answer: "pong",
	prompts: [] as Array<string>,
	background: [] as Array<{ prompt: string; tools: number; maxOutputTokens?: number }>,
	tools: [] as Array<Array<string>>,
	// The model calls these, one per step, before it answers.
	toolCalls: [] as Array<{ toolName: string; input: unknown }>,
	// A test sets this to keep model calls running, or only those whose prompt it names.
	hold: undefined as Promise<void> | ((prompt: string) => Promise<void> | undefined) | undefined,
	// Input tokens that each call reports.
	inputTokens: 1,
};

type Chunk =
	Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer T>
		? T
		: never;

function hasFetch(binding: object): binding is Pick<Fetcher, "fetch"> {
	return "fetch" in binding;
}

/** Requests to a provider's own API go through the AI binding's `fetch`, which its type leaves out. */
export function spyOnGateway() {
	const binding: object = env.AI;
	if (!hasFetch(binding)) {
		throw new Error("The AI binding has no fetch");
	}
	return vi.spyOn(binding, "fetch");
}

export function createModel(_env: Env, meter: Meter) {
	return routeModel(fakeModel(), { meter: meterCalls(meter) });
}

function fakeModel() {
	return new MockLanguageModelV4({
		doGenerate: async ({ prompt, tools, maxOutputTokens }) => {
			model.background.push({
				prompt: JSON.stringify(prompt),
				tools: tools?.length ?? 0,
				maxOutputTokens,
			});
			return {
				content: [{ type: "text", text: "background result" }],
				finishReason: { unified: "stop", raw: "end_turn" },
				usage: {
					inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
					outputTokens: { total: 1, text: 1, reasoning: 0 },
				},
				warnings: [],
			};
		},
		doStream: async ({ prompt, tools = [] }) => {
			model.prompts.push(JSON.stringify(prompt));
			model.tools.push(tools.map((tool) => tool.name).sort());
			await (typeof model.hold === "function" ? model.hold(JSON.stringify(prompt)) : model.hold);
			const call = model.toolCalls.shift();
			const content: Array<Chunk> = call
				? [
						{
							type: "tool-call",
							toolCallId: crypto.randomUUID(),
							toolName: call.toolName,
							input: JSON.stringify(call.input),
						},
					]
				: [
						{ type: "text-start", id: "1" },
						{ type: "text-delta", id: "1", delta: model.answer },
						{ type: "text-end", id: "1" },
					];
			return {
				stream: simulateReadableStream<Chunk>({
					chunks: [
						{ type: "stream-start", warnings: [] },
						...content,
						{
							type: "finish",
							finishReason: call
								? { unified: "tool-calls", raw: "tool_use" }
								: { unified: "stop", raw: "end_turn" },
							usage: {
								inputTokens: {
									total: model.inputTokens,
									noCache: model.inputTokens,
									cacheRead: 0,
									cacheWrite: 0,
								},
								outputTokens: { total: 1, text: 1, reasoning: 0 },
							},
						},
					],
				}),
			};
		},
	});
}

export function update(id: number, text: string, from = 42, chatType = "private") {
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

export function fakeTelegram(
	web?: (url: URL, request: Request) => Response | Promise<Response>,
	replyAck?: Promise<void>,
) {
	const sent: Array<string> = [];
	const handle = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (web && url.hostname !== "api.telegram.org") {
			return web(url, request);
		}
		switch (url.pathname.split("/").at(-1)) {
			case "getMe":
				return ok({ id: 1, is_bot: true, first_name: "Bot", username: "think_agent" });
			case "sendChatAction":
				return ok(true);
			default:
				sent.push(await request.text());
				if (replyAck && sent.at(-1)?.includes("pong")) {
					await replyAck;
				}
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

export function deliver(body: unknown, secret = "test-secret") {
	return exports.default.fetch("https://agent.test/messengers/telegram/webhook", {
		method: "POST",
		headers: { "x-telegram-bot-api-secret-token": secret },
		body: JSON.stringify(body),
	});
}

/** Sends the owner's message and waits for the answer. */
export async function ask(id: number, text: string, sent: Array<string>) {
	const before = sent.length;
	expect((await deliver(update(id, text))).status).toBe(200);
	await vi.waitFor(() => expect(sent.slice(before).join()).toContain("pong"), { timeout: 10_000 });
}

export function resetFakes() {
	beforeEach(() => {
		model.prompts.length = 0;
		model.answer = "pong";
		model.background.length = 0;
		model.tools.length = 0;
		model.toolCalls.length = 0;
		model.hold = undefined;
		model.inputTokens = 1;
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});
}
