import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const requestId = (id: number) => `messenger:telegram:message:telegram:42:42:${id}`;

async function ledger() {
	return runInDurableObject(await main(), (_agent, { storage }) =>
		storage.sql
			.exec<{
				id: string;
				status: string;
				stop: string | null;
				tools: string;
				ended: number | null;
			}>("SELECT id, status, stop, tools, ended FROM runs ORDER BY started")
			.toArray(),
	);
}

async function row(id: number) {
	return (await ledger()).find((run) => run.id === requestId(id));
}

it("admits main and named turns before executing tools and counts only metadata on their own runs", async () => {
	const sent = fakeTelegram();
	const input = "sentinel query content";
	const output = "sentinel result content";
	const observed: Array<Awaited<ReturnType<typeof ledger>>> = [];
	const search = vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query }) => {
		observed.push(await ledger());
		return Response.json({
			items: [{ title: output, url: "https://example.com/result" }],
			metadata: { query, requestId: "test", latencyMs: 1 },
		});
	});

	model.toolCalls.push({ toolName: "web_search", input: { query: input } });
	await ask(501, "Search in main", sent);
	expect(await command("/new orchard")).toContain("orchard");
	model.toolCalls.push(
		{ toolName: "web_search", input: { query: input } },
		{ toolName: "ls", input: { path: "/" } },
	);
	model.answer = "Orchard answer";
	await ask(100_501, "Search in orchard", sent, model.answer);

	expect(search).toHaveBeenCalledTimes(2);
	expect(observed[0]?.find(({ id }) => id === requestId(501))).toMatchObject({
		status: "running",
		tools: "{}",
		ended: null,
	});
	expect(observed[1]?.find(({ id }) => id === requestId(100_501))).toMatchObject({
		status: "running",
		tools: "{}",
		ended: null,
	});
	expect(model.prompts.at(-1)).toContain(input);
	expect(model.prompts.at(-1)).toContain(output);
	await abortAllDurableObjects();
	expect(await row(501)).toMatchObject({
		status: "completed",
		tools: '{"web_search":1}',
		ended: expect.any(Number),
	});
	expect(await row(100_501)).toMatchObject({
		status: "completed",
		tools: '{"web_search":1,"ls":1}',
		ended: expect.any(Number),
	});
	const telemetry = JSON.stringify(await ledger());
	expect(telemetry).not.toContain(input);
	expect(telemetry).not.toContain(output);
	expect(await command("/status")).toContain("web_search×1");
	await command("/resume main");
});

it("refuses admission before inference and preserves the budget status", async () => {
	const sent = fakeTelegram();
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	await runInDurableObject(await main(), (_agent, { storage }) => {
		storage.sql.exec(
			`INSERT INTO runs (id, origin, day, started, input)
			 VALUES (?, 'chat', 'test', ?, ?)`,
			requestId(502),
			Date.now(),
			Number(env.RUN_TOKEN_BUDGET) + 1,
		);
	});
	model.toolCalls.push({ toolName: "web_search", input: { query: "orchards" } });
	expect((await deliver(update(502, "An over-budget request"))).status).toBe(200);
	await vi.waitFor(async () => {
		expect(await row(502)).toMatchObject({
			status: "budget",
			tools: "{}",
			stop: expect.stringContaining("reached its limit"),
			ended: expect.any(Number),
		});
		expect(sent.join()).toContain("I stopped a chat run");
	});
	expect(model.prompts).toEqual([]);
	expect(search).not.toHaveBeenCalled();
});

it("keeps counts for settled tools when the owner interrupts before the final response", async () => {
	fakeTelegram();
	vi.spyOn(env.AI, "websearch").mockImplementation(async () => Response.json({ items: [] }));
	const gate = Promise.withResolvers<void>();
	model.toolCalls.push({ toolName: "web_search", input: { query: "interrupt search marker" } });
	model.hold = (prompt) => (prompt.includes("interrupt search marker") ? gate.promise : undefined);
	try {
		expect((await deliver(update(503, "Search and summarize"))).status).toBe(200);
		await vi.waitFor(async () => {
			expect(model.prompts).toHaveLength(2);
			expect(await row(503)).toMatchObject({
				tools: '{"web_search":1}',
				status: "running",
				ended: null,
			});
		});
		expect(await command("/stop")).toBe("Stopped.");
	} finally {
		gate.resolve();
	}
	await vi.waitFor(async () => {
		expect(await row(503)).toMatchObject({
			status: "aborted",
			tools: '{"web_search":1}',
			ended: expect.any(Number),
		});
	});
});

it("records a provider failure after a settled tool separately from successful completion", async () => {
	fakeTelegram();
	vi.spyOn(env.AI, "websearch").mockImplementation(async () => Response.json({ items: [] }));
	model.toolCalls.push({
		toolName: "web_search",
		input: { query: "provider failure search marker" },
	});
	model.respond = (prompt) => {
		if (prompt.includes("provider failure search marker")) {
			throw new Error("Offline provider failed");
		}
	};
	expect((await deliver(update(504, "Search then answer"))).status).toBe(200);
	await vi.waitFor(async () => {
		expect(await row(504)).toMatchObject({
			status: "error",
			tools: '{"web_search":1}',
			ended: expect.any(Number),
		});
	});
	expect(await row(504)).toMatchObject({
		stop: expect.stringContaining("Offline provider failed"),
	});
});

it("settles the ledger when clearing an active conversation", async () => {
	fakeTelegram();
	const gate = Promise.withResolvers<void>();
	model.hold = gate.promise;
	try {
		expect((await deliver(update(505, "Keep this turn active"))).status).toBe(200);
		await vi.waitFor(async () => {
			expect(model.prompts).toHaveLength(1);
			expect(await row(505)).toMatchObject({ status: "running", ended: null });
		});
		await runInDurableObject(await main(), (agent) => agent.clearMessages());
	} finally {
		gate.resolve();
	}
	await vi.waitFor(async () => {
		expect(await row(505)).toMatchObject({ status: "aborted", ended: expect.any(Number) });
	});
});
