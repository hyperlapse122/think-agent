import { env, exports } from "cloudflare:workers";
import { routeModel } from "@h82/models";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { z } from "zod";
import { meterCalls } from "../src/runs.ts";
import type { AuxiliaryPurpose, Meter } from "../src/runs.ts";

type ToolCall = { toolName: string; input: unknown };

export const model = {
	// When interrupted turns can replay, choose the response by prompt instead of call order.
	respond: undefined as
		| ((prompt: string) => ToolCall | { calls: Array<ToolCall> } | string | undefined)
		| undefined,
	answer: "pong" as string | Array<string>,
	prompts: [] as Array<string>,
	backgroundAnswer: "background result",
	backgroundInput: 1 as number | undefined,
	backgroundOutput: 1 as number | undefined,
	backgroundHold: undefined as Promise<void> | undefined,
	backgroundError: undefined as Error | undefined,
	background: [] as Array<{ prompt: string; tools: number; maxOutputTokens?: number }>,
	tools: [] as Array<Array<string>>,
	// The model calls these, one per step, before it answers.
	toolCalls: [] as Array<ToolCall>,
	// A test sets this to keep model calls running, or only those whose prompt it names.
	hold: undefined as Promise<void> | ((prompt: string) => Promise<void> | undefined) | undefined,
	// Input tokens that each call reports.
	inputTokens: 1,
	truncate: undefined as ((prompt: string) => boolean) | undefined,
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

export function createModel(
	_env: Env,
	meter: Meter,
	_selection?: unknown,
	purpose?: AuxiliaryPurpose,
) {
	return routeModel(fakeModel(), { meter: meterCalls(meter, purpose) });
}

function fakeModel() {
	return new MockLanguageModelV4({
		doGenerate: async ({ prompt, tools, maxOutputTokens }) => {
			model.background.push({
				prompt: JSON.stringify(prompt),
				tools: tools?.length ?? 0,
				maxOutputTokens,
			});
			await model.backgroundHold;
			if (model.backgroundError) {
				throw model.backgroundError;
			}
			return {
				content: [{ type: "text", text: model.backgroundAnswer }],
				finishReason: { unified: "stop", raw: "end_turn" },
				usage: {
					inputTokens: {
						total: model.backgroundInput,
						noCache: model.backgroundInput,
						cacheRead: 0,
						cacheWrite: 0,
					},
					outputTokens: {
						total: model.backgroundOutput,
						text: model.backgroundOutput,
						reasoning: 0,
					},
				},
				warnings: [],
			};
		},
		doStream: async ({ prompt, tools = [] }) => {
			const serialized = JSON.stringify(prompt);
			model.prompts.push(serialized);
			model.tools.push(tools.map((tool) => tool.name).sort());
			await (typeof model.hold === "function" ? model.hold(serialized) : model.hold);
			const response = model.respond?.(serialized) ?? model.toolCalls.shift() ?? model.answer;
			const answer = typeof response === "string" ? [response] : response;
			const content: Array<Chunk> = !Array.isArray(answer)
				? ("calls" in answer ? answer.calls : [answer]).map((call): Chunk => ({
						type: "tool-call",
						toolCallId: crypto.randomUUID(),
						toolName: call.toolName,
						input: JSON.stringify(call.input),
					}))
				: [
						{ type: "text-start", id: "1" },
						...answer.map((delta): Chunk => ({ type: "text-delta", id: "1", delta })),
						{ type: "text-end", id: "1" },
					];
			return {
				stream: simulateReadableStream<Chunk>({
					chunks: [
						{ type: "stream-start", warnings: [] },
						...content,
						{
							type: "finish",
							finishReason: !Array.isArray(answer)
								? { unified: "tool-calls", raw: "tool_use" }
								: model.truncate?.(serialized)
									? { unified: "length", raw: "max_tokens" }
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
	drafts: Array<string> = [],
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
			case "sendRichMessageDraft":
			case "sendMessageDraft":
				drafts.push(await request.text());
				return ok(true);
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

export function deliver(body: unknown, secret = "test-secret", origin = "https://agent.test") {
	return exports.default.fetch(`${origin}/messengers/telegram/webhook`, {
		method: "POST",
		headers: { "x-telegram-bot-api-secret-token": secret },
		body: JSON.stringify(body),
	});
}

/** Sends the owner's message and waits for the answer. */
export async function ask(id: number, text: string, sent: Array<string>, expected = "pong") {
	const before = sent.length;
	expect((await deliver(update(id, text))).status).toBe(200);
	await vi.waitFor(() => expect(sent.slice(before).join()).toContain(expected), {
		timeout: 10_000,
	});
}

/** An interrupted reply can still arrive after a restart. Give this turn its own answer. */
export async function askAfterRestart(id: number, text: string, sent: Array<string>) {
	const answer = model.answer;
	model.answer = `pong ${id}.`;
	try {
		await ask(id, text, sent, model.answer);
	} finally {
		model.answer = answer;
	}
}

/** Sends a command of the owner and returns the reply. */
export async function command(text: string, origin?: string) {
	const response = await deliver(update(commandId++, text), "test-secret", origin);
	return (await response.json<{ text: string }>()).text;
}
let commandId = 100_000;

export function exactSchedule(input: unknown) {
	return `Schedule:\n${JSON.stringify(input)}`;
}

/** Has the model call a tool in a turn, and returns what the tool gave back. */
export async function toolResult(toolName: string, input: unknown, sent: Array<string>) {
	model.toolCalls.push({ toolName, input });
	await askAfterRestart(
		commandId++,
		toolName === "schedule_reminder" ? exactSchedule(input) : "Use the tool",
		sent,
	);
	const messages = promptSchema.parse(JSON.parse(model.prompts.at(-1) ?? "[]"));
	return JSON.stringify(messages.findLast(({ role }) => role === "tool")?.content);
}
const promptSchema = z.array(z.looseObject({ role: z.string(), content: z.json() }));

/** Answers a request to an MCP server over streamable HTTP, with a result for each method. */
export async function mcpResponse(
	request: Request,
	capabilities: object,
	answer: (
		method: string,
		params: { name: string; uri: string; arguments: unknown },
	) => object | undefined,
) {
	if (request.method !== "POST") {
		return new Response(null, { status: 405 });
	}
	const { id, method, params } = await request.json<{
		id?: number;
		method: string;
		params: { name: string; uri: string; protocolVersion: string; arguments: unknown };
	}>();
	if (id === undefined) {
		return new Response(null, { status: 202 });
	}
	const result =
		method === "initialize"
			? {
					protocolVersion: params.protocolVersion,
					capabilities,
					serverInfo: { name: "shop", version: "1" },
				}
			: answer(method, params);
	return Response.json(
		result === undefined
			? { jsonrpc: "2.0", id, error: { code: -32_601, message: "Method not found" } }
			: { jsonrpc: "2.0", id, result },
	);
}

export function resetFakes() {
	beforeEach(() => {
		model.prompts.length = 0;
		model.answer = "pong";
		model.background.length = 0;
		model.backgroundAnswer = "background result";
		model.backgroundInput = 1;
		model.backgroundOutput = 1;
		model.backgroundHold = undefined;
		model.backgroundError = undefined;
		model.tools.length = 0;
		model.toolCalls.length = 0;
		model.respond = undefined;
		model.hold = undefined;
		model.inputTokens = 1;
		model.truncate = undefined;
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});
}
