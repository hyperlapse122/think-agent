import { Workspace } from "@cloudflare/computer";
import { getAgentByName } from "agents";
import { stepCountIs, streamText, tool } from "ai";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { ApprovalSmoke, ApprovalSmokeFacet } from "../src/approval-smoke.ts";
import { Approvals } from "../src/approvals.ts";
import { Checkpoints } from "../src/checkpoints.ts";
import { ConversationSmokeFacet } from "../src/conversation-smoke.ts";
import { Conversations } from "../src/conversations.ts";
// oxlint-disable-next-line import/no-namespace -- Vitest spies on the module export across facets.
import * as delegateCheck from "../src/delegate-check.ts";
import { readWorkspaceFile } from "../src/delegate-files.ts";
import { Delegations } from "../src/delegate.ts";
import { EDIT_SMOKE_FACET } from "../src/delegated-edit-smoke.ts";
import { Deliveries } from "../src/deliveries.ts";
import { EventSmoke } from "../src/event-smoke.ts";
import { MCP_GRANT_SMOKE } from "../src/mcp-grant-smoke.ts";
import { McpOAuthProvider } from "../src/mcp-oauth.ts";
import { McpServers } from "../src/mcp.ts";
import { createModel } from "../src/model.ts";
import { ModelSettings, modelOptions } from "../src/model-settings.ts";
import { OwnerSearch } from "../src/owner-search.ts";
import { BudgetError, Runs } from "../src/runs.ts";
import { Skills } from "../src/skills.ts";
import { smokeCheck } from "../src/smoke.ts";
import { TaskList } from "../src/task-list.ts";
import { TranscriptSmoke } from "../src/transcript-smoke.ts";
import { Transcript } from "../src/transcript.ts";
import { UrlGrants } from "../src/web.ts";
import { spyOnGateway } from "./harness.ts";
import { fixtureResponse } from "./release-fixture.ts";

const checks = {
	memory: "ok",
	gateway: "ok",
	search: "ok",
};

function smoke(
	secret?: string,
	release = env.RELEASE_SHA,
	fixture?:
		| "checkpoints"
		| "transcript"
		| "diagnostics"
		| "conversations"
		| "approvals"
		| "mcp-grants"
		| "skills"
		| "events",
) {
	const headers = new Headers({ "if-match": `"${release}"` });
	if (fixture) {
		headers.set("accept", `application/vnd.think-agent.${fixture}-smoke+json`);
	}
	if (secret !== undefined) {
		headers.set("authorization", `Bearer ${secret}`);
	}
	return exports.default.fetch(
		fixture ? "https://agent.test/owner/smoke?workspace=main" : "https://agent.test/owner/smoke",
		{
			method: "POST",
			headers,
			body: fixture ? '{"workspace":"main","path":"/workspace/owner.txt"}' : undefined,
		},
	);
}

afterEach(() => vi.restoreAllMocks());

const unexpectedFixture = () => Promise.reject(new Error("Unexpected fixture"));

const smokeModel = "@cf/zai-org/glm-5.3";
const smokePrices = { [smokeModel]: { input: 1.4, cached: 0.26, output: 4.4 } };
const smokeModelEnv = {
	...env,
	ASSISTANT_FALLBACK_MODEL: smokeModel,
	ASSISTANT_MAX_OUTPUT_TOKENS: "64",
	MODEL_PRICES: smokePrices,
};

function fallbackStream() {
	const chunk = { id: "fixture", object: "chat.completion.chunk", model: smokeModel };
	const events = [
		{
			...chunk,
			choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
		},
		{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		{
			...chunk,
			choices: [],
			usage: {
				prompt_tokens: 120,
				prompt_tokens_details: { cached_tokens: 20 },
				completion_tokens: 32,
				total_tokens: 152,
			},
		},
	];
	return new Response(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

it.each([
	{ primaryStatus: 503, fallbackStatus: 200, budget: 1000, attempts: [1, 1], verdict: "completed" },
	{ primaryStatus: 503, fallbackStatus: 200, budget: 1, attempts: [0, 0], verdict: "budget" },
	{ primaryStatus: 401, fallbackStatus: 200, budget: 1000, attempts: [1, 0], verdict: "error" },
	{ primaryStatus: 503, fallbackStatus: 503, budget: 1000, attempts: [1, 1], verdict: "error" },
] as const)(
	"routes and accounts for a fallback through the real adapters ($verdict, $primaryStatus, $fallbackStatus)",
	async (test) => {
		const primary = spyOnGateway().mockImplementation(async () =>
			Response.json(
				{ type: "error", error: { type: "api_error", message: "Synthetic primary failure" } },
				{ status: test.primaryStatus },
			),
		);
		const workersAI: {
			run(
				model: typeof smokeModel,
				input: AiModels[typeof smokeModel]["inputs"],
				options: AiOptions & { returnRawResponse: true },
			): Promise<Response>;
		} = env.AI;
		const fallback = vi
			.spyOn(workersAI, "run")
			.mockImplementation(async () =>
				test.fallbackStatus === 200
					? fallbackStream()
					: new Response("Synthetic fallback failure", { status: test.fallbackStatus }),
			);
		const scratch = exports.CheckpointSmoke.getByName("model-routing-offline-fixture");
		await runInDurableObject(scratch, async (_, { storage }) => {
			vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
			try {
				const runs = new Runs(storage, { run: test.budget, day: 1000 }, smokePrices, "UTC");
				runs.setUp();
				runs.start("fixture", "other");
				const model = createModel(smokeModelEnv, runs.meter("fixture"));
				const errors: Array<unknown> = [];
				const result = streamText({
					model,
					prompt: "Reply with OK.",
					maxOutputTokens: 64,
					maxRetries: 0,
					reasoning: "low",
					onError: ({ error }) => {
						errors.push(error);
					},
				});
				let text = "";
				for await (const part of result.fullStream) {
					if (part.type === "text-delta") {
						text += part.text;
					}
				}
				runs.finish("fixture", errors.length ? "error" : "completed");
				expect(primary).toHaveBeenCalledTimes(test.attempts[0]);
				expect(fallback).toHaveBeenCalledTimes(test.attempts[1]);
				if (test.verdict === "completed") {
					expect(errors).toEqual([]);
					expect(text).toBe("OK");
					expect(fallback).toHaveBeenCalledWith(
						smokeModel,
						expect.objectContaining({
							max_tokens: 64,
							stream: true,
							stream_options: { include_usage: true },
						}),
						expect.objectContaining({ returnRawResponse: true }),
					);
					expect(runs.get("fixture")).toMatchObject({
						status: test.verdict,
						model: smokeModel,
						input: 120,
						cached: 20,
						output: 32,
						unpriced: 0,
					});
					expect(runs.get("fixture")?.cost).toBeCloseTo(0.000286, 10);
					expect(runs.report()).toEqual([
						"Today: 134 of 1000 budget tokens, $0.0003",
						"other completed 0s, 152 tokens, $0.0003",
						"",
						"Today's model usage by purpose",
						`other · ${smokeModel}: 16.7% cache hit, $0.0003`,
					]);
				} else {
					expect(text).toBe("");
					expect(errors).toHaveLength(1);
					if (test.verdict === "budget") {
						expect(errors[0]).toBeInstanceOf(BudgetError);
					}
					expect(runs.get("fixture")).toMatchObject({
						status: test.verdict,
						model: null,
						input: 0,
						cached: 0,
						output: 0,
						cost: 0,
						unpriced: 0,
					});
				}
			} finally {
				vi.useRealTimers();
				await storage.deleteAll();
			}
		});
	},
);

it("attributes successful primary and fallback steps within one tool turn", async () => {
	const primaryId = smokeModelEnv.ASSISTANT_MODEL;
	const primary = spyOnGateway()
		.mockImplementationOnce(async () => fixtureResponse("", { name: "lookup", input: {} }, 40))
		.mockImplementationOnce(async () =>
			Response.json(
				{ type: "error", error: { type: "api_error", message: "Synthetic primary failure" } },
				{ status: 503 },
			),
		);
	const workersAI: {
		run(model: typeof smokeModel, input: AiModels[typeof smokeModel]["inputs"]): Promise<Response>;
	} = env.AI;
	const fallback = vi.spyOn(workersAI, "run").mockImplementation(async () => fallbackStream());
	await runInDurableObject(
		exports.CheckpointSmoke.getByName("mixed-tool-turn"),
		async (_, { storage }) => {
			vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
			try {
				const prices = { ...smokePrices, [primaryId]: { input: 20, cached: 2, output: 10 } };
				const runs = new Runs(storage, { run: 1000, day: 1000 }, prices, "UTC");
				runs.setUp();
				runs.start("mixed", "chat");
				const result = streamText({
					model: createModel(
						{ ...smokeModelEnv, ASSISTANT_FALLBACK_TOOLS: "true" },
						runs.meter("mixed"),
					),
					prompt: "Look up the fixture.",
					tools: {
						lookup: tool({ inputSchema: z.object({}), execute: () => "fixture" }),
					},
					stopWhen: stepCountIs(2),
					maxRetries: 0,
				});
				expect(await result.text).toBe("OK");
				expect(primary).toHaveBeenCalledTimes(2);
				expect(fallback).toHaveBeenCalledTimes(1);
				expect(runs.get("mixed")).toMatchObject({ input: 160, cached: 20, output: 48 });
				expect(runs.report(0)).toEqual([
					"Today: 190 of 1000 budget tokens, $0.0012",
					"",
					"Today's model usage by purpose",
					`chat · ${smokeModel}: 16.7% cache hit, $0.0003`,
					`chat · ${primaryId}: 0.0% cache hit, $0.0010`,
				]);
			} finally {
				vi.useRealTimers();
			}
		},
	);
});

const orderedClaude = "claude-test-fallback";
const orderedPrice = { input: 2, cached: 1, output: 5 };
const orderedModelEnv = {
	...smokeModelEnv,
	ASSISTANT_FALLBACK_ROUTES: [
		{ provider: "workers-ai" as const, id: smokeModel, tools: true },
		{ provider: "anthropic" as const, id: orderedClaude, tools: true },
	],
	MODEL_PRICES: { ...smokePrices, [orderedClaude]: orderedPrice },
};

function overloadedStream() {
	return new Response(
		'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"synthetic overload"}}\n\n',
		{ headers: { "content-type": "text/event-stream" } },
	);
}

it("restores deployment routes, honors saved selections and keeps old background snapshots", async () => {
	const primary = spyOnGateway().mockImplementation(async () =>
		Response.json({
			data: [{ id: orderedClaude, display_name: "Fixture" }],
			has_more: false,
		}),
	);
	const workers = vi.spyOn(env.AI, "models").mockResolvedValue([
		{
			id: "fixture",
			source: 0,
			name: smokeModel,
			description: "",
			task: { id: "text", name: "Text Generation", description: "" },
			tags: [],
			properties: [{ property_id: "function_calling", value: "true" }],
		},
	]);
	await runInDurableObject(
		exports.CheckpointSmoke.getByName("model-selection-snapshots"),
		async (_, { storage }) => {
			const settings = new ModelSettings(storage.kv, orderedModelEnv);
			const selection = await settings.resolve();
			expect(selection).toMatchObject({ fallbacks: orderedModelEnv.ASSISTANT_FALLBACK_ROUTES });
			expect(selection.fallback).toBeUndefined();
			expect(modelOptions(selection).maxRetries).toBe(0);
			expect(settings.describe(selection)).toContain(`${smokeModel} → ${orderedClaude}`);
			const runs = new Runs(storage, { run: 1000, day: 1000 }, {}, "UTC");
			runs.setUp();
			runs.start("old", "monitor");
			runs.start("new", "monitor");
			const old = {
				primary: env.ASSISTANT_MODEL,
				fallback: { id: smokeModel, tools: false },
				warnings: [],
			};
			runs.saveBackgroundModel("old", "monitor", old);
			runs.saveBackgroundModel("new", "monitor", selection);
			expect(
				await settings.changeOverride("delegation", orderedClaude, "primary", ""),
			).toBeUndefined();
			const delegation = await settings.resolveDelegation();
			expect(delegation.primary).toBe(orderedClaude);
			expect(settings.describe(delegation)).not.toContain(`→ ${orderedClaude}`);
			expect(await settings.change("fallback", smokeModel, "")).toBeUndefined();
			expect(await settings.resolveDelegation()).toMatchObject({
				fallback: { id: smokeModel, tools: true },
				fallbacks: undefined,
			});
			await settings.change("fallback", "off", (await settings.resolveMenu()).revisions.fallback);
			expect((await settings.resolve()).fallbacks).toBeUndefined();
			const turn = await settings.resolveTurn({
				origin: "monitor",
				snapshot: runs.backgroundModel("old", "monitor"),
			});
			expect(turn.background).toEqual(old);
			expect(runs.backgroundModel("new", "monitor")?.fallbacks).toEqual(selection.fallbacks);
			await settings.change(
				"fallback",
				"default",
				(await settings.resolveMenu()).revisions.fallback,
			);
			expect((await settings.resolve()).fallbacks).toEqual(selection.fallbacks);
			expect(primary).toHaveBeenCalledTimes(1);
			expect(workers).toHaveBeenCalledTimes(1);
		},
	);
});

it.each(["complete", "budget", "daily budget", "abort", "exhausted", "skip incompatible"] as const)(
	"runs the ordered configuration through both gateway adapters (%s)",
	async (outcome) => {
		const controller = new AbortController();
		const requests: Array<string> = [];
		const efforts: Array<string | undefined> = [];
		const finishes = outcome === "complete" || outcome === "skip incompatible";
		const budget = outcome === "budget" || outcome === "daily budget";
		spyOnGateway().mockImplementation(async (_url, init) => {
			const { model, output_config } = JSON.parse(String(init?.body));
			requests.push(model);
			efforts.push(output_config?.effort);
			if (model === orderedClaude && outcome !== "exhausted") {
				return fixtureResponse("", { name: "lookup", input: {} });
			}
			if (efforts.length > 2) {
				return fixtureResponse("OK");
			}
			return overloadedStream();
		});
		const workersAI: {
			run(
				model: typeof smokeModel,
				input: AiModels[typeof smokeModel]["inputs"],
			): Promise<Response>;
		} = env.AI;
		vi.spyOn(workersAI, "run").mockImplementation(async (model) => {
			requests.push(model);
			if (outcome === "abort") {
				controller.abort();
			}
			return new Response("Synthetic failure", { status: 503 });
		});
		await runInDurableObject(
			exports.CheckpointSmoke.getByName(`ordered-routing-${outcome}`),
			async (_, { storage }) => {
				const modelEnv = {
					...orderedModelEnv,
					ASSISTANT_FALLBACK_ROUTES: orderedModelEnv.ASSISTANT_FALLBACK_ROUTES.map((route) =>
						route.provider === "workers-ai" && outcome === "skip incompatible"
							? { ...route, tools: false }
							: route,
					),
					MODEL_PRICES: {
						...orderedModelEnv.MODEL_PRICES,
						[orderedModelEnv.ASSISTANT_MODEL]: { input: 4, cached: 2, output: 10 },
					},
				};
				const runs = new Runs(
					storage,
					{ run: outcome === "budget" ? 150 : 1000, day: outcome === "daily budget" ? 150 : 1000 },
					modelEnv.MODEL_PRICES,
					"UTC",
				);
				runs.setUp();
				runs.start("fixture", "chat");
				const selection = await new ModelSettings(storage.kv, modelEnv).resolve();
				const lookup = vi.fn(() => "fixture");
				const errors: Array<unknown> = [];
				const result = streamText({
					model: createModel(modelEnv, runs.meter("fixture"), selection),
					prompt: "Run lookup.",
					tools: { lookup: tool({ inputSchema: z.object({}), execute: lookup }) },
					stopWhen: stepCountIs(2),
					abortSignal: controller.signal,
					onError: ({ error }) => {
						errors.push(error);
					},
					...modelOptions(selection),
				});
				const partTypes = new Set<string>();
				for await (const { type } of result.fullStream) {
					partTypes.add(type);
				}
				expect(requests).toEqual([
					modelEnv.ASSISTANT_MODEL,
					...(outcome === "skip incompatible" ? [] : [smokeModel]),
					...(outcome === "abort" ? [] : [orderedClaude]),
					...(finishes ? [modelEnv.ASSISTANT_MODEL] : []),
				]);
				expect(efforts).toEqual([
					selection.effort,
					...(outcome === "abort" ? [] : [undefined]),
					...(finishes ? [selection.effort] : []),
				]);
				expect(lookup).toHaveBeenCalledTimes(finishes || budget ? 1 : 0);
				if (finishes) {
					expect(errors).toEqual([]);
					expect(await result.text).toBe("OK");
					expect(runs.get("fixture")).toMatchObject({ input: 240, output: 32, unpriced: 0 });
					expect(runs.get("fixture")?.cost).toBeCloseTo(0.00096, 10);
				} else if (budget) {
					expect(errors[0]).toBeInstanceOf(BudgetError);
					expect(runs.get("fixture")).toMatchObject({
						status: "budget",
						model: orderedClaude,
						input: 120,
						output: 16,
						unpriced: 0,
					});
				} else {
					expect(partTypes.has(outcome === "abort" ? "abort" : "error")).toBe(true);
					expect(runs.get("fixture")).toMatchObject({ model: null, input: 0, output: 0 });
				}
			},
		);
	},
);

it("checks deployed doctor metadata and the status release without reading owner data", async () => {
	const provider = spyOnGateway().mockImplementation(async () =>
		Response.json({ id: env.ASSISTANT_MODEL, display_name: "private model label" }),
	);
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	await env.SECOND_BRAIN?.call("test_requests", {});

	const response = await smoke("client-secret", env.RELEASE_SHA, "diagnostics");
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		statusRelease: `Release ${env.RELEASE_SHA.slice(0, 12)}`,
		checks: { diagnostics: "ok", memory: "ok", fallback: "disabled" },
	});
	expect(provider).toHaveBeenCalledExactlyOnceWith(
		expect.stringContaining("/anthropic/v1/models/"),
		expect.objectContaining({ method: "GET" }),
	);
	expect(search).not.toHaveBeenCalled();
	expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
});

it("rejects unauthorized and stale diagnostics without calling providers", async () => {
	const provider = spyOnGateway();
	for (const [secret, release, status] of [
		[undefined, env.RELEASE_SHA, 401],
		["wrong", env.RELEASE_SHA, 401],
		["client-secret", "stale", 412],
	] as const) {
		const response = await smoke(secret, release, "diagnostics");
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	expect(provider).not.toHaveBeenCalled();
});

it("returns sanitized diagnostic failures for unavailable metadata and memory", async () => {
	spyOnGateway().mockImplementation(async () => new Response("private detail", { status: 503 }));
	await env.SECOND_BRAIN?.call("test_outage", { unavailable: true });
	try {
		const response = await smoke("client-secret", env.RELEASE_SHA, "diagnostics");
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			statusRelease: `Release ${env.RELEASE_SHA.slice(0, 12)}`,
			checks: { diagnostics: "failed", memory: "failed", fallback: "disabled" },
		});
	} finally {
		await env.SECOND_BRAIN?.call("test_outage", {});
	}
});

it.each([
	{ missing: undefined, listed: true, code: 200, verdict: "ok", fallback: "ok" },
	{ missing: "BROWSER", listed: true, code: 503, verdict: "failed", fallback: "ok" },
	{ missing: "TELEGRAM_OWNER_ID", listed: true, code: 503, verdict: "failed", fallback: "ok" },
	{ missing: undefined, listed: false, code: 503, verdict: "failed", fallback: "failed" },
])("checks required bindings and configured fallback ($missing, $listed)", async (test) => {
	const release = "0123456789abcdef0123456789abcdef01234567";
	const fallbackModel = "@cf/test/fallback";
	const deployment = {
		...env,
		RELEASE_SHA: release,
		SECOND_BRAIN: undefined,
		ASSISTANT_FALLBACK_MODEL: fallbackModel,
	};
	if (test.missing) {
		Reflect.deleteProperty(deployment, test.missing);
	}
	spyOnGateway().mockImplementation(async () =>
		Response.json({ id: env.ASSISTANT_MODEL, display_name: "private model label" }),
	);
	const models = vi.spyOn(env.AI, "models").mockResolvedValue(
		test.listed
			? [
					{
						name: fallbackModel,
						id: "test",
						source: 1,
						description: "private fallback label",
						task: { id: "text", name: "Text Generation", description: "" },
						tags: [],
						properties: [],
					},
				]
			: [],
	);
	const response = await deploymentDiagnostics(deployment);
	expect(response.status).toBe(test.code);
	expect(await response.json()).toEqual({
		release,
		statusRelease: "Release 0123456789ab",
		checks: { diagnostics: test.verdict, memory: "disabled", fallback: test.fallback },
	});
	expect(models).toHaveBeenCalledExactlyOnceWith({
		search: fallbackModel,
		task: "Text Generation",
	});
});

function deploymentDiagnostics(deployment: Env) {
	const request = new Request("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.diagnostics-smoke+json",
			authorization: "Bearer client-secret",
			"if-match": `"${deployment.RELEASE_SHA}"`,
		},
	});
	return smokeCheck(request, deployment, {
		checkpoints: unexpectedFixture,
		transcript: unexpectedFixture,
		conversations: unexpectedFixture,
		goals: unexpectedFixture,
		"monitor-history": unexpectedFixture,
		"delivery-safety": unexpectedFixture,
		"command-routing": unexpectedFixture,
		"report-proposal": unexpectedFixture,
		approvals: unexpectedFixture,
		"mcp-grants": unexpectedFixture,
		skills: unexpectedFixture,
		webPolicy: unexpectedFixture,
		textAttachments: unexpectedFixture,
		releases: unexpectedFixture,
		events: unexpectedFixture,
		models: unexpectedFixture,
	});
}

it.each([
	{ outcome: "mixed providers", fallback: "ok" },
	{ outcome: "inaccessible Anthropic fallback", fallback: "failed" },
	{ outcome: "unlisted Workers AI fallback", fallback: "failed" },
	{ outcome: "explicit empty list", fallback: "disabled" },
	{ outcome: "duplicate primary only", fallback: "disabled" },
	{ outcome: "malformed routes", fallback: "failed" },
	{ outcome: "missing price", fallback: "failed" },
] as const)("checks deployment fallback metadata for $outcome", async ({ outcome, fallback }) => {
	const release = "0123456789abcdef0123456789abcdef01234567";
	const primary = "claude-test-primary";
	const duplicatePrimary = { provider: "anthropic" as const, id: primary, tools: true };
	const mixed = [duplicatePrimary, ...orderedModelEnv.ASSISTANT_FALLBACK_ROUTES];
	const targets = outcome === "explicit empty list" ? [] : mixed;
	const deployment = {
		...orderedModelEnv,
		RELEASE_SHA: release,
		SECOND_BRAIN: undefined,
		ASSISTANT_MODEL: primary,
		ASSISTANT_FALLBACK_MODEL: "@cf/test/legacy",
		ASSISTANT_FALLBACK_ROUTES: outcome === "duplicate primary only" ? [duplicatePrimary] : targets,
		MODEL_PRICES: {
			...(outcome === "missing price" ? smokePrices : orderedModelEnv.MODEL_PRICES),
			[primary]: orderedPrice,
		},
	};
	if (outcome === "malformed routes") {
		Object.assign(deployment, { ASSISTANT_FALLBACK_ROUTES: [{ id: "private detail" }] });
	}
	const requests: Array<string> = [];
	const gateway = spyOnGateway().mockImplementation(async (url, init) => {
		const path = new URL(String(url)).pathname;
		expect(init?.method).toBe("GET");
		expect(path).toContain("/anthropic/v1/models/");
		const model = path.split("/").at(-1) ?? "";
		requests.push(model);
		if (model === orderedClaude && outcome === "inaccessible Anthropic fallback") {
			return new Response("private detail", { status: 403 });
		}
		return Response.json({ id: model, display_name: "private label" });
	});
	const models = vi.spyOn(env.AI, "models").mockImplementation(async ({ search } = {}) => {
		requests.push(search ?? "");
		return search === smokeModel && outcome !== "unlisted Workers AI fallback"
			? [
					{
						name: smokeModel,
						id: "test",
						source: 1,
						description: "private fallback label",
						task: { id: "text", name: "Text Generation", description: "" },
						tags: [],
						properties: [],
					},
				]
			: [];
	});
	const inference = vi.spyOn(env.AI, "run").mockRejectedValue(new Error("Unexpected inference"));
	const response = await deploymentDiagnostics(deployment);
	const diagnostics = fallback === "failed" ? "failed" : "ok";
	expect(response.status).toBe(diagnostics === "ok" ? 200 : 503);
	expect(await response.json()).toEqual({
		release,
		statusRelease: "Release 0123456789ab",
		checks: { diagnostics, memory: "disabled", fallback },
	});
	const hasRoutes =
		outcome === "mixed providers" ||
		outcome === "inaccessible Anthropic fallback" ||
		outcome === "unlisted Workers AI fallback";
	expect(requests).toEqual(hasRoutes ? [primary, smokeModel, orderedClaude] : [primary]);
	expect(gateway).toHaveBeenCalledTimes(hasRoutes ? 2 : 1);
	if (hasRoutes) {
		expect(models).toHaveBeenCalledExactlyOnceWith({ search: smokeModel, task: "Text Generation" });
	}
	expect(inference).not.toHaveBeenCalled();
});

function transcriptSmoke() {
	return smoke("client-secret", env.RELEASE_SHA, "transcript");
}

it("runs concurrent and repeated checkpoint checks without touching the owner's workspace or services", async () => {
	const main = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(main, async ({ workspace }) => {
		await workspace.fs.mkdir("/workspace", { recursive: true });
		await workspace.fs.writeFile("/workspace/owner.txt", "owner workspace sentinel");
	});
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const search = vi
		.spyOn(env.AI, "websearch")
		.mockRejectedValue(new Error("Unexpected search call"));
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected outbound fetch"));
	await env.SECOND_BRAIN?.call("test_requests", {});
	try {
		const concurrent = await Promise.all([
			smoke("client-secret", env.RELEASE_SHA, "checkpoints"),
			smoke("client-secret", env.RELEASE_SHA, "checkpoints"),
		]);
		for (const response of [
			...concurrent,
			await smoke("client-secret", env.RELEASE_SHA, "checkpoints"),
		]) {
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.json()).toEqual({
				release: env.RELEASE_SHA,
				checks: { checkpoints: "ok" },
			});
		}
		expect(gateway).not.toHaveBeenCalled();
		expect(search).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
		await runInDurableObject(main, async ({ workspace }) => {
			expect((await workspace.fs.readdir("/workspace")).map(({ name }) => name)).toEqual([
				"owner.txt",
			]);
			expect(await workspace.fs.readFile("/workspace/owner.txt", "utf8")).toBe(
				"owner workspace sentinel",
			);
		});
	} finally {
		await runInDurableObject(main, async ({ workspace }) => {
			await workspace.fs.rm("/workspace/owner.txt");
		});
	}
});

it("rejects unauthorized and stale checkpoint checks without opening or resetting the fixture", async () => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		await storage.put("test-fixture", "interrupted run");
	});
	try {
		const responses = await Promise.all([
			smoke(undefined, env.RELEASE_SHA, "checkpoints"),
			smoke("wrong", env.RELEASE_SHA, "checkpoints"),
			smoke("client-secret", "stale", "checkpoints"),
		]);
		expect(responses.map(({ status }) => status)).toEqual([401, 401, 412]);
		for (const response of responses) {
			expect(await response.text()).toBe("");
		}
		expect(await scratch.run("stale")).toBe(false);
		expect(await scratch.run("stale", true)).toBe("release");
		await runInDurableObject(scratch, async (_, { storage }) => {
			expect(await storage.get("test-fixture")).toBe("interrupted run");
		});
	} finally {
		await runInDurableObject(scratch, async (_, { storage }) => storage.deleteAll());
	}
});

it("returns a sanitized failure, clears fixture storage, and can retry", async () => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	const expectCleared = () =>
		runInDurableObject(scratch, async (_, { storage }) => {
			expect(
				storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'").toArray(),
			).toEqual([]);
			expect(await storage.getAlarm()).toBeNull();
		});
	const diff = vi
		.spyOn(Checkpoints.prototype, "diff")
		.mockRejectedValueOnce(new Error("private workspace failure"));
	const response = await smoke("client-secret", env.RELEASE_SHA, "checkpoints");
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { checkpoints: "failed" },
		stage: "diff",
	});
	expect(diff).toHaveBeenCalledTimes(1);
	await expectCleared();
	expect((await smoke("client-secret", env.RELEASE_SHA, "checkpoints")).status).toBe(200);
	await expectCleared();
});

it.each(["diff", "undo", "inverse", "cleanup"])("fails checkpoint smoke at %s", async (stage) => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	if (stage === "cleanup") {
		await runInDurableObject(scratch, (_, { storage }) => {
			const clear = storage.deleteAll.bind(storage);
			vi.spyOn(storage, "deleteAll")
				.mockImplementationOnce(clear)
				.mockRejectedValueOnce(new Error("private cleanup failure"));
		});
	} else if (stage === "diff") {
		vi.spyOn(Checkpoints.prototype, "diff").mockResolvedValueOnce("private incomplete diff");
	} else {
		const undo = Checkpoints.prototype.undo;
		const calls = vi.spyOn(Checkpoints.prototype, "undo");
		if (stage === "inverse") {
			calls.mockImplementationOnce(undo);
		}
		calls.mockResolvedValueOnce({ restored: "wrong", undoThisWith: "private name" });
	}
	const response = await smoke("client-secret", env.RELEASE_SHA, "checkpoints");
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { checkpoints: "failed" },
		stage,
	});
	if (stage === "cleanup") {
		expect(await runDurableObjectAlarm(scratch)).toBe(true);
	}
});

it("clears an interrupted scratch write when the cleanup alarm fires", async () => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		await storage.setAlarm(Date.now() + 60_000);
		storage.sql.exec("CREATE TABLE interrupted_fixture (value TEXT)");
		storage.sql.exec("INSERT INTO interrupted_fixture VALUES ('synthetic')");
	});
	expect(await runDurableObjectAlarm(scratch)).toBe(true);
	await runInDurableObject(scratch, async (_, { storage }) => {
		expect(
			storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name = 'interrupted_fixture'")
				.toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
});

it("rejects unauthenticated and stale release probes before calling paid services", async () => {
	const gateway = spyOnGateway();
	const search = vi.spyOn(env.AI, "websearch");

	expect((await smoke()).status).toBe(401);
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke("client-secret", "stale")).status).toBe(412);
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
});

it("verifies the isolated skills lifecycle and publishes only its release verdict", async () => {
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected model call"));
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	const owner = await getAgentByName(exports.Assistant, "main");
	const previous = await runInDurableObject(owner, async (_, { storage }) => {
		const previous = await storage.get("skills:v1");
		storage.kv.put("skills:v1", { revisions: [], pending: [] });
		const { execute } = new Skills(storage.kv).tool();
		await execute(
			{
				request: {
					operation: "propose",
					name: "owner-sentinel",
					description: "An unrelated owner skill.",
					body: "Read the calendar.",
					reason: "Record the daily check.",
				},
			},
			{ toolCallId: "owner-sentinel", messages: [], context: {} },
		);
		return previous;
	});
	try {
		const requests = () => smoke("client-secret", env.RELEASE_SHA, "skills");
		for (const response of await Promise.all([requests(), requests()])) {
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "ok" } });
		}
		await runInDurableObject(owner, async (_, { storage }) => {
			expect(new Skills(storage.kv).menu()).toEqual({
				active: [],
				archived: [],
				pending: [{ name: "owner-sentinel", id: expect.any(String) }],
			});
		});
	} finally {
		await runInDurableObject(owner, async (_, { storage }) => {
			if (previous === undefined) {
				storage.kv.delete("skills:v1");
			} else {
				storage.kv.put("skills:v1", previous);
			}
		});
	}
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	const scratch = exports.SkillSmoke.getByName("skills-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		).toEqual([]);
	});
});

it.each([
	"unchanged source creates a proposal",
	"refresh skips approval",
	"stale approval is accepted",
	"undo loses repository provenance",
	"refresh throws",
] as const)("fails and cleans up the skills probe when %s", async (fault) => {
	const { importProposal, ownerCommand, repositorySkill } = Skills.prototype;
	const updates = new Set<string>();
	let restored: string | undefined;
	const refresh = vi.spyOn(Skills.prototype, "importProposal").mockImplementation(async function (
		this: Skills,
		load,
		options,
	) {
		if (!options.refresh) {
			return importProposal.call(this, load, options);
		}
		if (fault === "refresh throws") {
			throw new Error("Private repository refresh failure");
		}
		const source = await load();
		const unchanged =
			"repository" in source &&
			source.repository?.fingerprint === options.refresh.repository.fingerprint;
		const reply = await importProposal.call(
			this,
			async () => source,
			fault === "unchanged source creates a proposal" && unchanged
				? { ...options, refresh: undefined }
				: options,
		);
		const id = /^Proposal ([\da-f-]{36})\n/u.exec(reply)?.[1];
		if (id) {
			updates.add(id);
			if (fault === "refresh skips approval") {
				ownerCommand.call(this, `/skills approve ${id}`);
			}
		}
		return reply;
	});
	const command = vi.spyOn(Skills.prototype, "ownerCommand").mockImplementation(function (
		this: Skills,
		text,
	) {
		const reply = ownerCommand.call(this, text);
		const [, action, id] = text.split(" ");
		if (updates.has(id)) {
			if (action === "undo") {
				restored = /^Restored .+ as revision ([\da-f-]{36})\.$/u.exec(reply)?.[1];
			}
			if (
				fault === "stale approval is accepted" &&
				action === "approve" &&
				reply.startsWith("The skill changed since this proposal.")
			) {
				return "Activated a superseded update.";
			}
		}
		return reply;
	});
	const provenance = vi.spyOn(Skills.prototype, "repositorySkill").mockImplementation(function (
		this: Skills,
		name,
	) {
		const source = repositorySkill.call(this, name);
		return fault === "undo loses repository provenance" && "id" in source && source.id === restored
			? { error: "Missing repository source." }
			: source;
	});
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected model call"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	try {
		const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { skills: "failed" },
		});
		await runInDurableObject(
			exports.SkillSmoke.getByName("skills-smoke"),
			async (_, { storage }) => {
				expect(await storage.list()).toEqual(new Map());
				expect(await storage.getAlarm()).toBeNull();
				expect(
					storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
				).toEqual([]);
			},
		);
	} finally {
		refresh.mockRestore();
		command.mockRestore();
		provenance.mockRestore();
	}
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
	expect(gateway).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
});

it.each([
	"sibling reads another file",
	"changed file can continue",
	"revocation is ignored",
] as const)("fails and cleans up the skills probe when %s", async (fault) => {
	const { readFile, continueTask, revokeFiles } = Delegations.prototype;
	const regression = {
		"sibling reads another file": () =>
			vi.spyOn(Delegations.prototype, "readFile").mockImplementation(function (
				this: Delegations,
				run,
				path,
			) {
				return readFile.call(this, run, path) ?? { path, text: "Unexpected file text." };
			}),
		"changed file can continue": () =>
			vi.spyOn(Delegations.prototype, "continueTask").mockImplementation(async function (
				this: Delegations,
				...args
			) {
				const reply = await continueTask.apply(this, args);
				return reply.includes("workspace file selection is unavailable")
					? "Queued continuation of an obsolete file."
					: reply;
			}),
		"revocation is ignored": () =>
			vi.spyOn(Delegations.prototype, "revokeFiles").mockImplementation(function (
				this: Delegations,
				conversation,
				work,
			) {
				return this.status(conversation, work).length
					? "Workspace file access revoked for that work and its follow-ups."
					: revokeFiles.call(this, conversation, work);
			}),
	}[fault]();
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected model call"));
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	try {
		const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { skills: "failed" },
		});
		await runInDurableObject(
			exports.SkillSmoke.getByName("skills-smoke"),
			async (_, { storage }) => {
				expect(await storage.list()).toEqual(new Map());
				expect(await storage.getAlarm()).toBeNull();
				expect(
					storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
				).toEqual([]);
			},
		);
	} finally {
		regression.mockRestore();
	}
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
});

it.each(["transcript leaks another session", "draft survives a conversation switch"])(
	"fails and cleans up the skills probe when a %s",
	async (fault) => {
		const { importProposal } = Skills.prototype;
		const regression =
			fault === "transcript leaks another session"
				? vi.spyOn(Transcript.prototype, "learningText").mockReturnValue("Other session text.")
				: vi.spyOn(Skills.prototype, "importProposal").mockImplementation(function (
						this: Skills,
						load,
						options,
					) {
						return importProposal.call(this, load, { ...options, sourceChanged: undefined });
					});
		const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
		try {
			const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
			expect(response.status).toBe(503);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.json()).toEqual({
				release: env.RELEASE_SHA,
				checks: { skills: "failed" },
			});
			await runInDurableObject(
				exports.SkillSmoke.getByName("skills-smoke"),
				async (_, { storage }) => {
					expect(await storage.list()).toEqual(new Map());
					expect(await storage.getAlarm()).toBeNull();
					expect(
						storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
					).toEqual([]);
				},
			);
		} finally {
			regression.mockRestore();
		}
		expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
		expect(outbound).not.toHaveBeenCalled();
	},
);

it.each([
	"missing result",
	"accepted malformed result",
	"skipped resume",
	"private failure",
] as const)("fails the skills probe for a structured delegation with %s", async (fault) => {
	const finished = Delegations.prototype.finished;
	const regression =
		fault === "skipped resume"
			? vi.spyOn(Delegations.prototype, "resume").mockResolvedValue(undefined)
			: vi.spyOn(Delegations.prototype, "finished").mockImplementation(function (
					this: Delegations,
					run,
					completed,
					text,
				) {
					if (fault === "private failure") {
						throw new Error("Private structured completion details");
					}
					if (fault === "missing result" && text.includes("complete-parcel")) {
						return Promise.resolve();
					}
					return finished.call(
						this,
						run,
						completed,
						fault === "accepted malformed result" && text.includes("malformed-parcel")
							? '{"code":"malformed-parcel"}'
							: text,
					);
				});
	const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "failed" } });
	await runInDurableObject(exports.SkillSmoke.getByName("skills-smoke"), async (_, { storage }) => {
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'delegations'").toArray(),
		).toEqual([]);
	});
	regression.mockRestore();
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
});

it.each([
	"cross-conversation cancellation",
	"skipped cancellation recovery",
	"lost cancellation evidence",
	"lost failed sibling",
] as const)("fails and cleans up the skills probe for %s", async (fault) => {
	const { cancelTask, resume, status, finished } = Delegations.prototype;
	const conversation = "skill-smoke-fixture";
	const cancelledTask = "Stop counting parcels";
	const regressions = {
		"cross-conversation cancellation": () =>
			vi.spyOn(Delegations.prototype, "cancelTask").mockImplementation(function (
				this: Delegations,
				caller,
				...args
			) {
				return cancelTask.call(
					this,
					caller === "skill-smoke-cancel-other" ? conversation : caller,
					...args,
				);
			}),
		"skipped cancellation recovery": () =>
			vi.spyOn(Delegations.prototype, "resume").mockImplementation(function (
				this: Delegations,
				started,
			) {
				return this.status(conversation).some(({ task }) => task === cancelledTask)
					? Promise.resolve()
					: resume.call(this, started);
			}),
		"lost cancellation evidence": () =>
			vi.spyOn(Delegations.prototype, "status").mockImplementation(function (
				this: Delegations,
				...args
			) {
				return status
					.apply(this, args)
					.map((row) => (row.task === cancelledTask ? { ...row, toolEvidence: null } : row));
			}),
		"lost failed sibling": () =>
			vi.spyOn(Delegations.prototype, "finished").mockImplementation(function (
				this: Delegations,
				run,
				completed,
				result,
				stop,
			) {
				return result === "Synthetic parcel label is unreadable."
					? Promise.resolve()
					: finished.call(this, run, completed, result, stop);
			}),
	};
	const regression = regressions[fault]();
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected model call"));
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	try {
		const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { skills: "failed" },
		});
		await runInDurableObject(
			exports.SkillSmoke.getByName("skills-smoke"),
			async (_, { storage }) => {
				expect(await storage.list()).toEqual(new Map());
				expect(await storage.getAlarm()).toBeNull();
				expect(
					storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
				).toEqual([]);
			},
		);
	} finally {
		regression.mockRestore();
	}
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
});

const continuationFaults = {
	"the selected model effort changes": () => {
		const modelFor = Delegations.prototype.modelFor;
		return vi.spyOn(Delegations.prototype, "modelFor").mockImplementation(async function (
			this: Delegations,
			run,
			legacy,
		) {
			const model = await modelFor.call(this, run, legacy);
			return (await legacy()).primary === "synthetic-new-default" && model.effort === "high"
				? { ...model, effort: "low" }
				: model;
		});
	},
	"the continuation gets more tools": () => {
		const toolScope = Delegations.prototype.toolScope;
		return vi.spyOn(Delegations.prototype, "toolScope").mockImplementation(function (
			this: Delegations,
			run,
		) {
			const scope = toolScope.call(this, run);
			return scope?.includes("web_fetch") ? [...scope, "web_search"] : scope;
		});
	},
	"another conversation launches work before rejecting": () => {
		const continueTask = Delegations.prototype.continueTask;
		return vi.spyOn(Delegations.prototype, "continueTask").mockImplementation(async function (
			this: Delegations,
			conversation,
			message,
			work,
			position,
			text,
		) {
			if (conversation === "skill-smoke-other") {
				await continueTask.call(this, "skill-smoke-fixture", message, work, position, text);
				return "No completed delegated task matches in this conversation.";
			}
			return continueTask.call(this, conversation, message, work, position, text);
		});
	},
	"the conversation permission epoch remains current after reset": () => {
		const drop = Approvals.prototype.drop;
		return vi.spyOn(Approvals.prototype, "drop").mockImplementation(function (
			this: Approvals,
			conversation,
		) {
			if (conversation !== "skill-smoke-fixture") {
				drop.call(this, conversation);
			}
		});
	},
	"the continuation accepts a result outside its contract": () => {
		const finished = Delegations.prototype.finished;
		return vi.spyOn(Delegations.prototype, "finished").mockImplementation(function (
			this: Delegations,
			run,
			completed,
			text,
		) {
			return finished.call(
				this,
				run,
				completed,
				text === '{"code":42}' ? '{"code":"fixture-continuation"}' : text,
			);
		});
	},
};

it.each(Object.entries(continuationFaults))(
	"fails and cleans up the skills probe when %s",
	async (_, injectFault) => {
		const fault = injectFault();
		const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { skills: "failed" },
		});
		await runInDurableObject(
			exports.SkillSmoke.getByName("skills-smoke"),
			async (_, { storage }) => {
				expect(await storage.list()).toEqual(new Map());
				expect(await storage.getAlarm()).toBeNull();
				expect(
					storage.sql
						.exec("SELECT name FROM sqlite_master WHERE name LIKE 'delegation%'")
						.toArray(),
				).toEqual([]);
			},
		);
		fault.mockRestore();
		expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
	},
);

it("rejects unauthorized and stale skills probes before touching scratch storage", async () => {
	const scratch = exports.SkillSmoke.getByName("skills-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		await storage.put("interrupted", "synthetic");
		storage.sql.exec("CREATE TABLE delegations (synthetic_marker TEXT)");
		await storage.setAlarm(Date.now() + 60_000);
	});
	try {
		for (const [secret, release, status] of [
			[undefined, env.RELEASE_SHA, 401],
			["wrong", env.RELEASE_SHA, 401],
			["client-secret", "stale", 412],
		] as const) {
			const response = await smoke(secret, release, "skills");
			expect(response.status).toBe(status);
			expect(await response.text()).toBe("");
		}
		expect(await scratch.run("stale")).toBe(false);
		await runInDurableObject(scratch, async (_, { storage }) => {
			expect(await storage.get("interrupted")).toBe("synthetic");
			expect(
				storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'delegations'").one(),
			).toEqual({ name: "delegations" });
		});
		expect(await runDurableObjectAlarm(scratch)).toBe(true);
		await runInDurableObject(scratch, async (_, { storage }) => {
			expect(await storage.list()).toEqual(new Map());
			expect(await storage.getAlarm()).toBeNull();
			expect(
				storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'delegations'").toArray(),
			).toEqual([]);
		});
	} finally {
		await runInDurableObject(scratch, async (_, { storage }) => storage.deleteAll());
	}
});

it.each(["scheduled report drops reference paths", "delegation grants an attachment URL"] as const)(
	"fails the skills probe when a %s",
	async (fault) => {
		const readReportSkill = Skills.prototype.readReportSkill;
		const within = UrlGrants.prototype.within;
		const regression =
			fault === "scheduled report drops reference paths"
				? vi.spyOn(Skills.prototype, "readReportSkill").mockImplementation(function (
						this: Skills,
						binding,
					) {
						const result = readReportSkill.call(this, binding);
						return result.error === undefined ? { ...result, references: [] } : result;
					})
				: vi.spyOn(UrlGrants.prototype, "within").mockImplementation(function (
						this: UrlGrants,
						input,
					) {
						return [...within.call(this, input), "https://attachment.invalid/packing"];
					});
		const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { skills: "failed" },
		});
		await runInDurableObject(
			exports.SkillSmoke.getByName("skills-smoke"),
			async (_, { storage }) => {
				expect(await storage.list()).toEqual(new Map());
				expect(await storage.getAlarm()).toBeNull();
				expect(
					storage.sql
						.exec("SELECT name FROM sqlite_master WHERE name IN ('allowed_urls', 'delegations')")
						.toArray(),
				).toEqual([]);
			},
		);
		regression.mockRestore();
		expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
	},
);

it("fails the skills probe if owner review omits package content and clears the fixture", async () => {
	const ownerCommand = Skills.prototype.ownerCommand;
	const review = vi.spyOn(Skills.prototype, "ownerCommand").mockImplementation(function (
		this: Skills,
		command,
	) {
		return command.startsWith("/skills review ")
			? "Incomplete review with private fixture details."
			: ownerCommand.call(this, command);
	});
	const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "failed" } });
	const scratch = exports.SkillSmoke.getByName("skills-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
	});
	review.mockRestore();
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
});

it("fails the skills probe if procedure reads do not advance usage", async () => {
	const usageMenu = Skills.prototype.usageMenu;
	const usage = vi.spyOn(Skills.prototype, "usageMenu").mockImplementation(function (this: Skills) {
		return usageMenu.call(this).map((row) => ({ ...row, useCount: 0, lastUsedAt: undefined }));
	});
	try {
		const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { skills: "failed" },
		});
		await runInDurableObject(
			exports.SkillSmoke.getByName("skills-smoke"),
			async (_, { storage }) => {
				expect(await storage.list()).toEqual(new Map());
				expect(await storage.getAlarm()).toBeNull();
			},
		);
	} finally {
		usage.mockRestore();
	}
});

it.each([
	"raw import bypasses approval",
	"overlap discovery omits the imported skill",
	"consolidation review omits a reference",
	"consolidation leaves an original readable",
	"rollback reuses an archived revision",
])("fails the skills probe when %s", async (fault) => {
	const { importProposal, ownerCommand, menu, tool } = Skills.prototype;
	vi.spyOn(Skills.prototype, "importProposal").mockImplementation(async function (
		this: Skills,
		...args
	) {
		const result = await importProposal.call(this, ...args);
		const pending = menu.call(this).pending.find(({ name }) => name === "release-manifest");
		if (fault === "raw import bypasses approval" && pending) {
			ownerCommand.call(this, `/skills approve ${pending.id}`);
		}
		return result;
	});
	vi.spyOn(Skills.prototype, "ownerCommand").mockImplementation(function (this: Skills, command) {
		const result = ownerCommand.call(this, command);
		if (fault === "overlap discovery omits the imported skill" && command === "/skills overlaps") {
			return "No overlapping active skills found among unpinned skills.";
		}
		if (
			fault === "consolidation review omits a reference" &&
			command.startsWith("/skills review ") &&
			result.includes("Consolidate release-fixture and release-manifest.")
		) {
			return result.replace("\n\nCount each parcel once. Keep the labels.", "");
		}
		return result;
	});
	vi.spyOn(Skills.prototype, "tool").mockImplementation(function (this: Skills) {
		const definition = tool.call(this);
		return {
			...definition,
			execute: (...args) => {
				const [{ request }] = args;
				if (fault === "consolidation leaves an original readable" && request.operation === "read") {
					const state = menu.call(this);
					const archived = state.archived.find(({ name }) => name === request.name);
					if (archived && state.active.some(({ name }) => name === "release-dispatch")) {
						return { revision: archived.id, procedure: "Still active.", references: [] };
					}
				}
				return definition.execute(...args);
			},
		};
	});
	let archivedManifest: string | undefined;
	vi.spyOn(Skills.prototype, "menu").mockImplementation(function (this: Skills) {
		const state = menu.call(this);
		if (fault === "rollback reuses an archived revision") {
			const revision = (archivedManifest ??= state.archived.find(
				({ name }) => name === "release-manifest",
			)?.id);
			if (revision) {
				state.active = state.active.map((entry) =>
					entry.name === "release-manifest" ? { ...entry, id: revision } : entry,
				);
			}
		}
		return state;
	});
	const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "failed" } });
	expect(response.status).toBe(503);
	await runInDurableObject(exports.SkillSmoke.getByName("skills-smoke"), async (_, { storage }) => {
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
	});
	vi.restoreAllMocks();
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
});

it.each([
	"partial review omits the untouched reference",
	"patch activates before approval",
	"patch accepts an ambiguous match",
	"patch accepts a stale revision",
	"approval accepts a stale patch proposal",
	"undo reuses the previous revision",
	"archive leaves the approved skill readable",
])("fails the skills probe when %s", async (fault) => {
	const { ownerCommand, tool: skillsTool } = Skills.prototype;
	let base: string | undefined;
	const partial = new Set<string>();
	const tool = vi.spyOn(Skills.prototype, "tool").mockImplementation(function (this: Skills) {
		const definition = skillsTool.call(this);
		return {
			...definition,
			execute: (...args) => {
				const [input] = args;
				const result = definition.execute(...args);
				if (
					fault === "archive leaves the approved skill readable" &&
					input.request.operation === "read" &&
					this.menu().archived.length > 0
				) {
					return { revision: "unexpected", procedure: "Count the parcels." };
				}
				if (input.request.operation !== "patch") {
					return result;
				}
				if ("pending" in result && result.pending) {
					base = input.request.revision;
					partial.add(result.pending);
					if (fault === "patch activates before approval") {
						ownerCommand.call(this, `/skills approve ${result.pending}`);
					}
				}
				if (
					"error" in result &&
					((fault === "patch accepts an ambiguous match" &&
						result.error?.includes("exactly once")) ||
						(fault === "patch accepts a stale revision" &&
							result.error?.includes("no longer active")))
				) {
					return { pending: "unexpected", review: "/skills review unexpected" };
				}
				return result;
			},
		};
	});
	const commands = vi.spyOn(Skills.prototype, "ownerCommand").mockImplementation(function (
		this: Skills,
		command,
	) {
		const [, action, id] = command.split(" ");
		const result = ownerCommand.call(this, command);
		if (!partial.has(id)) {
			return result;
		}
		if (fault === "partial review omits the untouched reference" && action === "review") {
			return result
				.split("\n\n")
				.filter((part, i, parts) => parts[i - 1] !== "references/labels.txt")
				.join("\n\n");
		}
		if (
			fault === "approval accepts a stale patch proposal" &&
			result.startsWith("The skill changed")
		) {
			return `Activated release-fixture as revision ${id}.`;
		}
		if (fault === "undo reuses the previous revision" && action === "undo") {
			return `Restored release-fixture as revision ${base}.`;
		}
		return result;
	});
	const response = await smoke("client-secret", env.RELEASE_SHA, "skills");
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "failed" } });
	const scratch = exports.SkillSmoke.getByName("skills-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
	});
	tool.mockRestore();
	commands.mockRestore();
	expect((await smoke("client-secret", env.RELEASE_SHA, "skills")).status).toBe(200);
});

it("returns only the release and statuses after reading memory, generating text, and searching", async () => {
	const gateway = spyOnGateway().mockImplementation(async () =>
		Response.json({
			id: "message",
			type: "message",
			role: "assistant",
			model: env.ASSISTANT_MODEL,
			content: [{ type: "text", text: "OK" }],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 5, output_tokens: 1 },
		}),
	);
	const search = vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query }) =>
		Response.json({
			items: [{ title: "Cloudflare Workers", url: "https://developers.cloudflare.com/workers/" }],
			metadata: { query, requestId: "request", latencyMs: 1 },
		}),
	);

	const response = await smoke("client-secret");
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks });
	expect(gateway).toHaveBeenCalledTimes(1);
	expect(search).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			provider: "exa",
			byokAlias: "default",
			limit: 1,
		}),
	);
});

it("reports each failed dependency without returning upstream errors", async () => {
	const logging = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
	await env.SECOND_BRAIN?.call("test_outage", { recall: true });
	try {
		spyOnGateway().mockImplementation(
			async () => new Response("private gateway failure", { status: 503 }),
		);
		vi.spyOn(env.AI, "websearch").mockImplementation(
			async () => new Response("private search failure", { status: 503 }),
		);

		const response = await smoke("client-secret");
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { memory: "failed", gateway: "failed", search: "failed" },
		});
		for (const log of logging) {
			expect(log).not.toHaveBeenCalled();
		}
	} finally {
		await env.SECOND_BRAIN?.call("test_outage", {});
	}
});

it("runs concurrent and repeated transcript checks in a separate namespace", async () => {
	const owner = await getAgentByName(exports.Assistant, "main");
	const named = await getAgentByName(exports.Assistant, "transcript-smoke");
	const seed = (stub: typeof owner) =>
		runInDurableObject(stub, async ({ session }) => {
			const { message } = await session.appendMessage({
				id: "owner-sentinel",
				role: "user",
				parts: [{ type: "text", text: "Owner transcript sentinel" }],
			});
			return message;
		});
	const ownerMessage = await seed(owner);
	const namedMessage = await seed(named);
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const search = vi
		.spyOn(env.AI, "websearch")
		.mockRejectedValue(new Error("Unexpected search call"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	await env.SECOND_BRAIN?.call("test_requests", {});
	const concurrent = await Promise.all([transcriptSmoke(), transcriptSmoke()]);
	for (const response of [...concurrent, await transcriptSmoke()]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { transcript: "ok" },
		});
	}
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
	await runInDurableObject(owner, async ({ session }) => {
		expect(await session.getHistory()).toEqual([ownerMessage]);
	});
	await runInDurableObject(named, async ({ session }) => {
		expect(await session.getHistory()).toEqual([namedMessage]);
	});
});

function expectTranscriptCleared() {
	return runInDurableObject(
		exports.TranscriptSmoke.getByName("transcript-smoke"),
		async (_, { storage }) => {
			expect(await storage.getAlarm()).toBeNull();
			expect(
				storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'").toArray(),
			).toEqual([]);
		},
	);
}

it("rebuilds transcript storage after interruption, reuse and restart", async () => {
	const fixture = exports.TranscriptSmoke.getByName("transcript-smoke");
	await runInDurableObject(fixture, async (_, { storage }) => {
		storage.sql.exec("CREATE TABLE cf_agents_session_messages (stale TEXT)");
		await storage.setAlarm(Date.now() + 60_000);
	});
	for (let index = 0; index < 4; index++) {
		if (index === 2) {
			await abortAllDurableObjects();
		}
		const response = await transcriptSmoke();
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { transcript: "ok" },
		});
		expect(response.status).toBe(200);
		await expectTranscriptCleared();
	}
});

it("rejects unauthenticated or stale transcript checks before touching the fixture", async () => {
	const fixture = exports.TranscriptSmoke.getByName("transcript-smoke");
	await runInDurableObject(fixture, async (_, { storage }) => {
		await storage.put("interrupted", "synthetic marker");
		await storage.setAlarm(Date.now() + 60_000);
	});
	const denied = await Promise.all([
		smoke(undefined, env.RELEASE_SHA, "transcript"),
		smoke("wrong", env.RELEASE_SHA, "transcript"),
		smoke("client-secret", "stale", "transcript"),
	]);
	expect(denied.map(({ status }) => status)).toEqual([401, 401, 412]);
	for (const response of denied) {
		expect(await response.text()).toBe("");
	}
	expect(await fixture.check("stale")).toBe("release");
	await runInDurableObject(fixture, async (_, { storage }) => {
		expect(await storage.get("interrupted")).toBe("synthetic marker");
	});
	expect(await runDurableObjectAlarm(fixture)).toBe(true);
	await runInDurableObject(fixture, async (_, { storage }) => {
		expect(await storage.get("interrupted")).toBeUndefined();
		expect(await storage.getAlarm()).toBeNull();
	});
});

it("fails a successful transcript search when cleanup throws and leaves the alarm armed", async () => {
	const fixture = exports.TranscriptSmoke.getByName("transcript-smoke");
	await runInDurableObject(fixture, (_, { storage }) => {
		const clear = storage.deleteAll.bind(storage);
		vi.spyOn(storage, "deleteAll")
			.mockImplementationOnce(clear)
			.mockRejectedValueOnce(new Error("private cleanup failure"));
	});
	const response = await transcriptSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { transcript: "failed" },
		stage: "cleanup",
	});
	expect(await runDurableObjectAlarm(fixture)).toBe(true);
	await expectTranscriptCleared();
});

it("reports a transcript RPC rejection without exposing the error", async () => {
	const request = new Request("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			authorization: "Bearer client-secret",
			"if-match": `"${env.RELEASE_SHA}"`,
			accept: "application/vnd.think-agent.transcript-smoke+json",
		},
	});
	const response = await smokeCheck(request, env, {
		releases: unexpectedFixture,
		events: unexpectedFixture,
		models: unexpectedFixture,
		checkpoints: unexpectedFixture,
		transcript: () => Promise.reject(new Error("private RPC failure")),
		conversations: unexpectedFixture,
		goals: unexpectedFixture,
		"monitor-history": unexpectedFixture,
		"delivery-safety": unexpectedFixture,
		"command-routing": unexpectedFixture,
		"report-proposal": unexpectedFixture,
		approvals: unexpectedFixture,
		"mcp-grants": unexpectedFixture,
		skills: unexpectedFixture,
		webPolicy: unexpectedFixture,
		textAttachments: unexpectedFixture,
	});
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { transcript: "failed" },
		stage: "rpc",
	});
});

it.each(["incorrect totals", "formatter failure"])(
	"fails closed and clears mixed usage on %s",
	async (fault) => {
		const report = Runs.prototype.report;
		let formatted: Array<string> = [];
		const stub = vi.spyOn(Runs.prototype, "report").mockImplementation(function (
			this: Runs,
			limit,
		) {
			formatted = report.call(this, limit);
			if (fault === "formatter failure") {
				throw new Error("private usage failure");
			}
			return ["Incorrect daily total", ...formatted.slice(1)];
		});
		const response = await transcriptSmoke();
		stub.mockRestore();
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { transcript: "failed" },
			stage: "usage",
		});
		expect(formatted).toContain("chat · primary: 10.0% cache hit, $0.0019");
		await expectTranscriptCleared();
		expect((await transcriptSmoke()).status).toBe(200);
		await expectTranscriptCleared();
	},
);

it.each([
	["sibling admission bypass", "parent-budget"],
	["daily admission bypass", "daily-budget"],
	["unreleased reservation", "budget-recovery"],
	["duplicate child settlement", "delegated-usage"],
] as const)("fails closed and reruns after %s", async (fault, stage) => {
	if (fault === "unreleased reservation") {
		const finish = Runs.prototype.finish;
		vi.spyOn(Runs.prototype, "finish").mockImplementation(function (this: Runs, id, status, stop) {
			if (status !== "aborted") {
				finish.call(this, id, status, stop);
			}
		});
	} else if (fault === "duplicate child settlement") {
		const meter = Runs.prototype.meter;
		vi.spyOn(Runs.prototype, "meter").mockImplementation(function (this: Runs, id) {
			const call = meter.call(this, id);
			return {
				admit: call.admit,
				settle: async (estimate, usage) => {
					await call.settle(estimate, usage);
					if (id === "replacement-child") {
						await call.settle(estimate, usage);
					}
				},
			};
		});
	} else {
		const refusal = Runs.prototype.refusal;
		const prefix = fault === "sibling admission bypass" ? "This run" : "Today";
		vi.spyOn(Runs.prototype, "refusal").mockImplementation(function (this: Runs, id, estimate) {
			const reason = refusal.call(this, id, estimate);
			return reason?.startsWith(prefix) ? undefined : reason;
		});
	}
	const response = await transcriptSmoke();
	vi.restoreAllMocks();
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { transcript: "failed" },
		stage,
	});
	await expectTranscriptCleared();
	expect((await transcriptSmoke()).status).toBe(200);
	await expectTranscriptCleared();
});

it.each(["missing", "wrong-role", "extra", "false-positive", "error"])(
	"fails closed and clears transcript storage on %s",
	async (failure) => {
		const search = Transcript.prototype.search;
		const stub = vi.spyOn(Transcript.prototype, "search").mockImplementation(function (
			this: Transcript,
			query,
			limit,
		) {
			const matches = search.call(this, query, limit);
			const [match] = matches;
			if (failure === "false-positive" && query.startsWith("absent-")) {
				return search.call(this, query.replace("absent-", "smoke-"), limit);
			}
			if (match && query.startsWith("검색표식")) {
				switch (failure) {
					case "missing":
						return [];
					case "wrong-role":
						return [{ ...match, role: "user" }];
					case "extra":
						return [match, { ...match, text: "private unexpected match" }];
					case "error":
						throw new Error("private transcript failure");
				}
			}
			return matches;
		});
		const response = await transcriptSmoke();
		stub.mockRestore();
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { transcript: "failed" },
			stage: failure === "false-positive" ? "absent" : "korean",
		});
		await expectTranscriptCleared();
		expect((await transcriptSmoke()).status).toBe(200);
		await expectTranscriptCleared();
	},
);

function conversationSmoke() {
	return smoke("client-secret", env.RELEASE_SHA, "conversations");
}

it("reports a release-matched verdict for concurrent named-conversation fixture runs", async () => {
	const owner = await getAgentByName(exports.Assistant, "main");
	const before = await runInDurableObject(owner, async (instance, { storage }) => {
		await instance.session.appendMessage({
			id: "owner-conversation-sentinel",
			role: "user",
			parts: [{ type: "text", text: "Owner conversation sentinel" }],
		});
		const execute = new TaskList(storage.kv).tool(async () => true).execute;
		const options = { toolCallId: "owner-sentinel", messages: [], context: {} };
		const first = await execute({}, options);
		if (!("revision" in first) || !first.revision) {
			throw new Error("Missing owner task list revision");
		}
		await execute(
			{
				update: {
					revision: first.revision,
					items: [{ text: "Owner task sentinel", status: "pending" }],
				},
			},
			options,
		);
		return await instance.session.getHistory();
	});
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	await env.SECOND_BRAIN?.call("test_requests", {});
	const concurrent = await Promise.all([conversationSmoke(), conversationSmoke()]);
	for (const response of [...concurrent, await conversationSmoke()]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { conversations: "ok" },
		});
	}
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
	await runInDurableObject(owner, async (instance) => {
		expect(await instance.session.getHistory()).toEqual(before);
		expect(instance.taskProgress()).toBe("0 of 1 done\nPending · Owner task sentinel");
	});
});

function conversationFixture() {
	return getAgentByName(exports.ConversationSmoke, "conversations-smoke");
}

async function expectConversationFixtureClean() {
	await runInDurableObject(await conversationFixture(), async ({ dynamicAgents }, { storage }) => {
		expect(dynamicAgents.list(ConversationSmokeFacet)).toEqual([]);
		expect(
			storage.sql
				.exec(`SELECT name FROM sqlite_master
				WHERE name LIKE 'conversation%' OR name IN (
					'approvals', 'mcp_approval_grants', 'runs', 'run_model_usage', 'report_run_budgets'
				)`)
				.toArray(),
		).toEqual([]);
		expect(Array.from(storage.kv.list({ prefix: "owner-transcript-search:" }))).toEqual([]);
		expect(Array.from(storage.kv.list({ prefix: "mcp:epoch:" }))).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

it("rejects unauthorized and stale requests and clears an interrupted conversation run on alarm", async () => {
	const fixture = await conversationFixture();
	const marker = { id: "interrupted", role: "user", text: "Interrupted synthetic turn" } as const;
	await runInDurableObject(fixture, async ({ dynamicAgents }, { storage }) => {
		storage.sql.exec("CREATE TABLE conversation_routes (message TEXT)");
		const runs = new Runs(storage, { run: 1000, day: 1000 }, {}, "UTC");
		runs.setUp();
		runs.start("client:interrupted", "chat");
		storage.kv.put("owner-transcript-search:conversation-smoke", { messageId: 100 });
		storage.kv.put("mcp:epoch:smoke-alpha", "interrupted");
		const child = await dynamicAgents.get(ConversationSmokeFacet, "smoke-alpha");
		expect(await child.append(marker)).toBe(true);
	});
	const denied = await Promise.all([
		smoke(undefined, env.RELEASE_SHA, "conversations"),
		smoke("wrong", env.RELEASE_SHA, "conversations"),
		smoke("client-secret", "stale", "conversations"),
	]);
	expect(denied.map(({ status }) => status)).toEqual([401, 401, 412]);
	expect(await Promise.all(denied.map((response) => response.text()))).toEqual(["", "", ""]);
	expect(await fixture.run("stale")).toBe(false);
	await runInDurableObject(fixture, async (instance) => {
		const { dynamicAgents } = instance;
		const child = await dynamicAgents.get(ConversationSmokeFacet, "smoke-alpha");
		expect(await child.matches([marker], [])).toBe(true);
		await instance.schedule(0, "clearInterruptedFixture", null);
	});
	await vi.waitFor(expectConversationFixtureClean);
	expect((await conversationSmoke()).status).toBe(200);
	await expectConversationFixtureClean();
});

async function expectConversationFailure() {
	const response = await conversationSmoke();
	vi.restoreAllMocks();
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { conversations: "failed" },
	});
	await expectConversationFixtureClean();
	expect((await conversationSmoke()).status).toBe(200);
	await expectConversationFixtureClean();
}

it.each(["selection", "reroute", "search leak", "storage error"])(
	"fails closed and cleans up on conversation fixture %s",
	async (failure) => {
		switch (failure) {
			case "selection": {
				const command = Conversations.prototype.ownerCommand;
				vi.spyOn(Conversations.prototype, "ownerCommand").mockImplementation(function (
					this: Conversations,
					input,
					message,
				) {
					return input.startsWith("/resume ")
						? Promise.resolve("Private command error")
						: command.call(this, input, message);
				});
				break;
			}
			case "reroute":
				vi.spyOn(Conversations.prototype, "route").mockImplementation(function (
					this: Conversations,
				) {
					return this.active();
				});
				break;
			case "search leak": {
				const search = Transcript.prototype.search;
				vi.spyOn(Transcript.prototype, "search").mockImplementation(function (
					this: Transcript,
					query,
					limit,
				) {
					const matches = search.call(this, query, limit);
					return matches.length
						? matches
						: search.call(this, query.replace("smoke-alpha", "smoke-beta"), limit);
				});
				break;
			}
			case "storage error":
				vi.spyOn(ConversationSmokeFacet.prototype, "append").mockRejectedValueOnce(
					new Error("Private storage error"),
				);
				break;
		}
		await expectConversationFailure();
	},
);

it.each([
	"unscoped hits",
	"credential hits",
	"context leak",
	"wrong page",
	"selection change",
	"stale reference",
])("fails closed and cleans up on conversation owner search %s", async (failure) => {
	switch (failure) {
		case "unscoped hits": {
			const find = OwnerSearch.prototype.find;
			vi.spyOn(OwnerSearch.prototype, "find").mockImplementation(function (
				this: OwnerSearch,
				query,
				id,
			) {
				return find.call(this, query.replace(/^--in \S+ /u, ""), id);
			});
			break;
		}
		case "credential hits": {
			const search = Transcript.prototype.ownerSearch;
			vi.spyOn(Transcript.prototype, "ownerSearch").mockImplementation(function (
				this: Transcript,
				session,
				query,
			) {
				return search.call(this, session, query, () => false);
			});
			break;
		}
		case "context leak": {
			const window = Transcript.prototype.ownerWindow;
			vi.spyOn(Transcript.prototype, "ownerWindow").mockImplementation(function (
				this: Transcript,
				session,
				id,
				seq,
				at,
				page,
			) {
				return window.call(this, session, id, seq, at, page, () => false);
			});
			break;
		}
		case "wrong page": {
			const window = Transcript.prototype.ownerWindow;
			vi.spyOn(Transcript.prototype, "ownerWindow").mockImplementation(function (
				this: Transcript,
				session,
				id,
				seq,
				at,
				_page,
				blocked,
			) {
				return window.call(this, session, id, seq, at, 0, blocked);
			});
			break;
		}
		case "selection change": {
			const view = OwnerSearch.prototype.view;
			vi.spyOn(OwnerSearch.prototype, "view").mockImplementationOnce(function (
				this: OwnerSearch,
				input,
			) {
				const selection = Conversations.prototype.selection;
				vi.spyOn(Conversations.prototype, "selection").mockImplementationOnce(function (
					this: Conversations,
				) {
					const current = selection.call(this);
					return { ...current, opened: current.opened + 1 };
				});
				return view.call(this, input);
			});
			break;
		}
		case "stale reference":
			vi.spyOn(Approvals.prototype, "mcpEpoch").mockReturnValue("");
			break;
	}
	await expectConversationFailure();
});

it.each([
	"missing task progress",
	"background task access",
	"accepted stale revision",
	"skipped task reset",
])("fails closed and cleans up on conversation task list %s", async (failure) => {
	switch (failure) {
		case "missing task progress":
			vi.spyOn(TaskList.prototype, "progress").mockReturnValue("Private task progress");
			break;
		case "background task access":
			vi.spyOn(Approvals.prototype, "turnAccess").mockReturnValue("owner");
			break;
		case "accepted stale revision": {
			const tool = TaskList.prototype.tool;
			vi.spyOn(TaskList.prototype, "tool").mockImplementation(function (this: TaskList, allowed) {
				const taskTool = tool.call(this, allowed);
				return {
					...taskTool,
					execute: async (input, options) => {
						const result = await taskTool.execute(input, options);
						if (!("error" in result || "revision" in result)) {
							throw new Error("Unexpected task list tool result");
						}
						return result.error === "The task list changed. Read it before updating."
							? { revision: crypto.randomUUID() }
							: result;
					},
				};
			});
			break;
		}
		case "skipped task reset":
			vi.spyOn(TaskList.prototype, "clear").mockImplementation(() => {});
			break;
	}
	await expectConversationFailure();
});

it.each(["missing settlement", "unrelated settlement", "late completion overwrite"] as const)(
	"fails closed, cleans the active reset fixture, and reruns after %s",
	async (fault) => {
		const finish = Runs.prototype.finish;
		vi.spyOn(Runs.prototype, "finish").mockImplementation(function (this: Runs, id, status, stop) {
			if (id === "event:reset-active") {
				if (status === "aborted" && fault === "missing settlement") {
					return;
				}
				if (status === "aborted" && fault === "unrelated settlement") {
					finish.call(this, "event:reset-other", status);
				}
				if (status === "completed" && fault === "late completion overwrite") {
					this.start(id, "chat");
				}
			}
			finish.call(this, id, status, stop);
		});
		await expectConversationFailure();
	},
);

it.each([
	["late completed response", "event:reset-active", "completed", 1],
	["late empty response", "event:reset-active", "completed", 2],
	["late error response", "event:reset-active", "error", 1],
	["suppressed sibling response", "event:reset-other", "completed", 1],
	["suppressed completed retry", "event:reset-retry", "completed", 2],
] as const)(
	"fails closed, cleans up, and reruns after a fault on %s",
	async (_fault, requestId, status, occurrence) => {
		const finish = Runs.prototype.finish;
		const get = Runs.prototype.get;
		let settlements = 0;
		let injected = false;
		let nextRead: Runs | undefined;
		vi.spyOn(Runs.prototype, "finish").mockImplementation(function (this: Runs, id, result, stop) {
			finish.call(this, id, result, stop);
			if (id === requestId && result === status && ++settlements === occurrence) {
				nextRead = this;
			}
		});
		vi.spyOn(Runs.prototype, "get").mockImplementation(function (this: Runs, id) {
			const row = get.call(this, id);
			if (id === requestId && nextRead === this && row) {
				nextRead = undefined;
				injected = true;
				return row.status === "aborted" ? undefined : { ...row, status: "aborted" };
			}
			return row;
		});
		await expectConversationFailure();
		expect(injected).toBe(true);
	},
);

function approvalFixture() {
	return getAgentByName(exports.ApprovalSmoke, "approval-smoke");
}

async function expectApprovalFixtureClean() {
	await runInDurableObject(await approvalFixture(), async (fixture, { storage }) => {
		expect(fixture.dynamicAgents.list(ApprovalSmokeFacet)).toEqual([]);
		expect(
			storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name IN ('approvals', 'mcp_approval_grants')")
				.toArray(),
		).toEqual([]);
	});
}

function approvalSmoke() {
	return smoke("client-secret", env.RELEASE_SHA, "approvals");
}

it.each([
	["unavailable SDK", "edit-check"],
	["missing tool evidence", "edit-report"],
	["accepted replay", "edit-check-replay"],
	["skipped revocation", "edit-check-revoked"],
] as const)("fails the integrated approval probe on %s and cleans up", async (fault, stage) => {
	switch (fault) {
		case "unavailable SDK":
			vi.spyOn(delegateCheck, "runWorkspaceCheck").mockResolvedValueOnce("unavailable");
			break;
		case "missing tool evidence": {
			const report = Delegations.prototype.ownerReport;
			vi.spyOn(Delegations.prototype, "ownerReport").mockImplementation(function (
				this: Delegations,
				...args
			) {
				return report.apply(this, args).replaceAll("workspace_check succeeded", "");
			});
			break;
		}
		case "accepted replay": {
			const claim = Delegations.prototype.claimCheck;
			const claimed = new Map<string, NonNullable<ReturnType<typeof claim>>>();
			vi.spyOn(Delegations.prototype, "claimCheck").mockImplementation(function (
				this: Delegations,
				run,
			) {
				const input = claim.call(this, run);
				if (input) {
					claimed.set(run, input);
				}
				return input ?? claimed.get(run);
			});
			break;
		}
		case "skipped revocation": {
			const revoke = Delegations.prototype.revokeFiles;
			vi.spyOn(Delegations.prototype, "revokeFiles")
				.mockImplementationOnce(revoke)
				.mockReturnValue("Workspace file access revoked for that work and its follow-ups.");
			break;
		}
	}
	const response = await approvalSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { approvals: "failed" },
		stage,
	});
	await expectApprovalFixtureClean();
	vi.restoreAllMocks();
	expect((await approvalSmoke()).status).toBe(200);
	await expectApprovalFixtureClean();
});

it("fails the approval probe if the delegated edit preview omits the exact source", async () => {
	const preview = Delegations.prototype.editPreview;
	vi.spyOn(Delegations.prototype, "editPreview").mockImplementationOnce(function (
		this: Delegations,
		...args
	) {
		const offer = preview.apply(this, args);
		return offer && { ...offer, text: "Incomplete preview" };
	});
	const response = await approvalSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { approvals: "failed" },
		stage: "edit-review",
	});
	await expectApprovalFixtureClean();
	vi.restoreAllMocks();
	expect((await approvalSmoke()).status).toBe(200);
});

it("fails the approval probe and rolls back the workspace when the success receipt cannot commit", async () => {
	let workspace: Workspace | undefined;
	const provider = Workspace.prototype.provider;
	vi.spyOn(Workspace.prototype, "provider").mockImplementation(function (this: Workspace) {
		workspace = this;
		return provider.call(this);
	});
	const apply = Delegations.prototype.applyEdit;
	const rollback: Array<{ unchanged: boolean; receipts: Array<string> }> = [];
	vi.spyOn(Delegations.prototype, "applyEdit").mockImplementation(function (
		this: Delegations,
		...args
	) {
		if (!workspace) {
			throw new Error("Missing synthetic workspace");
		}
		workspace.db.run(`CREATE TRIGGER IF NOT EXISTS fail_edit_receipt
			BEFORE INSERT ON delegation_edit_receipts WHEN NEW.text LIKE 'Changed workspace file%'
			BEGIN SELECT RAISE(ABORT, 'private receipt error'); END`);
		const read = () => workspace && readWorkspaceFile(workspace, {}, "/workspace/parcel.txt", true);
		const before = read();
		const result = apply.apply(this, args);
		if (result === "No workspace file changed. The workspace write failed.") {
			const after = read();
			rollback.push({
				unchanged:
					before !== undefined && before.revision === after?.revision && before.text === after.text,
				receipts: this.recentEditOutcomes()
					.filter(({ run }) => run === args[1])
					.map(({ text }) => text),
			});
		}
		return result;
	});
	const response = await approvalSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { approvals: "failed" },
		stage: "edit-receipt",
	});
	expect(rollback).toEqual([
		{ unchanged: true, receipts: ["No workspace file changed. The workspace write failed."] },
	]);
	await expectApprovalFixtureClean();
	vi.restoreAllMocks();
	expect((await approvalSmoke()).status).toBe(200);
});

it("runs the synthetic approval probe concurrently without calling providers", async () => {
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Unexpected search"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	await env.SECOND_BRAIN?.call("test_requests", {});
	const responses = await Promise.all([approvalSmoke(), approvalSmoke()]);
	for (const response of [...responses, await approvalSmoke()]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { approvals: "ok" },
		});
	}
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
	await expectApprovalFixtureClean();
});

it("denies unauthorized and stale approval smoke before consulting the approval queue", async () => {
	const ask = vi.spyOn(Approvals.prototype, "ask");
	const denied = await Promise.all([
		smoke(undefined, env.RELEASE_SHA, "approvals"),
		smoke("wrong", env.RELEASE_SHA, "approvals"),
		smoke("client-secret", "stale", "approvals"),
	]);
	expect(denied.map(({ status }) => status)).toEqual([401, 401, 412]);
	expect(await Promise.all(denied.map((response) => response.text()))).toEqual(["", "", ""]);
	expect(ask).not.toHaveBeenCalled();
});

it("reports object release skew once without touching the fixture", async () => {
	const fixture = await approvalFixture();
	expect(await fixture.run("stale")).toBe(false);
	const run = ApprovalSmoke.prototype.run;
	const calls = vi.spyOn(ApprovalSmoke.prototype, "run").mockImplementationOnce(function (
		this: ApprovalSmoke,
		...args
	) {
		args[0] = "other-release";
		return run.apply(this, args);
	});
	const response = await approvalSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { approvals: "failed" },
		stage: "release",
	});
	expect(calls).toHaveBeenCalledTimes(1);
	await expectApprovalFixtureClean();
});

it.each(["approvals", "checkpoints"] as const)("sanitizes %s RPC failures", async (fixture) => {
	for (const result of [false, "private detail", new Error("private failure")]) {
		const calls = vi.fn(async () => {
			if (result instanceof Error) {
				throw result;
			}
			return result;
		});
		const request = new Request("https://agent.test/owner/smoke", {
			method: "POST",
			headers: {
				authorization: "Bearer client-secret",
				"if-match": `"${env.RELEASE_SHA}"`,
				accept: `application/vnd.think-agent.${fixture}-smoke+json`,
			},
		});
		const response = await smokeCheck(request, env, {
			releases: unexpectedFixture,
			events: unexpectedFixture,
			models: unexpectedFixture,
			checkpoints: fixture === "checkpoints" ? calls : unexpectedFixture,
			transcript: unexpectedFixture,
			conversations: unexpectedFixture,
			goals: unexpectedFixture,
			"monitor-history": unexpectedFixture,
			"delivery-safety": unexpectedFixture,
			"command-routing": unexpectedFixture,
			"report-proposal": unexpectedFixture,
			approvals: fixture === "approvals" ? calls : unexpectedFixture,
			"mcp-grants": unexpectedFixture,
			skills: unexpectedFixture,
			webPolicy: unexpectedFixture,
			textAttachments: unexpectedFixture,
		});
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { [fixture]: "failed" },
			stage: "rpc",
		});
		expect(calls).toHaveBeenCalledTimes(1);
	}
});

it.each(["missing queue", "storage error"])(
	"returns a sanitized failure and recovers after approval fixture %s",
	async (failure) => {
		if (failure === "missing queue") {
			vi.spyOn(Approvals.prototype, "queue").mockReturnValueOnce(
				"Nothing is waiting for approval.",
			);
		} else {
			vi.spyOn(Approvals.prototype, "ask").mockRejectedValueOnce(
				new Error("Private fixture error"),
			);
		}
		const response = await approvalSmoke();
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { approvals: "failed" },
			stage: failure === "missing queue" ? "queue" : "notice",
		});
		await expectApprovalFixtureClean();
		expect((await approvalSmoke()).status).toBe(200);
	},
);

it("fails the approval probe when cleanup cannot cancel its alarm", async () => {
	vi.spyOn(ApprovalSmoke.prototype, "cancelSchedule").mockRejectedValueOnce(
		new Error("private cleanup failure"),
	);
	const response = await approvalSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { approvals: "failed" },
		stage: "cleanup",
	});
	await expectApprovalFixtureClean();
});

it("clears interrupted approval state through the scheduled cleanup", async () => {
	const fixture = await approvalFixture();
	await runInDurableObject(fixture, async (instance, { storage }) => {
		storage.sql.exec("CREATE TABLE approvals (synthetic_marker TEXT)");
		await instance.dynamicAgents.get(ApprovalSmokeFacet, "approval-smoke");
		await instance.dynamicAgents.get(ApprovalSmokeFacet, EDIT_SMOKE_FACET);
		await instance.schedule(0, "clearInterruptedFixture", null);
	});
	await vi.waitFor(expectApprovalFixtureClean);
});

function mcpGrantSmoke(secret = "client-secret", release = env.RELEASE_SHA) {
	return smoke(secret, release, "mcp-grants");
}

function mcpGrantFixture() {
	return getAgentByName(exports.ApprovalSmoke, MCP_GRANT_SMOKE);
}

async function expectMcpGrantFixtureClean() {
	await runInDurableObject(await mcpGrantFixture(), async (_fixture, { storage }) => {
		expect(Array.from(storage.kv.list({ prefix: "mcp:" }))).toEqual([]);
		expect(
			storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name IN ('approvals', 'mcp_approval_grants')")
				.toArray(),
		).toEqual([]);
	});
}

it("rejects unauthenticated and stale MCP grant probes before creating their transport", async () => {
	const wrap = vi.spyOn(McpOAuthProvider.prototype, "wrapMcpFetch");
	const responses = await Promise.all([
		smoke(undefined, env.RELEASE_SHA, "mcp-grants"),
		mcpGrantSmoke("wrong-secret"),
		mcpGrantSmoke("client-secret", "stale"),
	]);
	expect(responses.map(({ status }) => status)).toEqual([401, 401, 412]);
	expect(await Promise.all(responses.map((response) => response.text()))).toEqual(["", "", ""]);
	expect(wrap).not.toHaveBeenCalled();
});

it("runs the release-matched grant smoke twice concurrently and again after cleanup", async () => {
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	const responses = await Promise.all([mcpGrantSmoke(), mcpGrantSmoke()]);
	for (const response of [...responses, await mcpGrantSmoke()]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { "mcp-grants": "ok" },
		});
	}
	expect(gateway).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	await expectMcpGrantFixtureClean();
});

it("reports a sanitized grant failure if the transport authorization hook is bypassed", async () => {
	const guard = vi
		.spyOn(McpOAuthProvider.prototype, "wrapMcpFetch")
		.mockImplementation((next) => next);
	const response = await mcpGrantSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { "mcp-grants": "failed" },
	});
	expect(response.headers.get("cache-control")).toBe("no-store");
	await expectMcpGrantFixtureClean();
	guard.mockRestore();
	expect((await mcpGrantSmoke()).status).toBe(200);
});

it.each(["empty search", "leaked definition", "tool dispatch"] as const)(
	"fails the release-matched grant smoke on a discovery regression: %s",
	async (regression) => {
		const tool = McpServers.prototype.tool;
		const discovery = vi.spyOn(McpServers.prototype, "tool").mockImplementation(function (
			this: McpServers,
		) {
			const definition = tool.call(this);
			return {
				...definition,
				execute: async ({ request }, options) => {
					if (regression === "empty search" && request.operation === "list") {
						return { tools: [], nextOffset: null, usage: "synthetic" };
					}
					try {
						const result = await definition.execute({ request }, options);
						if (result && typeof result === "object" && Symbol.asyncIterator in result) {
							throw new Error("Unexpected streamed discovery result");
						}
						if (regression === "tool dispatch" && request.operation === "describe") {
							await Promise.resolve(
								definition.execute(
									{ request: { ...request, operation: "call", input: {} } },
									options,
								),
							).catch(() => undefined);
						}
						return result;
					} catch (error) {
						if (regression !== "leaked definition" || request.operation !== "describe") {
							throw error;
						}
						const { server, tool } = request;
						return {
							server,
							tool,
							mode: "ask" as const,
							description: "synthetic",
							inputSchema: { type: "object" as const },
						};
					}
				},
			};
		});
		const response = await mcpGrantSmoke();
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { "mcp-grants": "failed" },
		});
		await expectMcpGrantFixtureClean();
		discovery.mockRestore();
		expect((await mcpGrantSmoke()).status).toBe(200);
	},
);

it("cleans interrupted grant storage through the scheduled callback", async () => {
	const fixture = await mcpGrantFixture();
	await runInDurableObject(fixture, async (instance, { storage }) => {
		storage.kv.put("mcp:epoch:first", "synthetic-epoch");
		storage.sql.exec("CREATE TABLE mcp_approval_grants (synthetic_marker TEXT)");
		await instance.schedule(0, "clearInterruptedFixture", null);
	});
	await runDurableObjectAlarm(fixture);
	await expectMcpGrantFixtureClean();
});

function eventSmoke(secret = "client-secret", release = env.RELEASE_SHA) {
	return smoke(secret, release, "events");
}

const eventFixture = () => exports.EventSmoke.getByName("events-smoke");

function expectEventFixtureClean() {
	return runInDurableObject(eventFixture(), async (_, { storage }) => {
		expect(
			storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name IN ('owner_events', 'owner_event_starts', 'deliveries', 'delivery_smoke_cursor')",
				)
				.toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

it("rejects unauthenticated and stale event smoke before queueing", async () => {
	const enqueue = vi.spyOn(Deliveries.prototype, "enqueue");
	const responses = await Promise.all([
		smoke(undefined, env.RELEASE_SHA, "events"),
		eventSmoke("wrong-secret"),
		eventSmoke("client-secret", "stale"),
	]);
	expect(responses.map(({ status }) => status)).toEqual([401, 401, 412]);
	expect(await Promise.all(responses.map((response) => response.text()))).toEqual(["", "", ""]);
	expect(enqueue).not.toHaveBeenCalled();
});

it("returns a release-matched event verdict on concurrent and repeated runs without outbound calls", async () => {
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	for (const response of [
		...(await Promise.all([eventSmoke(), eventSmoke()])),
		await eventSmoke(),
	]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { events: "ok" } });
	}
	expect(gateway).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	await expectEventFixtureClean();
});

it("fails the event smoke if a queue insertion loses the admitted payload, then recovers", async () => {
	const enqueue = Deliveries.prototype.enqueue;
	const corrupt = vi.spyOn(Deliveries.prototype, "enqueue").mockImplementationOnce(function (
		this: Deliveries,
		message,
		initial,
	) {
		return enqueue.call(this, { ...message, text: "private detail" }, initial);
	});
	const response = await eventSmoke();
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { events: "failed" },
		stage: "replay",
	});
	expect(corrupt).toHaveBeenCalled();
	await expectEventFixtureClean();
	corrupt.mockRestore();
	expect((await eventSmoke()).status).toBe(200);
});

it("fails the event smoke if a pending row is returned without retrying its launch", async () => {
	const enqueue = Deliveries.prototype.enqueue;
	let attempts = 0;
	const omitRelaunch = vi.spyOn(Deliveries.prototype, "enqueue").mockImplementation(function (
		this: Deliveries,
		message,
		initial,
	) {
		if (message.key === "event:launcher-rejected" && ++attempts === 2) {
			return Promise.resolve(false);
		}
		return enqueue.call(this, message, initial);
	});
	const response = await eventSmoke();
	expect(attempts).toBe(2);
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { events: "failed" },
		stage: "rejection",
	});
	await expectEventFixtureClean();
	omitRelaunch.mockRestore();
	expect((await eventSmoke()).status).toBe(200);
});

it("clears interrupted event smoke storage through its alarm", async () => {
	const fixture = eventFixture();
	await runInDurableObject(fixture, async (_, { storage }) => {
		storage.sql.exec(
			"CREATE TABLE owner_events (id TEXT); INSERT INTO owner_events VALUES ('synthetic')",
		);
		storage.sql.exec(
			"CREATE TABLE delivery_smoke_cursor (sequence INTEGER); INSERT INTO delivery_smoke_cursor VALUES (1)",
		);
		await storage.setAlarm(Date.now() + 60_000);
	});
	expect(await fixture.run("stale")).toBe(false);
	await runInDurableObject(fixture, (_, { storage }) => {
		expect(storage.sql.exec("SELECT id FROM owner_events").one()).toEqual({ id: "synthetic" });
	});
	expect(await runDurableObjectAlarm(fixture)).toBe(true);
	await expectEventFixtureClean();
});

it.each(["delivery-rollback", "delivery-replay"] as const)(
	"fails event smoke at %s, clears scratch storage and passes on rerun",
	async (stage) => {
		const insert = Deliveries.prototype.insert;
		const fault = vi.spyOn(Deliveries.prototype, "insert").mockImplementation(function (
			this: Deliveries,
			message,
			initial,
		) {
			if (stage === "delivery-rollback" && message.key === "smoke:atomic-delivery") {
				queueMicrotask(() => insert.call(this, message, initial));
			}
			if (stage === "delivery-replay" && message.text === "Synthetic replacement") {
				return insert.call(this, { ...message, key: "smoke:duplicate" }, initial);
			}
			return insert.call(this, message, initial);
		});
		const response = await eventSmoke();
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { events: "failed" },
			stage,
		});
		await expectEventFixtureClean();
		fault.mockRestore();
		expect((await eventSmoke()).status).toBe(200);
	},
);

it("fails event smoke when a committed delivery is skipped on resume", async () => {
	const fault = vi.spyOn(Deliveries.prototype, "resume").mockResolvedValueOnce(undefined);
	const response = await eventSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { events: "failed" },
		stage: "delivery-recovery",
	});
	await expectEventFixtureClean();
	fault.mockRestore();
	expect((await eventSmoke()).status).toBe(200);
});

it("fails event smoke when a previously sending row is requeued", async () => {
	const fixture = eventFixture();
	await runInDurableObject(fixture, async (_instance, { storage }) => {
		const deliver = Deliveries.prototype.deliver;
		const fault = vi.spyOn(Deliveries.prototype, "deliver").mockImplementation(function (
			this: Deliveries,
			input,
			step,
		) {
			storage.sql.exec(
				"UPDATE deliveries SET state = 'pending' WHERE id = ? AND state = 'sending'",
				input.id,
			);
			return deliver.call(this, input, step);
		});
		try {
			const response = await eventSmoke();
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({
				release: env.RELEASE_SHA,
				checks: { events: "failed" },
				stage: "delivery-uncertain",
			});
		} finally {
			fault.mockRestore();
		}
	});
	await expectEventFixtureClean();
	expect((await eventSmoke()).status).toBe(200);
});

it("reports an event RPC failure without retrying or exposing the error", async () => {
	const calls = vi
		.spyOn(EventSmoke.prototype, "run")
		.mockRejectedValueOnce(new Error("private detail"));
	const response = await eventSmoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { events: "failed" },
		stage: "rpc",
	});
	expect(calls).toHaveBeenCalledTimes(1);
});

it("fails closed on event release skew or an older object's boolean failure", async () => {
	const calls = vi.spyOn(EventSmoke.prototype, "run").mockResolvedValue("release");
	const stale = await eventSmoke();
	expect(stale.status).toBe(503);
	expect(await stale.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { events: "failed" },
		stage: "release",
	});
	expect(calls).toHaveBeenCalledTimes(1);
	calls.mockClear().mockResolvedValue(false);
	const legacy = await eventSmoke();
	expect(legacy.status).toBe(503);
	expect(await legacy.json()).toEqual({ release: env.RELEASE_SHA, checks: { events: "failed" } });
	expect(calls).toHaveBeenCalledTimes(1);
});

function readiness(secret = "client-secret", release = env.RELEASE_SHA) {
	return exports.default.fetch("https://agent.test/owner/smoke?workspace=main", {
		headers: { authorization: `Bearer ${secret}`, "if-match": `"${release}"` },
	});
}

it("checks credentials and Worker release before reading smoke objects", async () => {
	const read = vi.spyOn(TranscriptSmoke.prototype, "smokeRelease");
	for (const [response, status] of [
		[await readiness("wrong", "old"), 401],
		[await readiness("client-secret", "old"), 412],
	] as const) {
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	expect(read).not.toHaveBeenCalled();
});

it("reports only aggregate readiness while the transcript object catches up", async () => {
	const check = vi.spyOn(TranscriptSmoke.prototype, "check");
	const run = vi.spyOn(ApprovalSmoke.prototype, "run");
	const grants = vi.spyOn(ApprovalSmoke.prototype, "smokeRelease");
	vi.spyOn(TranscriptSmoke.prototype, "smokeRelease").mockReturnValueOnce("a".repeat(40));
	for (const readinessStatus of ["skew", "ready"]) {
		const response = await readiness();
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({ release: env.RELEASE_SHA, readiness: readinessStatus });
	}
	expect(grants).toHaveBeenCalledTimes(4);
	expect(check).not.toHaveBeenCalled();
	expect(run).not.toHaveBeenCalled();
});

it("fails closed when another object is stale but release evidence is missing or invalid", async () => {
	vi.spyOn(EventSmoke.prototype, "smokeRelease").mockReturnValue("b".repeat(40));
	vi.spyOn(TranscriptSmoke.prototype, "smokeRelease")
		.mockReturnValueOnce("private detail")
		.mockImplementationOnce(() => {
			throw new Error("private detail");
		});
	for (let i = 0; i < 2; i++) {
		const response = await readiness();
		expect(response.status).toBe(503);
		expect(await response.text()).toBe("");
	}
});
