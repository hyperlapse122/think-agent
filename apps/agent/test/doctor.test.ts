import "../src/index.ts";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { hasWebhookSecret } from "../src/telegram.ts";
import {
	command,
	deliver,
	fakeTelegram,
	mcpResponse,
	model,
	resetFakes,
	spyOnGateway,
	update,
} from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("rejects Telegram requests when the webhook secret is unset", async () => {
	expect(await hasWebhookSecret(new Request("https://agent.test"), "")).toBe(false);
});

it.each([
	{ sender: 99, chat: "private", secret: "test-secret", status: 200 },
	{ sender: 42, chat: "group", secret: "test-secret", status: 200 },
	{ sender: 42, chat: "private", secret: "wrong", status: 401 },
])(
	"does not run diagnostics outside the authenticated owner chat",
	async ({ sender, chat, secret, status }) => {
		const sent = fakeTelegram();
		const provider = spyOnGateway();
		const response = await deliver(update(2701, "/doctor", sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
		expect(sent).toHaveLength(0);
		expect(provider).not.toHaveBeenCalled();
		expect(model.prompts).toHaveLength(0);
		expect(model.background).toHaveLength(0);
	},
);

it("reports binding, secret, provider and MCP states without calling a model", async () => {
	const provider = spyOnGateway().mockImplementation(() =>
		Promise.resolve(Response.json({ id: "claude-test", display_name: "private model label" })),
	);
	let mcpRequests = 0;
	const sent = fakeTelegram((url, request) => {
		mcpRequests++;
		if (url.hostname === "offline-tools.test") {
			return new Response("private MCP failure", { status: 503 });
		}
		return mcpResponse(request, { tools: {} }, (method) =>
			method === "tools/list" ? { tools: [] } : undefined,
		);
	});
	await command("/mcp add connected https://tools.test/private-mcp");
	await command("/mcp add off https://other-tools.test/private-mcp");
	await command("/mcp disable off");
	await command("/mcp add offline https://offline-tools.test/private-mcp");
	const before = mcpRequests;
	const response = await deliver(update(2702, "/doctor"));
	expect(response.headers.get("cache-control")).toBe("no-store");
	const { text } = await response.json<{ text: string }>();
	expect(text).toContain("AI binding: configured");
	expect(text).toContain("TELEGRAM_BOT_TOKEN: configured");
	expect(text).toContain("Second Brain: reachable");
	expect(provider).toHaveBeenCalledTimes(1);
	expect(text).toContain("Anthropic model: reachable");
	expect(text).toContain("Workers AI fallback: disabled");
	expect(text).toContain("Exa: unknown");
	expect(text).toContain("connected: reachable");
	expect(text).toContain("off: disabled");
	expect(text).toContain("offline: unavailable");
	expect(text).not.toMatch(
		/1:test|test-secret|client-secret|private model label|private MCP failure|private-mcp|tools\.test/u,
	);
	expect(sent.at(-1)).toContain("Anthropic");
	expect(String(provider.mock.calls[0]?.[0])).toContain("/anthropic/v1/models/");
	expect(provider.mock.calls[0]?.[1]?.method).toBe("GET");
	expect(mcpRequests).toBe(before);
	expect(model.prompts).toHaveLength(0);
	expect(model.background).toHaveLength(0);
});

it("gives recovery steps for failing dependencies without exposing upstream errors", async () => {
	fakeTelegram();
	spyOnGateway().mockImplementation(() =>
		Promise.resolve(new Response("private upstream error", { status: 503 })),
	);
	await env.SECOND_BRAIN?.call("test_outage", { unavailable: true });
	try {
		const report = await command("/doctor");
		expect(report).toContain("Anthropic model: unavailable. Check the AI Gateway");
		expect(report).toContain("Second Brain: unavailable. Check the service binding");
		expect(report).not.toMatch(/private upstream error|Second Brain is down/u);
		expect(model.prompts).toHaveLength(0);
		expect(model.background).toHaveLength(0);
	} finally {
		await env.SECOND_BRAIN?.call("test_outage", {});
	}
});
