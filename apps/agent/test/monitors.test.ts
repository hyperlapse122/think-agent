import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { quietUntil } from "../src/monitors.ts";
import { deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();
// A monitor of an earlier test would start turns whose answers reach a later one.
beforeEach(async () => {
	const assistant = await getAgentByName(exports.Assistant, "main");
	await vi.waitFor(async () => expect((await assistant.size()).turns).toBe(0), { timeout: 10_000 });
	await runInDurableObject(assistant, (_, { storage }) => {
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
async function tick() {
	const assistant = await getAgentByName(exports.Assistant, "main");
	return runInDurableObject(assistant, async (instance) => {
		const tasks = Object.entries(instance.getScheduledTasks());
		for (const [taskId, task] of tasks) {
			await task.handler?.({
				taskId,
				scheduledFor: 0,
				scheduledForDate: new Date(0),
				occurrenceKey: "",
				idempotencyKey: "",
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
