import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { ModelSelection } from "../src/model-settings.ts";
import { Runs } from "../src/runs.ts";
import type { AuxiliaryPurpose, Meter } from "../src/runs.ts";
import type { Reply } from "../src/telegram.ts";
import { Monitors, quietUntil } from "../src/monitors.ts";
import { UrlGrants } from "../src/web.ts";
import { deliver, fakeTelegram, model, resetFakes, spyOnGateway, update } from "./harness.ts";

const selected = vi.hoisted(() => new Array<{ id?: string; provider?: string }>());
vi.mock("../src/model.ts", async () => {
	const { createModel } = await import("./harness.ts");
	return {
		createModel: (
			env: Env,
			meter: Meter,
			selection?: ModelSelection,
			purpose?: AuxiliaryPurpose,
		) => {
			const fake = createModel(env, meter, selection, purpose);
			return {
				...fake,
				doStream(options: Parameters<typeof fake.doStream>[0]) {
					selected.push({ id: selection?.primary, provider: selection?.provider });
					return fake.doStream(options);
				},
			};
		},
	};
});

resetFakes();
const assistant = () => getAgentByName(exports.Assistant, "main");
// A monitor of an earlier test would start turns whose answers reach a later one.
beforeEach(async () => {
	selected.length = 0;
	const agent = await assistant();
	await vi.waitFor(async () => expect((await agent.size()).turns).toBe(0), { timeout: 10_000 });
	await runInDurableObject(agent, (_, { storage }) => {
		storage.sql.exec("DELETE FROM monitors");
	});
});

const url = "https://example.com/prices";

function page(read: () => string, status = 200) {
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		Response.json({
			success: true,
			result: read(),
			meta: { status, headers: { "content-type": "text/html" } },
		}),
	);
}

const far = (price: number) => `${"Unchanged line.\n".repeat(600)}Price: ${price}`;

/** Runs the check as the scheduler does. */
async function tick(occurrence = crypto.randomUUID()) {
	const agent = await assistant();
	return runInDurableObject(agent, async (instance) => {
		const tasks = Object.entries(instance.getScheduledTasks());
		for (const [taskId, task] of tasks) {
			await task.handler?.({
				taskId,
				scheduledFor: 0,
				scheduledForDate: new Date(0),
				occurrenceKey: occurrence,
				idempotencyKey: occurrence,
				schedule: task.schedule,
				scheduleKind: "interval",
			});
		}
		return tasks.length;
	});
}

async function monitorTool(id: number, request: unknown, sent: Array<string>) {
	// A late reply from another turn must not advance the scheduler.
	const reply = `monitor reply ${id}`;
	const before = model.prompts.length;
	model.answer = reply;
	model.toolCalls.push({ toolName: "monitor", input: { request } });
	expect((await deliver(update(id, `Watch ${url}`))).status).toBe(200);
	await vi.waitFor(
		() => {
			expect(model.prompts.length).toBeGreaterThanOrEqual(before + 2);
			expect(sent.join()).toContain(reply);
		},
		{ timeout: 10_000 },
	);
	return model.prompts.at(-1) ?? "";
}

it("starts one turn for a change and none for an unchanged page", async () => {
	const sent = fakeTelegram();
	let price = "Price: 10";
	page(() => price);
	const created = await monitorTool(
		901,
		{ operation: "create", url, instruction: "Tell me the new price", everyMinutes: 60 },
		sent,
	);
	const id = /"id":"([0-9a-f]{8})"/u.exec(created)?.[1];
	expect(id).toBeTruthy();
	const calls = model.prompts.length;
	expect(await tick()).toBe(1);
	expect(model.prompts).toHaveLength(calls);

	price = "Price: 8";
	model.answer = "The price fell to 8";
	await tick();
	await tick();
	await vi.waitFor(() => expect(sent.join()).toContain("The price fell to 8"), { timeout: 8000 });
	expect(model.prompts).toHaveLength(calls + 1);
	expect(model.prompts.at(-1)).toContain("Price: 10");
	expect(sent.filter((body) => body.includes("The price fell to 8"))).toHaveLength(1);

	price = "Price: 8 ";
	model.answer = "NO_UPDATE";
	const messages = sent.length;
	await tick();
	await vi.waitFor(() => expect(model.prompts).toHaveLength(calls + 2), { timeout: 8000 });
	await scheduler.wait(500);
	expect(sent).toHaveLength(messages);

	await monitorTool(902, { operation: "pause", id }, sent);
	expect(await tick()).toBe(0);
	await monitorTool(903, { operation: "resume", id }, sent);
	page(() => {
		throw new Error("down");
	});
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (!request.url.startsWith("https://api.telegram.org/")) {
			throw new Error("down");
		}
		sent.push(await request.text());
		return Response.json({ ok: true, result: { message_id: 1 } });
	});
	for (let attempt = 0; attempt < 4; attempt++) {
		await tick();
	}
	await vi.waitFor(() => expect(sent.join()).toContain("could not read"), { timeout: 5000 });
	expect(sent.filter((body) => body.includes("could not read"))).toHaveLength(1);
});

it("shows a change far down the page, and reports each outage", async () => {
	const sent = fakeTelegram();
	page(() => far(10));
	const request = { operation: "create", url, instruction: "Tell me", everyMinutes: 60 };
	await monitorTool(905, request, sent);
	page(() => far(8));
	model.answer = "NO_UPDATE";
	await tick();
	await vi.waitFor(() => expect(model.prompts.at(-1)).toContain("Price: 8"), { timeout: 8000 });
	expect(model.prompts.at(-1)).toContain("Price: 10");

	const reports = () => sent.filter((body) => body.includes("could not read")).length;
	const before = reports();
	for (const outage of [1, 2]) {
		page(() => "Down for maintenance", 503);
		for (let attempt = 0; attempt < 3; attempt++) {
			await tick();
		}
		await vi.waitFor(() => expect(reports()).toBeGreaterThanOrEqual(before + outage), {
			timeout: 5000,
		});
		page(() => far(8));
		await tick();
	}
});

it("watches only a URL that the owner or a search gave", async () => {
	const sent = fakeTelegram();
	const answer = await monitorTool(
		904,
		{
			operation: "create",
			url: "https://example.com/injected",
			instruction: "x",
			everyMinutes: 60,
		},
		sent,
	);
	expect(answer).toContain("Only exact URLs");
});

it.each([
	// 23:00 in New York is inside 22:00-07:00.
	["2027-01-11T04:00:00Z", "2027-01-11T12:00:00Z"],
	["2027-01-11T15:00:00Z", undefined],
	// Summer time starts at 02:00 on March 14, so the night is an hour shorter.
	["2027-03-14T04:00:00Z", "2027-03-14T11:00:00Z"],
	["2027-11-07T04:00:00Z", "2027-11-07T12:00:00Z"],
])("ends quiet hours at the local time (%s)", (now, end) => {
	const until = quietUntil("22:00-07:00", "America/New_York", Date.parse(now));
	expect(until && new Date(until).toISOString()).toBe(end?.replace("Z", ".000Z"));
});

it("follows a calendar, and ignores the time stamp of each download", async () => {
	let title = "Dentist";
	let downloads = 0;
	const event = (name: string) =>
		`BEGIN:VEVENT\r\nUID:${name}\r\nDTSTAMP:20261223T0000${10 + downloads}Z\r\nDTSTART:20270105T090000Z\r\nSUMMARY:${name}\r\nEND:VEVENT\r\n`;
	const sent = fakeTelegram(() => {
		downloads++;
		const events = [...Array.from({ length: 900 }, (_, index) => `Old ${index}`), title].map(event);
		return new Response(`BEGIN:VCALENDAR\r\n${events.join("")}END:VCALENDAR\r\n`, {
			headers: { "content-type": "text/calendar; charset=utf-8" },
		});
	});
	vi.spyOn(env.BROWSER, "quickAction").mockRejectedValue(new Error("Not a page"));
	const created = await monitorTool(
		931,
		{ operation: "create", url, instruction: "Tell me about new events", everyMinutes: 60 },
		sent,
	);
	const id = /"id":"([0-9a-f]{8})"/u.exec(created)?.[1];
	const calls = model.prompts.length;
	await tick();
	expect(downloads).toBeGreaterThan(1);
	expect(model.prompts).toHaveLength(calls);
	title = "Dentist moved";
	model.answer = "The dentist moved";
	await tick();
	await vi.waitFor(() => expect(sent.join()).toContain("The dentist moved"), { timeout: 8000 });
	expect(model.prompts.at(-1)).toContain("SUMMARY:Dentist moved");
	await monitorTool(932, { operation: "delete", id }, sent);
});

it("lets a named monitor turn list watches but refuses every change before fetching", async () => {
	const sent = fakeTelegram();
	await deliver(update(9901, "/new prices"));
	let price = "10";
	const read = vi.fn(() => price);
	page(read);
	const create = { operation: "create", url, instruction: "Tell me", everyMinutes: 60 };
	const created = await monitorTool(9902, create, sent);
	const id = /"id":"([0-9a-f]{8})"/u.exec(created)?.[1];
	expect(id).toBeTruthy();
	await deliver(update(9903, "/resume main"));
	price = "11";
	model.answer = "Checked prices";
	for (const request of [
		create,
		{ operation: "pause", id },
		{ operation: "resume", id },
		{ operation: "delete", id },
		{ operation: "list" },
	]) {
		model.toolCalls.push({ toolName: "monitor", input: { request } });
	}
	await tick();
	await vi.waitFor(() => expect(sent.join()).toContain("[prices] Checked prices"), {
		timeout: 10_000,
	});
	const prompt = model.prompts.at(-1) ?? "";
	expect(prompt.match(/Only a turn started by the owner can change monitors/gu)).toHaveLength(4);
	const messages: Array<unknown> = JSON.parse(prompt);
	const listed = JSON.stringify(messages.at(-1));
	expect(listed).toContain(`"id":"${id}"`);
	expect(listed).toContain('"paused":false');
	expect(read).toHaveBeenCalledTimes(2);
});

it("uses the monitor choice for changed content and keeps it through tools and a settings change", async () => {
	const sent = fakeTelegram();
	const first = "claude-monitor-first";
	const next = "@cf/test/monitor-next";
	spyOnGateway().mockImplementation(async () =>
		Response.json({ data: [{ id: first, display_name: first }], has_more: false }),
	);
	const workers = vi.spyOn(env.AI, "models").mockResolvedValue([
		{
			name: next,
			task: { id: "1", name: "Text Generation", description: "" },
			id: next,
			description: "",
			source: 1,
			tags: [],
			properties: [{ property_id: "function_calling", value: "true" }],
		},
	]);
	let price = "Price: 20";
	page(() => price);
	const origin = "https://agent.test";
	const input = async (command: string) =>
		(await assistant()).ownerInput(command, origin, crypto.randomUUID());
	const press = async (label: string) => {
		const reply: Reply | undefined = await input("/model monitor");
		const button =
			typeof reply === "object" && reply.buttons.flat().find(({ text }) => text.includes(label));
		expect(button).toBeTruthy();
		if (button) {
			return (await assistant()).menuPress(button.callback_data, origin);
		}
	};
	const create = { operation: "create", url, instruction: "Tell me the price", everyMinutes: 60 };

	await input("/resume main");
	await press(first);
	const main = await monitorTool(9910, create, sent);
	const id = /"id":"([0-9a-f]{8})"/u.exec(main)?.[1];
	expect(id).toBeTruthy();
	expect(selected.splice(0).map(({ id }) => id)).toEqual([
		env.ASSISTANT_MODEL,
		env.ASSISTANT_MODEL,
	]);
	expect(await tick()).toBe(1);
	expect(selected).toHaveLength(0);

	price = "Price: 21";
	model.toolCalls.push({ toolName: "monitor", input: { request: { operation: "list" } } });
	model.answer = "Monitored in main";
	const { promise, resolve } = Promise.withResolvers<void>();
	model.hold = promise;
	try {
		await tick();
		await vi.waitFor(() => expect(selected.map(({ id }) => id)).toEqual([first]));
		await press(next);
	} finally {
		model.hold = undefined;
		resolve();
	}
	await vi.waitFor(() => expect(sent.join()).toContain("Monitored in main"), { timeout: 8000 });
	expect(selected.splice(0).map(({ id }) => id)).toEqual([first, first]);
	expect(model.prompts.at(-1)).toContain(`"id":"${id}"`);
	expect(await input("/status")).toEqual(expect.stringContaining("monitor · mock-model-id"));

	model.answer = "Scheduled report";
	await (await assistant()).startTurn("schedule:monitor-model-test", "Write the scheduled report");
	await vi.waitFor(() => expect(sent.join()).toContain("Scheduled report"), { timeout: 8000 });
	expect(selected.splice(0)).toEqual([{ id: env.ASSISTANT_MODEL, provider: undefined }]);

	const { webSocket } = await exports.default.fetch(`${origin}/owner/chat`, {
		headers: { upgrade: "websocket", authorization: "Bearer client-secret" },
	});
	if (!webSocket) {
		throw new Error("No owner chat socket");
	}
	const frames: Array<string> = [];
	webSocket.accept();
	webSocket.addEventListener("message", ({ data }) => {
		frames.push(String(data));
	});
	model.answer = "Client answer";
	try {
		webSocket.send(
			JSON.stringify({
				type: "cf_agent_use_chat_request",
				id: "monitor:fake:1",
				init: {
					method: "POST",
					body: JSON.stringify({
						metadata: { origin: "monitor" },
						messages: [
							{
								id: "monitor:fake:1:input",
								role: "user",
								metadata: { origin: "monitor" },
								parts: [{ type: "text", text: "Monitor fake saw a change." }],
							},
						],
					}),
				},
			}),
		);
		await vi.waitFor(() => expect(frames.join()).toContain("Client answer"), { timeout: 8000 });
		expect(selected.splice(0)).toEqual([{ id: env.ASSISTANT_MODEL, provider: undefined }]);
	} finally {
		webSocket.close();
	}

	await runInDurableObject(await assistant(), (_, { storage }) => {
		storage.sql.exec("DELETE FROM monitors");
	});
	await input("/new monitor-model-check");
	await monitorTool(9912, create, sent);
	await input("/resume main");
	selected.length = 0;
	price = "Price: 22";
	model.answer = "Monitored in named chat";
	const interrupted = Promise.withResolvers<void>();
	model.hold = interrupted.promise;
	try {
		await tick();
		await vi.waitFor(() => expect(selected).toEqual([{ id: next, provider: "workers-ai" }]));
		await press(first);
		await abortAllDurableObjects();
	} finally {
		model.hold = undefined;
		interrupted.resolve();
	}
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining(`Monitor: ${first}`),
	});
	await vi.waitFor(
		() => expect(sent.join()).toContain("[monitor-model-check] Monitored in named chat"),
		{ timeout: 15_000 },
	);
	expect(selected.splice(0)).toEqual([
		{ id: next, provider: "workers-ai" },
		{ id: next, provider: "workers-ai" },
	]);

	await press(next);
	workers.mockResolvedValue([]);
	await abortAllDurableObjects();
	price = "Price: 23";
	model.answer = "Monitored while unavailable";
	await tick();
	await vi.waitFor(() => expect(sent.join()).toContain("Monitored while unavailable"), {
		timeout: 8000,
	});
	expect(selected.splice(0)).toEqual([{ id: env.ASSISTANT_MODEL, provider: undefined }]);
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining(`Monitor: ${next} (unavailable, using the conversation model)`),
	});

	const refusal = "monitor-budget-fixture";
	await runInDurableObject(await assistant(), async (_, { storage }) => {
		const runs = new Runs(storage, { run: 0, day: 0 }, env.MODEL_PRICES, env.OWNER_TIME_ZONE);
		runs.start(refusal, "other");
		await runs.meter(refusal).settle(0, {
			model: next,
			input: Number(env.DAILY_TOKEN_BUDGET),
			cached: 0,
			output: 0,
		});
	});
	try {
		price = "Price: 24";
		await tick();
		await vi.waitFor(() => expect(sent.join()).toContain("I stopped a monitor run."));
		expect(selected).toHaveLength(0);
	} finally {
		await runInDurableObject(await assistant(), (_, { storage }) => {
			storage.sql.exec("DELETE FROM runs WHERE id = ?", refusal);
		});
	}
}, 45_000);

it("shows private monitor history across restart and repeated observations", async () => {
	const sent = fakeTelegram();
	const read = vi.fn(() => "Private page text");
	page(read);
	const id = "11111111";
	await runInDurableObject(await assistant(), (_, { storage }) => {
		storage.sql.exec(
			`INSERT INTO monitors (id, conversation, url, instruction, minutes)
			VALUES (?, 'main', ?, 'Private instruction', 60)`,
			id,
			url,
		);
	});
	const command = `/monitors ${id}`;
	expect(await tick("initial")).toBe(1);
	expect(await tick("same-observation")).toBe(1);
	await abortAllDurableObjects();
	page(read);
	expect(await tick("same-observation")).toBe(1);
	const before = model.prompts.length;
	const reads = read.mock.calls.length;
	const reply = await (await deliver(update(9991, command))).json<{ text: string }>();
	expect(reply.text.split("\n")).toEqual([
		`Monitor ${id} · checks (UTC)`,
		expect.stringMatching(/^\d{4}-.*Z · Page unchanged$/u),
		expect.stringMatching(/^\d{4}-.*Z · Baseline saved$/u),
	]);
	expect(reply.text).not.toMatch(/Private|https:\/\//u);
	const replies = sent.length;
	expect(await (await deliver(update(9992, command, 42, "group"))).text()).toBe("");
	expect(await (await deliver(update(9993, command, 43))).text()).toBe("");
	expect((await deliver(update(9994, command), "wrong-secret")).status).toBe(401);
	expect(sent).toHaveLength(replies);
	expect(model.prompts).toHaveLength(before);
	expect(read).toHaveBeenCalledTimes(reads);
});

it("caps and expires history per monitor and keeps an existing baseline through setup", async () => {
	await runInDurableObject(await assistant(), async (_, { storage }) => {
		const { sql } = storage;
		const monitors = new Monitors(storage, {
			grants: new UrlGrants(sql),
			read: async () => "Legacy content",
			run: vi.fn(),
			alert: vi.fn(),
			reschedule: vi.fn(),
		});
		const add = (id: string) =>
			sql.exec(
				"INSERT INTO monitors (id, conversation, url, instruction, minutes) VALUES (?, 'main', ?, 'Watch', 60)",
				id,
				url,
			);
		const id = "11111111";
		const other = "22222222";
		add(id);
		await monitors.check(id);
		const baseline = monitors.list()[0];
		sql.exec("DROP TABLE monitor_history");
		sql.exec("ALTER TABLE monitors DROP COLUMN history_generation");
		monitors.setUp();
		expect(monitors.list()[0]).toEqual(baseline);
		expect(monitors.historyCommand(`/monitors ${id}`)).toContain("no recorded checks");

		add(other);
		await monitors.check(other);
		for (let n = 0; n < 33; n++) {
			await monitors.check(id);
		}
		const report = (monitor: string) => monitors.historyCommand(`/monitors ${monitor}`);
		expect(report(id).match(/Page unchanged/gu)).toHaveLength(30);
		expect(report(other)).toContain("Baseline saved");
		expect(report(other)).not.toContain("Page unchanged");
		sql.exec("UPDATE monitor_history SET observed_at = 0 WHERE monitor_id = ?", id);
		expect(report(id)).toContain("no recorded checks");
		expect(report(other)).toContain("Baseline saved");
		expect(sql.exec("SELECT 1 FROM monitor_history WHERE monitor_id = ?", id).toArray()).toEqual(
			[],
		);
	});
});

it("keeps dispatch uncertainty through a retry and does not revive history after deletion", async () => {
	await runInDurableObject(await assistant(), async (_, { storage }) => {
		const { sql } = storage;
		const id = "33333333";
		const add = (generation: string) =>
			sql.exec(
				`INSERT INTO monitors (id, conversation, url, instruction, minutes, history_generation)
				VALUES (?, 'main', ?, 'Private instruction', 60, ?)`,
				id,
				url,
				generation,
			);
		add("original");
		const read = vi.fn(async () => "Private page text");
		const run = vi.fn(async () => {});
		const monitors = new Monitors(storage, {
			grants: new UrlGrants(sql),
			read,
			run,
			alert: vi.fn(),
			reschedule: vi.fn(),
		});
		const report = () => monitors.historyCommand(`/monitors ${id}`);
		read.mockRejectedValueOnce(new Error("Private read error"));
		await monitors.check(id);
		await monitors.check(id);
		read.mockResolvedValue("Updated private page text");
		run.mockRejectedValueOnce(new Error("Private dispatch error"));
		await expect(monitors.check(id, "change")).rejects.toThrow("Private dispatch error");
		expect(report()).toContain("Page changed · turn submission unconfirmed");
		await monitors.check(id, "change");
		expect(report()).toContain("Page changed · turn submitted");
		expect(report()).toContain("Page read failed");
		expect(report().split("\n")).toHaveLength(4);
		expect(report()).not.toMatch(/Private|https:\/\//u);
		expect(run.mock.calls[0]).toEqual(run.mock.calls[1]);

		const dispatch = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		run.mockImplementationOnce(() => {
			started.resolve();
			return dispatch.promise;
		});
		read.mockResolvedValueOnce("Another change");
		const checking = monitors.check(id);
		await started.promise;
		const slowRead = Promise.withResolvers<string>();
		read.mockReturnValueOnce(slowRead.promise);
		const overlapping = monitors.check(id);
		sql.exec("DELETE FROM monitors WHERE id = ?", id);
		expect(sql.exec("SELECT 1 FROM monitor_history WHERE monitor_id = ?", id).toArray()).toEqual(
			[],
		);
		add("replacement");
		dispatch.resolve();
		slowRead.resolve("Updated private page text");
		await Promise.all([checking, overlapping]);
		expect(report()).toContain("no recorded checks");
	});
});
