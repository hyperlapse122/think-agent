import "../src/index.ts";
import type { Plan } from "@h82/plans";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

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
		"cancel_reminder",
		"codemode",
		"control_plan",
		"delete",
		"edit",
		"exec",
		"find",
		"grep",
		"list_reminders",
		"ls",
		"plan_status",
		"read",
		"replan",
		"schedule_reminder",
		"second_brain__brief",
		"second_brain__get",
		"second_brain__list_containers",
		"second_brain__recall",
		"second_brain__remember",
		"start_plan",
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

it("delivers a reminder from a real alarm, retrying a Telegram rejection", async () => {
	const sent = fakeTelegram();
	const telegram = globalThis.fetch;
	const attempts: Array<unknown> = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url.endsWith("/sendMessage")) {
			const body: unknown = await request.clone().json();
			if (JSON.stringify(body).includes("Take a break")) {
				attempts.push(body);
				if (attempts.length === 1) {
					return Response.json({ ok: false, error_code: 429 }, { status: 429 });
				}
			}
		}
		return telegram(request);
	});
	model.toolCalls.push({
		toolName: "schedule_reminder",
		input: {
			when: new Date(Date.now() + 4000).toISOString(),
			text: "Take a break",
			mode: "message",
		},
	});
	await ask(401, "Remind me to take a break", sent);
	await vi.waitFor(() => expect(sent.join()).toContain("Take a break"), { timeout: 10_000 });
	expect(attempts).toEqual([
		{ chat_id: "42", text: "Take a break" },
		{ chat_id: "42", text: "Take a break" },
	]);
	expect(model.prompts).toHaveLength(2);
});

it("lists a recurring reminder and cancels only that reminder", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push(
		{
			toolName: "schedule_reminder",
			input: { when: "0 0 * * *", text: "Daily check", mode: "message" },
		},
		{ toolName: "list_reminders", input: {} },
	);
	await ask(402, "Schedule a daily check and list reminders", sent);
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

it("suppresses a replay of a recurring occurrence after the Assistant restarts", async () => {
	const sent = fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "main");
	const reminder = { mode: "message", text: "Recurring delivery" } as const;
	const schedule = await runInDurableObject(assistant, async (instance) => {
		const created = await instance.schedule("0 0 * * *", "deliverReminder", reminder);
		await instance.deliverReminder(reminder, created);
		return created;
	});

	await abortAllDurableObjects();
	const restarted = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(restarted, async (instance) => {
		await instance.deliverReminder(reminder, schedule);
	});
	expect(sent.filter((body) => body.includes(reminder.text))).toHaveLength(1);
});

it("runs a paused plan after resume and recovers a reserved call after restart", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({
		toolName: "start_plan",
		input: { goal: "Compare notes", tasks: ["Draft A", "Draft B", "Draft C"] },
	});
	await ask(410, "Start my background plan", sent);

	const assistant = await getAgentByName(exports.Assistant, "main");
	const schedule = await runInDurableObject(assistant, async (instance, state) => {
		const job = (await instance.listSchedules()).find((item) => item.callback === "advancePlan");
		if (!job || typeof job.payload !== "string") {
			throw new Error("Plan schedule missing");
		}
		const tools = await instance.getTools();
		model.toolCalls.push({ toolName: "control_plan", input: { id: job.payload, action: "pause" } });
		expect(tools).toHaveProperty("replan");
		expect(state.storage.kv.get("active-background-plan")).toBe(job.payload);
		return { ...job, payload: job.payload };
	});
	await ask(411, "Pause the plan", sent);
	await runInDurableObject(assistant, async (instance) => {
		await instance.advancePlan(schedule.payload, schedule);
	});
	expect(model.background).toHaveLength(0);

	model.toolCalls.push({
		toolName: "control_plan",
		input: { id: schedule.payload, action: "resume" },
	});
	await ask(412, "Resume the plan", sent);
	await runInDurableObject(assistant, async (instance, state) => {
		await instance.advancePlan(schedule.payload, schedule);
		const key = `background-plan:${schedule.payload}`;
		const plan = state.storage.kv.get<Plan>(key);
		if (!plan || !plan.tasks[2]) {
			throw new Error("Plan checkpoint missing");
		}
		expect(plan.tasks.map((task) => task.status)).toEqual(["completed", "completed", "pending"]);
		plan.tasks[2].status = "running";
		plan.calls++;
		state.storage.kv.put(key, plan);
	});
	expect(model.background).toHaveLength(2);

	await abortAllDurableObjects();
	const restarted = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(restarted, async (instance, state) => {
		await instance.advancePlan(schedule.payload, schedule);
		await instance.advancePlan(schedule.payload, schedule);
		expect(await instance.getScheduleById(schedule.id)).toBeUndefined();
		const status = state.storage.kv.get<Plan>(`background-plan:${schedule.payload}`);
		expect(status).toMatchObject({ status: "completed", calls: 4 });
		expect(JSON.stringify(status)).toContain("background result");
	});
	expect(model.background).toHaveLength(3);
	expect(
		model.background.every(({ tools, maxOutputTokens }) => tools === 0 && maxOutputTokens === 1000),
	).toBe(true);
});

it("replaces unfinished work and cancels before a scheduled callback can launch it", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({
		toolName: "start_plan",
		input: { goal: "Draft options", tasks: ["Original task"] },
	});
	await ask(420, "Start my draft plan", sent);
	const assistant = await getAgentByName(exports.Assistant, "main");
	const schedule = await runInDurableObject(assistant, async (instance) => {
		const job = (await instance.listSchedules()).find((item) => item.callback === "advancePlan");
		if (!job || typeof job.payload !== "string") {
			throw new Error("Plan schedule missing");
		}
		return { ...job, payload: job.payload };
	});

	model.toolCalls.push(
		{ toolName: "replan", input: { id: schedule.payload, tasks: ["Replacement task"] } },
		{ toolName: "control_plan", input: { id: schedule.payload, action: "cancel" } },
	);
	await ask(421, "Replace the draft task, then cancel the plan", sent);
	expect(model.prompts.at(-1)).toContain("Replacement task");
	expect(model.prompts.at(-1)).toContain('"status":"cancelled","calls":0');
	await runInDurableObject(assistant, async (instance) => {
		await instance.advancePlan(schedule.payload, schedule);
		expect(await instance.getScheduleById(schedule.id)).toBeUndefined();
	});
	expect(model.background).toHaveLength(0);
});
