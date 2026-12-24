import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const estimate = (tokens: string) => `Retained history estimate: ${tokens} tokens`;
const measured = (tokens: string) => `Last reported model input: ${tokens}`;

it("only reports context in the authenticated owner's private chat", async () => {
	const sent = fakeTelegram();
	for (const [sender, chat, secret, status] of [
		[99, "private", "test-secret", 200],
		[42, "group", "test-secret", 200],
		[42, "private", "wrong", 401],
	] as const) {
		const response = await deliver(update(901, "/context", sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	expect(sent).toEqual([]);
	expect(model.prompts).toHaveLength(0);
	expect(await command("/help")).toContain("/context");
});

it("reads the open conversation without generation, disclosure, or a history write", async () => {
	const sent = fakeTelegram();
	expect(await command("/context")).toContain(estimate("0"));
	model.inputTokens = 250;
	await ask(906, "Earlier main message", sent);
	model.inputTokens = 1234;
	await ask(902, "Private main message", sent);
	const prompts = model.prompts.length;
	const before = await runInDurableObject(await main(), (instance) =>
		instance.session.getHistory(),
	);
	const report = await command("/context");
	expect(report).toContain("Automatic compaction threshold: 60,000 estimated tokens");
	expect(report).toContain(measured("1,234 tokens"));
	expect(report).not.toContain("Private main message");
	expect(
		await runInDurableObject(await main(), (instance) => instance.session.getHistory()),
	).toEqual(before);
	expect(model.prompts).toHaveLength(prompts);
	expect(model.background).toHaveLength(0);

	await command("/new separate");
	expect(await command("/context")).toContain(estimate("0"));
	expect(await command("/context")).toContain(measured("unknown"));
	model.inputTokens = 567;
	await ask(903, "Private named message", sent);
	expect(await command("/context")).toContain(measured("567 tokens"));
	await command("/resume main");
	expect(await command("/context")).toBe(report);
	await command("/reset main confirm");
	expect(await command("/context")).toContain(estimate("0"));
	expect(await command("/context")).toContain(measured("unknown"));
	await command("/resume separate");
	expect(await command("/context")).toContain(measured("567 tokens"));
});

it("uses the compaction overlay and stays available while a reply is running", async () => {
	const sent = fakeTelegram();
	await command("/resume main");
	await command("/reset main confirm");
	model.inputTokens = 34;
	await ask(904, "A private message to compact", sent);
	const reduced = await runInDurableObject(await main(), async (instance) => {
		const history = await instance.session.getHistory();
		const first = history.at(0);
		const last = history.at(-1);
		if (!first || !last) {
			throw new Error("Missing conversation history");
		}
		const summary = "x".repeat(80);
		await instance.session.addCompaction(summary, first.id, last.id);
		expect((await instance.session.getHistory()).map(({ id }) => id)).toEqual([
			expect.stringMatching(/^compaction_/u),
		]);
		return summary;
	});
	await abortAllDurableObjects();
	const report = await command("/context");
	expect(report).toContain(estimate("20"));
	expect(report).toContain(measured("34 tokens"));
	expect(report).not.toContain(reduced);

	const holding = Promise.withResolvers<void>();
	model.hold = holding.promise;
	try {
		await deliver(update(905, "Pending reply"));
		await vi.waitFor(() => expect(model.prompts.at(-1)).toContain("Pending reply"));
		const running = await command("/context");
		expect(running).toContain("A reply is in progress.");
		expect(running).toContain(measured("34 tokens"));
	} finally {
		holding.resolve();
		await vi.waitFor(() => expect(sent.at(-1)).toContain("pong"));
	}
});

it("bounds a cold SDK estimate and uses the same per-message stamps as compaction", async () => {
	fakeTelegram();
	await command("/reset main confirm");
	await runInDurableObject(await main(), async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.session.importMessage(
				{ id: `legacy-${i}`, role: "user", parts: [{ type: "text", text: "Data" }] },
				{ parentId: i > 0 ? `legacy-${i - 1}` : null, createdAt: i },
			);
		}
	});
	await abortAllDurableObjects();
	await runInDurableObject(await main(), async (instance) => {
		const handle = instance.sessions.session(instance.session.sessionId);
		expect(await handle.getContextTokenEstimate(2)).toBeNull();
		const rows = await instance.session.getHistoryRowStats();
		expect(rows).toHaveLength(3);
		expect(await handle.getContextTokenEstimate(3)).toBe(
			rows.reduce((sum, row) => sum + row.tokenEstimate, 0),
		);
	});
});
