import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import commands from "../src/commands.json";
import { estimateTokens, Runs } from "../src/runs.ts";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");

it.each([
	{ name: "non-owner", sender: 99, chat: "private", secret: "test-secret", status: 200 },
	{ name: "group", sender: 42, chat: "group", secret: "test-secret", status: 200 },
	{ name: "wrong secret", sender: 42, chat: "private", secret: "wrong", status: 401 },
])("answers no command from a $name", async ({ sender, chat, secret, status }) => {
	for (const command of [
		"/help",
		"/status",
		"/stop",
		"/deliveries",
		"/approvals",
		"/skills pending",
	]) {
		const response = await deliver(update(701, command, sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	expect(model.prompts).toHaveLength(0);
});

it("lists every command for the owner without a model call", async () => {
	const { text } = await (await deliver(update(707, "/help"))).json<{ text: string }>();
	for (const { command, description } of commands) {
		expect(text).toContain(`/${command}: ${description}`);
	}
	expect(model.prompts).toHaveLength(0);
});

it("keeps the command list within Telegram's limits", () => {
	expect(commands.length).toBeLessThanOrEqual(100);
	for (const { command, description } of commands) {
		expect(command).toMatch(/^[a-z0-9_]{1,32}$/u);
		expect(description.length).toBeGreaterThan(0);
		expect(description.length).toBeLessThanOrEqual(256);
	}
});

it("reports a run's tools, tokens and missing price without its text", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({ toolName: "ls", input: { path: "/workspace" } });
	await ask(702, "synthetic private text", sent);
	const response = await deliver(update(703, "/status"));
	expect(response.headers.get("cache-control")).toBe("no-store");
	const { text } = await response.json<{ text: string }>();
	expect(text.split("\n")[0]).toBe(`Release ${env.RELEASE_SHA.slice(0, 12)}`);
	expect(text).toMatch(/chat completed \d+s, 4 tokens, price unknown, ls×1/u);
	expect(text).toContain("Today: 4 of 5000000 budget tokens");
	expect(model.prompts).toHaveLength(2);
	await runInDurableObject(await main(), (_instance, { storage }) => {
		expect(JSON.stringify(storage.sql.exec("SELECT * FROM runs").toArray())).not.toContain(
			"synthetic",
		);
	});
});

it("ends a run that reaches its limit and tells the owner why", async () => {
	const sent = fakeTelegram();
	model.inputTokens = 1_000_000;
	model.toolCalls.push(
		{ toolName: "ls", input: { path: "/workspace" } },
		{ toolName: "ls", input: { path: "/workspace" } },
	);
	await deliver(update(704, "Use a lot"));
	await vi.waitFor(() => expect(sent.join()).toContain("This run reached its limit"), {
		timeout: 8000,
	});
	expect(model.prompts).toHaveLength(1);
	expect((await (await deliver(update(705, "/status"))).json<{ text: string }>()).text).toContain(
		"chat budget",
	);
});

it("explains a failed background run", async () => {
	const sent = fakeTelegram();
	model.hold = Promise.reject(new Error("upstream exploded"));
	model.hold.catch(() => {});
	await (await main()).enqueueOwnerEvent({ id: "bad", text: "Do it", mode: "task" });
	await vi.waitFor(() => expect(sent.join()).toContain("event run failed"), { timeout: 8000 });
	expect((await (await deliver(update(706, "/status"))).json<{ text: string }>()).text).toContain(
		"upstream exploded",
	);
});

it("withholds recognizable credentials from run diagnostics", async () => {
	const sent = fakeTelegram();
	const credential = "ghp_" + "e".repeat(36);
	model.hold = Promise.reject(new Error(`Upstream failed with ${credential}`));
	model.hold.catch(() => {});
	await (await main()).enqueueOwnerEvent({ id: "credential-error", text: "Do it", mode: "task" });
	await vi.waitFor(() => expect(sent.join()).toContain("event run failed"), { timeout: 8000 });
	const response = await deliver(update(707, "/status"));
	const { text } = await response.json<{ text: string }>();
	expect(text).toContain("Content blocked by the credential scan.");
	expect(text.includes(credential)).toBe(false);
});

it("shares one budget between parallel runs, and prices known models", async () => {
	await runInDurableObject(
		await getAgentByName(exports.Assistant, "runs"),
		(_instance, { storage }) => {
			const prices = { known: { input: 2, cached: 1, output: 10 } };
			const runs = new Runs(storage.sql, { run: 100, day: 150 }, prices, "UTC");
			runs.start("parent", "chat");
			runs.start("a", "delegate", "parent");
			runs.start("b", "delegate", "parent");
			runs.start("other", "chat");
			void runs.meter("a").admit(60);
			expect(() => runs.meter("b").admit(60)).toThrow("limit of 100 tokens");
			void runs.meter("other").admit(80);
			expect(() => runs.meter("other").admit(20)).toThrow("Today's limit");
			runs.finish("other", "aborted");
			expect(runs.refusal("other", 90)).toBeUndefined();
			void runs.meter("a").settle(60, { model: "known", input: 40, cached: 20, output: 10 });
			// 20 new, a tenth of the 20 cached and 10 written tokens.
			expect(runs.refusal("parent", 68)).toBeUndefined();
			expect(runs.refusal("parent", 69)).toContain("limit of 100");
			expect(runs.get("a")?.cost).toBeCloseTo(0.00016);
			expect(runs.get("b")?.status).toBe("budget");
		},
	);
});

it("doesn't count the bytes of an attachment as text", () => {
	const prompt = [{ role: "user", content: [{ type: "file", data: "A".repeat(4_000_000) }] }];
	expect(estimateTokens(prompt, 100)).toBeLessThan(4000);
});
