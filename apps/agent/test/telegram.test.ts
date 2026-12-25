import worker from "../src/index.ts";
import { getAgentByName } from "agents";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import {
	ask,
	command,
	deliver,
	exactSchedule,
	fakeTelegram,
	model,
	resetFakes,
	spyOnGateway,
	update,
} from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("previews private replies as drafts and posts the safe answer once", async () => {
	const drafts: Array<string> = [];
	const sent = fakeTelegram(undefined, undefined, drafts);
	model.answer = ["#", "62 pong !", "[image](https://example.com/x) <img>"];
	await ask(218, "preview", sent);
	expect(drafts.length).toBeGreaterThan(0);
	expect(sent).toHaveLength(1);
	for (const body of [drafts.at(-1), sent[0]]) {
		expect(body).toContain(
			JSON.stringify("\\#62 pong !\u200b[image](https://example.com/x) &lt;img>"),
		);
		expect(body).not.toContain("message_id");
	}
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

it("keeps an issue number that starts a line or list item from becoming a heading", async () => {
	const sent = fakeTelegram();
	model.answer = [
		"# Issues, pong",
		"```inline``` code",
		"#7 first",
		"- #62 (API), #64",
		"  1. [ ] #5",
		"> ##8",
		"```sh",
		"#!/bin/sh",
		"```",
		"#hashtag",
	].join("\n");
	await ask(119, "Which issues are open?", sent);
	const lines = [
		"# Issues, pong",
		"```inline``` code",
		String.raw`\#7 first`,
		String.raw`- \#62 (API), #64`,
		String.raw`  1. [ ] \#5`,
		String.raw`> \##8`,
		"```sh",
		"#!/bin/sh",
		"```",
		String.raw`\#hashtag`,
	];
	await vi.waitFor(() => expect(sent.at(-1)).toContain(JSON.stringify(lines.join("\n"))));
});

it("searches with the second provider when the first one fails", async () => {
	const sent = fakeTelegram();
	const providers: Array<string | undefined> = [];
	const environment: { WEB_SEARCH_FALLBACK: string } = env;
	environment.WEB_SEARCH_FALLBACK = "linkup";
	vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query, provider }) => {
		providers.push(provider);
		return provider === "exa"
			? new Response(null, { status: 503 })
			: Response.json({
					items: [{ url: "https://example.com/b", title: "B", description: "Found elsewhere" }],
					metadata: { query, requestId: "request-3", latencyMs: 1 },
				});
	});
	model.toolCalls.push({ toolName: "web_search", input: { query: "think" } });
	await ask(118, "Search again", sent);
	environment.WEB_SEARCH_FALLBACK = "";
	expect(providers).toEqual(["exa", "linkup"]);
	expect(model.prompts.at(-1)).toContain("Found elsewhere");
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
		"browser",
		"browser_open",
		"cancel_reminder",
		"checkpoint",
		"codemode",
		"delegate",
		"delete",
		"edit",
		"exec",
		"find",
		"grep",
		"list_reminders",
		"ls",
		"mcp",
		"mcp_ask",
		"memory_admin",
		"monitor",
		"propose_report",
		"read",
		"schedule_reminder",
		"search_context",
		"search_conversation",
		"second_brain__brief",
		"second_brain__get",
		"second_brain__list_containers",
		"second_brain__remember",
		"set_context",
		"skills",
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

it("never gives the model half of an emoji that the code it runs cut", async () => {
	const sent = fakeTelegram();
	const cut = `"party 🎉".slice(0, 7)`;

	await askToRun(28, `export default () => ({ [${cut}]: [${cut}] });`, sent);

	expect(model.prompts[1]).toContain('"result":{"party \uFFFD":["party \uFFFD"]}');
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
			{ success: false, errors: [{ code: 1_234_567_890, message: "Bearer synthetic-token" }] },
			{ status: 429 },
		),
	);

	const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
	await askToFetch(18, "https://example.com/busy", sent);
	expect(warnings).toHaveBeenCalledExactlyOnceWith("Browser Run failed", 429);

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

it("acknowledges denied messages and button presses without dispatching to the Assistant", async () => {
	const ctx = createExecutionContext();
	const accessExports = vi.fn(() => {
		throw new Error("Denied update attempted Assistant dispatch");
	});
	Object.defineProperty(ctx, "exports", { get: accessExports });
	const privateMessage = update(20, "/help").message;
	const cases = [
		{ message: { ...privateMessage, from: { id: 7 } }, ownerId: "42" },
		{ message: { ...privateMessage, from: undefined }, ownerId: "42" },
		{ message: { ...privateMessage, chat: { id: -1, type: "group" } }, ownerId: "42" },
		{ message: privateMessage, ownerId: "" },
	];
	for (const { message, ownerId } of cases) {
		const updates = [
			{ message },
			{ callback_query: { id: "deny", data: "menu:help", from: message.from, message } },
		];
		for (const update of updates) {
			const request = new Request<unknown, IncomingRequestCfProperties>(
				"https://agent.test/messengers/telegram/webhook",
				{
					method: "POST",
					headers: { "x-telegram-bot-api-secret-token": "test-secret" },
					body: JSON.stringify({ ...update, provider: "telegram", owner: "42" }),
				},
			);
			const response = await worker.fetch(request, { ...env, TELEGRAM_OWNER_ID: ownerId }, ctx);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("");
		}
	}
	expect(accessExports).not.toHaveBeenCalled();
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

it("delivers a reminder from a real alarm, retrying a Telegram rejection", async () => {
	const sent = fakeTelegram();
	const telegram = globalThis.fetch;
	const attempts: Array<unknown> = [];
	const times: Array<number> = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url.endsWith("/sendRichMessage")) {
			const body: unknown = await request.clone().json();
			if (JSON.stringify(body).includes("Take a break")) {
				attempts.push(body);
				times.push(Date.now());
				if (attempts.length === 1) {
					return Response.json(
						{ ok: false, error_code: 429, parameters: { retry_after: 3 } },
						{ status: 429 },
					);
				}
			}
		}
		return telegram(request);
	});
	const reminder = {
		when: new Date(Date.now() + 4000).toISOString(),
		text: "Take a break",
		mode: "message",
	};
	model.toolCalls.push({ toolName: "schedule_reminder", input: reminder });
	await ask(401, exactSchedule(reminder), sent);
	const id = /"id":"([^"]+)"/u.exec(model.prompts.at(-1) ?? "")?.[1];
	expect(id).toBeTruthy();
	await vi.waitFor(() => expect(attempts).toHaveLength(1), { timeout: 7000 });
	const pending = await command(`/status jobs ${id}`);
	expect(pending).toContain("one-shot");
	expect(pending).toContain("Delivery: pending");
	await vi.waitFor(() => expect(sent.join()).toContain("Take a break"), { timeout: 10_000 });
	const accepted = await command(`/status jobs ${id}`);
	expect(accepted).toContain("Execution: callback completed");
	expect(accepted).toContain("Delivery: accepted by Telegram");
	expect(accepted).not.toContain("Take a break");
	expect(times[1] - times[0]).toBeGreaterThanOrEqual(3000);
	expect(attempts).toEqual([
		{ chat_id: "42", rich_message: { markdown: "Take a break" } },
		{ chat_id: "42", rich_message: { markdown: "Take a break" } },
	]);
	expect(model.prompts).toHaveLength(2);
});

it("lists a recurring reminder and cancels only that reminder", async () => {
	const sent = fakeTelegram();
	const reminder = { when: "0 0 * * *", text: "Daily check", mode: "message" };
	model.toolCalls.push(
		{ toolName: "schedule_reminder", input: reminder },
		{ toolName: "list_reminders", input: {} },
	);
	await ask(402, exactSchedule(reminder), sent);
	expect(model.prompts[2]).toContain("Daily check");
	const id = model.prompts[2]?.match(/"id":"([^"]+)","nextRun":"[^"]+","cron":"0 0 \* \* \*"/)?.[1];
	expect(id).toBeTruthy();

	model.toolCalls.push(
		{ toolName: "cancel_reminder", input: { id } },
		{ toolName: "list_reminders", input: {} },
	);
	await ask(403, "Cancel that reminder and list what remains", sent);
	expect(model.prompts[5]).toContain('"cancelled":true');
	expect(model.prompts[5]).toContain(
		'"toolName":"list_reminders","output":{"type":"json","value":[]}',
	);
});

it("keeps identical reminders on different dates and deduplicates the same instant", async () => {
	const now = Date.now();
	const dates = [1, 2].map((day) => new Date(now + day * 86_400_000).toISOString());
	const assistant = await getAgentByName(exports.Assistant, "main");
	const sent = fakeTelegram();
	const reminders = [...dates, dates[0]].map((when) => ({
		when,
		text: "Same text",
		mode: "message",
	}));
	for (const input of reminders) {
		model.toolCalls.push({ toolName: "schedule_reminder", input });
	}
	await ask(4040, exactSchedule(reminders), sent);
	await runInDurableObject(assistant, async (instance) => {
		const jobs = (await instance.listSchedules()).filter(
			(job) => job.callback === "deliverReminder",
		);
		expect(jobs.map((job) => job.time).sort((a, b) => a - b)).toEqual(
			dates.map((date) => Math.floor(Date.parse(date) / 1000)),
		);
		for (const job of jobs) {
			await instance.cancelSchedule(job.id);
		}
	});
});

it("runs a scheduled report as a turn with tools and sends its result once", async () => {
	const sent = fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "main");
	model.answer = "Your day is planned";
	model.toolCalls.push({
		toolName: "write",
		input: { path: "/workspace/plan.md", content: "Gym" },
	});
	const reminder = { mode: "report", text: "Plan my day" } as const;
	const job = await runInDurableObject(assistant, async (instance) => {
		const created = await instance.schedule("0 0 * * *", "deliverReminder", reminder);
		model.toolCalls.push({ toolName: "cancel_reminder", input: { id: created.id } });
		await instance.deliverReminder(reminder, created);
		await instance.deliverReminder(reminder, created);
		return created;
	});
	expect(job.callback).toBe("deliverReminder");
	await vi.waitFor(() => expect(sent.join()).toContain("Your day is planned"), { timeout: 5000 });
	await scheduler.wait(500);
	expect(sent).toHaveLength(1);
	expect(model.prompts).toHaveLength(3);
	expect(model.prompts[0]).toContain("Plan my day");
	expect(model.prompts.at(-1)).toContain("Only a turn started by the owner can change reminders");
	await runInDurableObject(assistant, async (instance) => {
		expect(await instance.cancelSchedule(job.id)).toBe(true);
	});
	expect(model.tools[0]).toContain("web_search");
});

it("keeps /speak on the normal text route with owner media disabled", async () => {
	const sent = fakeTelegram();
	const ai = spyOnGateway();
	await deliver(update(111, "/speak hello"));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts[0]).toContain("/speak hello");
	expect(ai).not.toHaveBeenCalled();
});

it("reports only the release without invoking the assistant", async () => {
	const response = await exports.default.fetch("https://agent.test/healthz");
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA });
	expect(env.RELEASE_SHA).toBeTruthy();
	expect((await deliver(update(601, "ignored"), "wrong")).status).toBe(401);
	expect(model.prompts).toEqual([]);
});

it("allows an event to list an owner's recurring report but not cancel or add jobs", async () => {
	const sent = fakeTelegram();
	const report = { when: "every day at 12:45", text: "Daily summary", mode: "report" };
	model.toolCalls.push({ toolName: "schedule_reminder", input: report });
	await ask(9910, exactSchedule(report), sent);
	const id = /"id":"([^"]+)","schedule":"every day at 12:45"/u.exec(
		model.prompts.at(-1) ?? "",
	)?.[1];
	expect(id).toBeTruthy();
	model.toolCalls.push(
		{ toolName: "cancel_reminder", input: { id } },
		{ toolName: "schedule_reminder", input: { ...report, text: "Extra" } },
		{ toolName: "schedule_reminder", input: { ...report, when: "0 0 * * *", text: "Extra" } },
		{ toolName: "list_reminders", input: {} },
	);
	model.answer = "Checked jobs";
	await (await getAgentByName(exports.Assistant, "main")).startTurn("event:jobs", "Check jobs");
	await vi.waitFor(() => expect(sent.join()).toContain("Checked jobs"), { timeout: 10_000 });
	const prompt = model.prompts.at(-1) ?? "";
	const messages: Array<{ role: string; content: unknown }> = JSON.parse(prompt);
	const turn = messages.slice(messages.findLastIndex(({ role }) => role === "user"));
	const results = turn.filter(({ role }) => role === "tool");
	expect(results).toHaveLength(4);
	for (const result of results.slice(0, 3)) {
		expect(JSON.stringify(result.content)).toContain(
			"Only a turn started by the owner can change reminders",
		);
	}
	const listed = JSON.stringify(results.at(-1));
	expect(listed).toContain(`"id":"${id}"`);
	expect(listed).toContain(report.text);
	expect(listed).not.toContain("Extra");
	model.toolCalls.push({ toolName: "cancel_reminder", input: { id } });
	model.answer = "Cancelled";
	await ask(9911, "Cancel my daily summary", sent, "Cancelled");
	expect(model.prompts.at(-1)).toContain('"cancelled":true');
});
