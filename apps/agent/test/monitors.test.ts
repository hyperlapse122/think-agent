import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { quietUntil } from "../src/monitors.ts";
import { ask, fakeTelegram, model, resetFakes } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const url = "https://example.com/prices";

function page(read: () => string) {
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		Response.json({
			success: true,
			result: read(),
			meta: { status: 200, headers: { "content-type": "text/html" } },
		}),
	);
}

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
	model.toolCalls.push({ toolName: "monitor", input: { request } });
	await ask(id, `Watch ${url}`, sent);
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

	model.answer = "pong";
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
