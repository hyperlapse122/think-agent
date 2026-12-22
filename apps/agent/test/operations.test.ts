import "../src/index.ts";
import { Assistant } from "../src/assistant.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { OPERATIONS_KEY, Operations } from "../src/operations.ts";
import { deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => {
	const { createModel } = await import("./harness.ts");
	const { routeModel } = await import("@h82/models");
	return {
		createModel: (_env: Env, record: (input?: number, output?: number) => void) =>
			routeModel(createModel(), {
				recordUsage: (_model, usage) => record(usage.inputTokens.total, usage.outputTokens.total),
			}),
	};
});

resetFakes();

it.each([
	{ name: "non-owner", sender: 99, chat: "private", secret: "test-secret", status: 200 },
	{ name: "group", sender: 42, chat: "group", secret: "test-secret", status: 200 },
	{ name: "wrong secret", sender: 42, chat: "private", secret: "wrong", status: 401 },
])("suppresses status for $name", async ({ sender, chat, secret, status }) => {
	const response = await deliver(update(701, "/status", sender, chat), secret);
	expect(response.status).toBe(status);
	expect(await response.text()).toBe("");
	expect(model.prompts).toHaveLength(0);
});

it("reports observed usage to the owner without sending the command to the model", async () => {
	const sent = fakeTelegram();
	const privateText = "synthetic private text https://private.example/path";
	expect((await deliver(update(702, privateText))).status).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });

	const response = await deliver(update(703, "/status synthetic command argument"));
	expect(response.headers.get("cache-control")).toBe("no-store");
	const reply = await response.json<{ method: string; chat_id: string; text: string }>();
	expect(reply).toMatchObject({ method: "sendMessage", chat_id: "42" });
	expect(reply.text).toContain("Model completions: 1");
	expect(reply.text).toContain("Reported input tokens: 1");
	expect(reply.text).toContain("Reported output tokens: 1");
	expect(model.prompts).toHaveLength(1);

	const assistant = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(assistant, (_instance, state) => {
		const audit = JSON.stringify(state.storage.kv.get(OPERATIONS_KEY));
		expect(audit).not.toContain(privateText);
		expect(audit).not.toContain("private.example");
		expect(audit).not.toContain("synthetic command argument");
		expect(audit).toContain('"kind":"status"');
	});
});

it("evicts old events and bounds token values", async () => {
	const assistant = await getAgentByName(exports.Assistant, "operations-retention");
	await runInDurableObject(assistant, (_instance, state) => {
		const operations = new Operations(state.storage);
		operations.record({ kind: "webhook", outcome: "failed" });
		for (let index = 0; index < 100; index++) {
			operations.recordUsage(Infinity, 1);
		}
		expect(operations.status()).toContain("Retained events: 100/100");
		expect(operations.status()).toContain("Webhook failures: 0");
		expect(operations.status()).toContain("Reported input tokens: 0");
		expect(operations.status()).toContain("Reported output tokens: 100");
	});
});

it("keeps the accepted webhook response when the audit RPC fails", async () => {
	const sent = fakeTelegram();
	const requests = vi.spyOn(globalThis, "fetch");
	const audit = vi.spyOn(Assistant.prototype, "recordWebhook").mockImplementation(() => {
		throw new Error("audit failure");
	});
	expect((await deliver(update(704, "Check delivery"))).status).toBe(200);
	await vi.waitFor(() => expect(audit).toHaveBeenCalledWith(true));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts).toHaveLength(1);
	expect(
		requests.mock.calls.filter(([input]) =>
			new URL(typeof input === "object" && "url" in input ? input.url : input).pathname.endsWith(
				"/sendMessage",
			),
		),
	).toHaveLength(1);
});
