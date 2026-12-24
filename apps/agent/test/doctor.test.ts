import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { doctorReport } from "../src/doctor.ts";
import { ModelSettings } from "../src/model-settings.ts";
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
	expect(text).toContain("Model fallback: disabled");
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

const orderedId = "claude-fixture-backup";
const workersId = "@cf/fixtures/backup";
const pickedId = "@cf/fixtures/picked";
const rate = { input: 1, cached: 0, output: 2 };

it.each(["ordered", "saved fallback", "saved primary", "off", "empty", "primary only"] as const)(
	"reports the effective fallback routes from metadata (%s)",
	async (mode) => {
		const provider = spyOnGateway().mockImplementation(async (url, init) => {
			expect(init?.method).toBe("GET");
			const path = new URL(String(url)).pathname;
			if (path.endsWith("/models")) {
				return Response.json({
					data: [{ id: orderedId, display_name: "private label" }],
					has_more: false,
				});
			}
			if (path.endsWith(`/${orderedId}`) && mode === "ordered") {
				return new Response("Private provider failure", { status: 503 });
			}
			return Response.json({ id: path.split("/").at(-1), display_name: "private label" });
		});
		const workers = vi.spyOn(env.AI, "models").mockImplementation(async () => [
			{
				id: "fixture",
				source: 0,
				name: pickedId,
				description: "",
				task: { id: "text", name: "Text Generation", description: "" },
				tags: [],
				properties: [],
			},
		]);
		const inference = vi.spyOn(env.AI, "run").mockRejectedValue(new Error("Unexpected inference"));
		await runInDurableObject(
			exports.CheckpointSmoke.getByName(`doctor-routes-${mode}`),
			async (_, { storage }) => {
				const primary = { provider: "anthropic" as const, id: env.ASSISTANT_MODEL, tools: true };
				const routes = [
					primary,
					{ provider: "anthropic" as const, id: orderedId, tools: true },
					{ provider: "workers-ai" as const, id: workersId, tools: false },
				];
				const config = {
					...env,
					ASSISTANT_FALLBACK_MODEL: "@cf/fixtures/legacy",
					ASSISTANT_FALLBACK_ROUTES:
						mode === "empty" ? [] : mode === "primary only" ? [primary] : routes,
					MODEL_PRICES: { [primary.id]: rate, [orderedId]: rate, [workersId]: rate },
				};
				const models = new ModelSettings(storage.kv, config);
				if (mode === "off") {
					await models.change("fallback", "off", "");
				} else if (mode === "saved fallback") {
					expect(await models.change("fallback", pickedId, "")).toBeUndefined();
				} else if (mode === "saved primary") {
					expect(await models.change("primary", orderedId, "")).toBeUndefined();
				}
				provider.mockClear();
				workers.mockClear();
				const report = await doctorReport(config, models, { diagnosticStates: () => [] });
				const lines = report
					.split("\n")
					.filter((line) => /^(Anthropic|Workers AI|Model) (model|fallback)[ :(]/u.test(line));
				expect(lines).toEqual([
					"Anthropic model: reachable (model metadata)",
					...{
						ordered: [
							`Anthropic fallback (${orderedId}): unavailable. Check AI Gateway and the model in /model.`,
							`Workers AI fallback (${workersId}): unavailable. Check the AI binding and the model in /model.`,
						],
						"saved primary": [
							`Anthropic fallback (${env.ASSISTANT_MODEL}): reachable (model metadata)`,
							`Workers AI fallback (${workersId}): unavailable. Check the AI binding and the model in /model.`,
						],
						"saved fallback": [`Workers AI fallback (${pickedId}): reachable (model metadata)`],
						off: ["Model fallback: disabled. Choose a fallback in /model to enable it."],
						empty: ["Model fallback: disabled. Choose a fallback in /model to enable it."],
						"primary only": ["Model fallback: disabled. Choose a fallback in /model to enable it."],
					}[mode],
				]);
				expect(provider).toHaveBeenCalledTimes(
					mode === "ordered" || mode === "saved primary" ? 2 : 1,
				);
				const searched =
					mode === "saved fallback"
						? pickedId
						: mode === "ordered" || mode === "saved primary"
							? workersId
							: undefined;
				expect(workers.mock.calls).toEqual(
					searched ? [[{ search: searched, task: "Text Generation" }]] : [],
				);
				expect(report).not.toMatch(/private label|Private provider failure|fixtures\/legacy/u);
				expect(inference).not.toHaveBeenCalled();
			},
		);
	},
);

it("gives recovery steps for failing dependencies without exposing upstream errors", async () => {
	fakeTelegram();
	spyOnGateway().mockImplementation(() =>
		Promise.resolve(new Response("private upstream error", { status: 503 })),
	);
	await env.SECOND_BRAIN?.call("test_outage", { unavailable: true });
	try {
		const report = await command("/doctor");
		expect(report).toContain("Anthropic model: unavailable. Check AI Gateway");
		expect(report).toContain("Second Brain: unavailable. Check the service binding");
		expect(report).not.toMatch(/private upstream error|Second Brain is down/u);
		expect(model.prompts).toHaveLength(0);
		expect(model.background).toHaveLength(0);
	} finally {
		await env.SECOND_BRAIN?.call("test_outage", {});
	}
});
