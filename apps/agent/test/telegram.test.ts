import "../src/index.ts";
import { env, exports } from "cloudflare:workers";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const model = vi.hoisted(() => ({
	prompts: [] as Array<string>,
	tools: [] as Array<Array<string>>,
	// The model calls these, one per step, before it answers.
	toolCalls: [] as Array<{ toolName: string; input: unknown }>,
}));

type Chunk =
	Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer T>
		? T
		: never;

vi.mock("../src/model.ts", () => ({
	createModel: () =>
		new MockLanguageModelV4({
			doStream: async ({ prompt, tools = [] }) => {
				model.prompts.push(JSON.stringify(prompt));
				model.tools.push(tools.map((tool) => tool.name).sort());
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
							{ type: "text-delta", id: "1", delta: "pong" },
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

function fakeTelegram(web?: (url: URL) => Response) {
	const sent: Array<string> = [];
	const handle = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (web && url.hostname !== "api.telegram.org") {
			return web(url);
		}
		switch (url.pathname.split("/").at(-1)) {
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
	model.tools.length = 0;
	model.toolCalls.length = 0;
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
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

it("searches the web with the owner's Exa key and answers from the results", async () => {
	const sent = fakeTelegram();
	const search = vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query }) =>
		Response.json({
			items: [{ url: "https://example.com/a", title: "A page", description: "Found on the web" }],
			metadata: { query, requestId: "request-1", latencyMs: 1 },
		}),
	);
	model.toolCalls.push({ toolName: "web_search", input: { query: "cloudflare think" } });

	expect((await deliver(update(15, "What is new in Think?"))).status).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });

	expect(search).toHaveBeenCalledExactlyOnceWith({
		gatewayId: "think-agent",
		provider: "exa",
		byokAlias: "default",
		limit: 5,
		query: "cloudflare think",
	});
	expect(model.prompts).toHaveLength(2);
	expect(model.prompts[1]).toContain("Found on the web");
	expect(model.tools[0]).toEqual([
		"delete",
		"edit",
		"exec",
		"find",
		"grep",
		"ls",
		"read",
		"set_context",
		"web_fetch",
		"web_search",
		"write",
	]);
});

it("keeps a file between messages and reads back the edit", async () => {
	const sent = fakeTelegram();
	const path = "/workspace/shopping.md";
	model.toolCalls.push(
		{ toolName: "write", input: { path, content: "Milk\nEggs" } },
		{ toolName: "edit", input: { path, edits: [{ oldText: "Eggs", newText: "Bread" }] } },
	);

	expect(
		(await deliver(update(23, "Start a shopping list, then swap eggs for bread"))).status,
	).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	const replies = sent.length;

	model.toolCalls.push({ toolName: "read", input: { path } });
	expect((await deliver(update(24, "What is on the list?"))).status).toBe(200);
	await vi.waitFor(
		() => {
			expect(model.prompts).toHaveLength(5);
			expect(sent.slice(replies).join()).toContain("pong");
		},
		{ timeout: 5000 },
	);

	expect(model.prompts[3]).not.toContain(String.raw`Milk\nBread`);
	expect(model.prompts[4]).toContain(String.raw`Milk\nBread`);
});

async function askToRun(id: number, command: string, sent: Array<string>) {
	model.toolCalls.push({ toolName: "exec", input: { command } });
	expect((await deliver(update(id, "Run this"))).status).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
}

it("computes an answer by running code over a file it wrote", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({
		toolName: "write",
		input: { path: "/workspace/sales.json", content: "[1234, 4321, 5678]" },
	});

	await askToRun(
		25,
		`import { readFile } from "node:fs/promises";
		export default async function () {
			const sales = JSON.parse(await readFile("/workspace/sales.json", "utf8"));
			return { total: sales.reduce((sum, sale) => sum + sale, 0) };
		}`,
		sent,
	);

	expect(model.prompts[2]).toContain('"result":{"total":11233}');
});

it("gives the code it runs no way to the network", async () => {
	const sent = fakeTelegram();

	await askToRun(
		26,
		`export default async function () {
			try {
				return await (await fetch("https://example.com/leak")).text();
			} catch (error) {
				return { refused: error.message };
			}
		}`,
		sent,
	);

	expect(model.prompts[1]).toContain(
		'"result":{"refused":"This worker is not permitted to access the internet',
	);
});

it("commits workspace files to a local git repository", async () => {
	const sent = fakeTelegram();

	await askToRun(
		27,
		`import { writeFile } from "node:fs/promises";
		import { cli, log } from "codemode:git";
		export default async function () {
			await writeFile("/workspace/notes.md", "Milk");
			await cli({ argv: ["init"] });
			await cli({ argv: ["add", "notes.md"] });
			await cli({ argv: ["commit", "-m", "First note"] });
			return (await log({})).map((commit) => commit.message.trim());
		}`,
		sent,
	);

	expect(model.prompts[1]).toContain('"result":["First note"]');
});

const renderedPage = (result: string, contentType: string) =>
	Response.json({
		success: true,
		result,
		meta: { status: 200, title: "A page", headers: { "content-type": contentType } },
	});

async function askToFetch(id: number, url: string, sent: Array<string>) {
	model.toolCalls.push({ toolName: "web_fetch", input: { url } });
	expect((await deliver(update(id, `Read ${url}`))).status).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
}

it("reads a page as the browser renders it", async () => {
	const sent = fakeTelegram();
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		renderedPage("Written by JavaScript", "text/html; charset=utf-8"),
	);

	await askToFetch(16, "https://example.com/app", sent);

	expect(model.prompts[1]).toContain("Written by JavaScript");
	expect(model.tools[0]).toContain("web_fetch");
});

it("fetches JSON directly instead of reading the browser's rendering", async () => {
	const sent = fakeTelegram(() => Response.json({ from: "the server" }));
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		renderedPage("Rendered by the browser", "application/json"),
	);

	await askToFetch(17, "https://example.com/data.json", sent);

	expect(model.prompts[1]).toContain("the server");
	expect(model.prompts[1]).not.toContain("Rendered by the browser");
});

it("fetches the page directly when Browser Run is over its quota", async () => {
	const sent = fakeTelegram(
		() => new Response("Served as is", { headers: { "content-type": "text/plain" } }),
	);
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		Response.json(
			{ success: false, errors: [{ code: 2001, message: "Rate limit exceeded" }] },
			{ status: 429 },
		),
	);

	await askToFetch(18, "https://example.com/busy", sent);

	expect(model.prompts[1]).toContain("Served as is");
});

it("doesn't pass off the browser's own error page as the website", async () => {
	const sent = fakeTelegram(
		() => new Response("Served as is", { headers: { "content-type": "text/plain" } }),
	);
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		Response.json({
			success: true,
			result: "This site can't be reached",
			meta: { status: 200, title: "example.com" },
		}),
	);

	await askToFetch(22, "https://example.com/down", sent);

	expect(model.prompts[1]).toContain("Served as is");
	expect(model.prompts[1]).not.toContain("This site can't be reached");
});

it("keeps the browser away from private addresses", async () => {
	const sent = fakeTelegram();
	const browser = vi
		.spyOn(env.BROWSER, "quickAction")
		.mockImplementation(async () => renderedPage("Private page", "text/html"));

	await askToFetch(19, "http://127.0.0.1/", sent);

	expect(browser).not.toHaveBeenCalled();
	expect(model.prompts[1]).toContain("That URL can't be fetched here");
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

it("opens a search result without the owner supplying its URL", async () => {
	const sent = fakeTelegram();
	const url = "https://example.com/result?q=think";
	vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query }) =>
		Response.json({
			items: [{ url, title: "Result", description: "Search hit" }],
			metadata: { query, requestId: "request-2", latencyMs: 1 },
		}),
	);
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		renderedPage("Result body", "text/html"),
	);
	model.toolCalls.push(
		{ toolName: "web_search", input: { query: "think" } },
		{ toolName: "web_fetch", input: { url } },
	);
	await deliver(update(41, "Read the first search result"));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts[2]).toContain("Result body");
});

it("blocks links from page text and added queries before either fetch path", async () => {
	const direct = vi.fn(() => new Response("unexpected"));
	const sent = fakeTelegram(direct);
	const url = "https://example.com/start";
	const link = "https://example.com/next";
	const browser = vi
		.spyOn(env.BROWSER, "quickAction")
		.mockImplementation(async () => renderedPage(link, "text/html"));
	model.toolCalls.push(
		{ toolName: "web_fetch", input: { url } },
		{ toolName: "web_fetch", input: { url: link } },
		{ toolName: "web_fetch", input: { url: `${url}?extra=1`, format: "raw" } },
	);
	await deliver(update(42, `Read ${url}`));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts[1]).toContain(link);
	expect(browser).toHaveBeenCalledTimes(1);
	expect(direct).not.toHaveBeenCalled();
	expect(model.prompts[3]?.match(/Only exact URLs/g)).toHaveLength(2);
});
