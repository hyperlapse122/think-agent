import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Conversation } from "../src/conversation.ts";
import {
	ask,
	command,
	deliver,
	fakeTelegram,
	model,
	resetFakes,
	toolResult,
	update,
} from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const url = "https://example.org/policy";
const searchCall = { toolName: "web_search", input: { query: "policy" } };
const fetchCall = { toolName: "web_fetch", input: { url } };

function startDelegate(...tasks: Array<string | { task: string; tools: Array<string> }>) {
	return {
		toolName: "delegate",
		input: { request: { operation: "start", goal: "Test policy", tasks } },
	};
}

function offeredToDelegate(task: string) {
	const index = model.prompts.findIndex(
		(prompt) => prompt.includes("You do one task") && prompt.includes(task),
	);
	return model.tools[index] ?? [];
}

function mockWeb() {
	const direct = vi.fn(() => new Response("unexpected direct fetch"));
	const sent = fakeTelegram(direct);
	const search = vi
		.spyOn(env.AI, "websearch")
		.mockImplementation(async ({ query }) =>
			Response.json({ items: [], metadata: { query, requestId: "test", latencyMs: 1 } }),
		);
	const browser = vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		Response.json({
			success: true,
			result: "mock page",
			meta: { status: 200, headers: { "content-type": "text/html" } },
		}),
	);
	return { sent, search, browser, direct };
}

function offered(marker: string) {
	const index = model.prompts.findIndex((prompt) => latestUserMessage(prompt).includes(marker));
	return model.tools[index] ?? [];
}

function latestUserMessage(prompt: string) {
	const messages: Array<{ role: string; content: unknown }> = JSON.parse(prompt);
	const recent = messages.at(-1);
	return recent?.role === "user" ? JSON.stringify(recent.content) : "";
}

let nextSettingMessage = 200_000;
async function owner(text: string, id = ++nextSettingMessage) {
	const response = await deliver(update(id, text));
	return (await response.json<{ text: string }>()).text;
}

it("accepts only direct private owner text and keeps each setting across restart and replay", async () => {
	fakeTelegram();
	const text = "/web_tools disable chat";
	for (const [sender, chat, secret, status] of [
		[99, "private", "test-secret", 200],
		[42, "group", "test-secret", 200],
		[42, "private", "wrong", 401],
	] as const) {
		const response = await deliver(update(100, text, sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	const forwarded = update(101, text);
	expect(
		await (
			await deliver({
				...forwarded,
				message: { ...forwarded.message, forward_origin: { type: "hidden_user" } },
			})
		).text(),
	).toContain("Type /web_tools in your private chat.");
	expect(await command("/web_tools")).toContain("chat — default");
	const disabledAt = nextSettingMessage + 1;
	expect(await owner(text)).toContain("chat — disabled");
	expect(await owner(text, disabledAt)).toContain("already handled");
	expect(await owner("/web_tools disable report")).toContain("report — disabled");
	await abortAllDurableObjects();
	expect(await command("/web_tools")).toContain(
		"chat — disabled\nreport — disabled\ndelegate — default",
	);
	expect(await owner("/web_tools restore chat")).toContain("chat — default");
	expect(await owner(text, disabledAt)).toContain("already handled");
	expect(await command("/web_tools")).toContain("chat — default\nreport — disabled");
	expect(await command("/help")).toContain("/web_tools");
	expect(model.prompts).toEqual([]);
});

it("hides and blocks both tools in main and named chats and in Code Mode", async () => {
	const { sent, search, browser, direct } = mockWeb();
	await owner("/web_tools disable chat");
	model.toolCalls.push(searchCall, fetchCall);
	await ask(110, `Main denied ${url}`, sent);
	expect(offered("Main denied")).not.toContain("web_search");
	expect(offered("Main denied")).not.toContain("web_fetch");

	await command("/new policy");
	model.toolCalls.push(searchCall, fetchCall);
	await ask(111, `Named denied ${url}`, sent);
	expect(offered("Named denied")).not.toContain("web_search");
	expect(offered("Named denied")).not.toContain("web_fetch");
	const script = await toolResult(
		"codemode",
		{
			code: 'return await api("web_search", "web_fetch");',
		},
		sent,
	);
	expect(script).not.toContain("tools.web_search(args");
	expect(script).not.toContain("tools.web_fetch(args");
	const denied = await toolResult(
		"codemode",
		{
			code: `try { return await tools.web_fetch({url: "${url}"}); } catch (error) { return error.message; }`,
		},
		sent,
	);
	expect(denied).toContain("tools.web_fetch does not exist");
	await expect(
		runInDurableObject(await main(), (agent) =>
			agent.callSharedTool({
				id: "stale-named-call",
				conversation: "policy",
				run: "messenger:stale",
				name: "web_fetch",
				input: { url },
			}),
		),
	).rejects.toThrow("disabled");
	expect(search).not.toHaveBeenCalled();
	expect(browser).not.toHaveBeenCalled();
	expect(direct).not.toHaveBeenCalled();

	await owner("/web_tools restore chat");
	model.toolCalls.push(searchCall, fetchCall);
	await ask(112, `Restored named ${url}`, sent);
	expect(search).toHaveBeenCalledTimes(1);
	expect(browser).toHaveBeenCalledTimes(1);
	expect(direct).not.toHaveBeenCalled();
});

it("blocks a call from a model step that saw the tool before the owner disabled it", async () => {
	const { sent, browser, search, direct } = mockWeb();
	await command("/resume main");
	await owner("/web_tools restore chat");
	const hold = Promise.withResolvers<void>();
	model.hold = (prompt) => (prompt.includes("Hold web dispatch") ? hold.promise : undefined);
	model.toolCalls.push(fetchCall, searchCall);
	await deliver(update(200, `Hold web dispatch ${url}`));
	try {
		await vi.waitFor(() => expect(offered("Hold web dispatch")).toContain("web_fetch"));
		expect(await owner("/web_tools disable chat")).toContain("chat — disabled");
	} finally {
		hold.resolve();
	}
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 10_000 });
	expect(browser).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(direct).not.toHaveBeenCalled();
});

it("applies report policy to reports while leaving interactive and event turns independent", async () => {
	const { sent, search, browser, direct } = mockWeb();
	await command("/resume main");
	await owner("/web_tools restore chat");
	await owner("/web_tools disable report");
	const assistant = await main();
	model.toolCalls.push(searchCall, fetchCall);
	await assistant.startTurn("schedule:policy:1", "Disabled report", { origin: "schedule" });
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 10_000 });
	expect(offered("Disabled report")).not.toContain("web_search");
	expect(offered("Disabled report")).not.toContain("web_fetch");
	expect(search).not.toHaveBeenCalled();
	expect(browser).not.toHaveBeenCalled();
	expect(direct).not.toHaveBeenCalled();

	await ask(301, "Independent chat", sent);
	expect(offered("Independent chat")).toContain("web_search");
	await owner("/web_tools disable chat");
	model.answer = "Policy event complete";
	await assistant.startTurn("event:policy", "/web_tools restore chat");
	await vi.waitFor(() => expect(sent.join()).toContain("Policy event complete"));
	await vi.waitFor(() => expect(offered("/web_tools restore chat")).toContain("web_search"));
	expect(await command("/web_tools")).toContain("chat — disabled");
	await owner("/web_tools restore report");
	model.answer = "Restored report complete";
	model.toolCalls.push(searchCall);
	await assistant.startTurn("schedule:policy:2", "Restored report", { origin: "schedule" });
	await vi.waitFor(() => expect(sent.join()).toContain("Restored report complete"));
	expect(offered("Restored report")).toContain("web_search");
	expect(search).toHaveBeenCalledTimes(1);
});

it("filters delegate discovery and execution while preserving explicit tool scopes", async () => {
	const { sent, search, browser, direct } = mockWeb();
	await owner("/web_tools disable delegate");
	const seen = new Set<string>();
	model.respond = (prompt) => {
		const request = latestUserMessage(prompt);
		if (request.includes("Combine these results")) {
			return request.includes("Restored child")
				? "Restored delegate finished."
				: "Disabled delegate finished.";
		}
		if (prompt.includes("You do one task")) {
			const task = prompt.includes("Disabled child") ? "disabled" : "restored";
			if (!seen.has(task)) {
				seen.add(task);
				return task === "disabled" ? { calls: [searchCall, fetchCall] } : fetchCall;
			}
			return "Child finished.";
		}
	};
	model.toolCalls.push(startDelegate(`Disabled child ${url}`));
	await ask(400, `Start disabled delegate ${url}`, sent, "Disabled delegate finished.");
	expect(offeredToDelegate("Disabled child")).not.toContain("web_search");
	expect(offeredToDelegate("Disabled child")).not.toContain("web_fetch");
	expect(search).not.toHaveBeenCalled();
	expect(browser).not.toHaveBeenCalled();
	expect(direct).not.toHaveBeenCalled();

	await owner("/web_tools restore delegate");
	model.toolCalls.push(startDelegate({ task: `Restored child ${url}`, tools: ["web_fetch"] }));
	await ask(401, `Start restored delegate ${url}`, sent, "Restored delegate finished.");
	expect(offeredToDelegate("Restored child")).toEqual(["web_fetch"]);
	expect(browser).toHaveBeenCalledTimes(1);
	expect(search).not.toHaveBeenCalled();
});

it("uses chat policy when a client supplies a background-looking request ID", async () => {
	const { search, browser, direct } = mockWeb();
	await owner("/web_tools disable chat");
	await owner("/web_tools restore report");
	const response = await exports.default.fetch("https://agent.test/owner/chat", {
		headers: { upgrade: "websocket", authorization: "Bearer client-secret" },
	});
	const socket = response.webSocket;
	if (!socket) {
		throw new Error("Missing owner client socket");
	}
	socket.accept();
	const frames: Array<unknown> = [];
	socket.addEventListener("message", ({ data }) => {
		frames.push(data);
	});
	try {
		const id = "schedule:client-id:1";
		model.toolCalls.push(searchCall, fetchCall);
		socket.send(
			JSON.stringify({
				type: "cf_agent_use_chat_request",
				id,
				init: {
					method: "POST",
					body: JSON.stringify({
						messages: [
							{
								id: "policy-client-1",
								role: "user",
								parts: [
									{
										type: "text",
										text: "Client policy check",
									},
								],
							},
						],
					}),
				},
			}),
		);
		await vi.waitFor(
			() => {
				expect(frames.join()).toContain("pong");
				expect(frames.join()).toMatch(/"id":"schedule:client-id:1","body":"","done":true/u);
			},
			{ timeout: 10_000 },
		);
		expect(offered("Client policy check")).toContain("codemode");
		expect(offered("Client policy check")).not.toContain("web_search");
		expect(offered("Client policy check")).not.toContain("web_fetch");
		expect(search).not.toHaveBeenCalled();
		expect(browser).not.toHaveBeenCalled();
		expect(direct).not.toHaveBeenCalled();
	} finally {
		socket.close();
	}
});

it("keeps report restrictions through a named conversation and an approval continuation", async () => {
	const { sent, browser, search, direct } = mockWeb();
	await owner("/web_tools restore chat");
	await owner("/web_tools disable report");
	await command("/new policy-reports");
	model.toolCalls.push({
		toolName: "browser_open",
		input: { purpose: "Review report form", domains: ["forms.example.org"] },
	});
	await runInDurableObject(await main(), async (agent) => {
		const named = await agent.dynamicAgents.get(Conversation, "policy-reports");
		await named.startTurn("schedule:policy-approval:1", "Named report with approval", {
			origin: "schedule",
		});
	});
	await vi.waitFor(() => expect(sent.join()).toContain("Approval needed: Use a browser"));
	expect(offered("Named report with approval")).toContain("browser_open");
	expect(offered("Named report with approval"), "offered before decision").not.toContain(
		"web_fetch",
	);
	expect(offered("Named report with approval")).not.toContain("web_search");

	const approval = (await command("/approvals")).split(" ")[0];
	const before = model.tools.length;
	model.answer = "Named report continued";
	model.toolCalls.push(searchCall, fetchCall);
	expect(await command(`/approvals reject ${approval}`)).toBe("Rejected.");
	await vi.waitFor(() => expect(sent.join()).toContain("Named report continued"), {
		timeout: 8000,
	});
	expect(model.tools[before]).toContain("codemode");
	const steps = model.prompts
		.map((prompt, index) => ({ prompt, index }))
		.filter(({ prompt, index }) => index >= before && prompt.includes("Named report with approval"))
		.map(({ index }) => model.tools[index]);
	expect(steps.length).toBeGreaterThan(0);
	for (const offered of steps) {
		expect(offered).toContain("codemode");
		expect(offered).not.toContain("web_fetch");
		expect(offered).not.toContain("web_search");
	}
	expect(search).not.toHaveBeenCalled();
	expect(browser).not.toHaveBeenCalled();
	expect(direct).not.toHaveBeenCalled();
});

it("denies an already advertised delegate call when the owner disables web before dispatch", async () => {
	const { sent, browser, search, direct } = mockWeb();
	await command("/resume main");
	await owner("/web_tools restore delegate");
	const hold = Promise.withResolvers<void>();
	model.hold = (prompt) =>
		prompt.includes("You do one task") && prompt.includes("Hold child fetch")
			? hold.promise
			: undefined;
	let called = false;
	model.respond = (prompt) => {
		if (latestUserMessage(prompt).includes("Combine these results")) {
			return "Held delegate finished";
		}
		if (prompt.includes("You do one task") && !called) {
			called = true;
			return fetchCall;
		}
	};
	model.toolCalls.push(startDelegate({ task: `Hold child fetch ${url}`, tools: ["web_fetch"] }));
	await deliver(update(402, `Start held delegate ${url}`));
	try {
		await vi.waitFor(() => expect(offeredToDelegate("Hold child fetch")).toEqual(["web_fetch"]), {
			timeout: 8000,
		});
		expect(await owner("/web_tools disable delegate")).toContain("delegate — disabled");
	} finally {
		hold.resolve();
	}
	await vi.waitFor(() => expect(sent.join()).toContain("Held delegate finished"), {
		timeout: 8000,
	});
	expect(search).not.toHaveBeenCalled();
	expect(browser).not.toHaveBeenCalled();
	expect(direct).not.toHaveBeenCalled();
});
