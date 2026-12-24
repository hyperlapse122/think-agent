import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { FallbackCanary, fallbackCanaryCheck } from "../src/fallback-canary.ts";
import { spyOnGateway } from "./harness.ts";

const origin = "https://think.h82.dev";
const path = "/owner/fallback-canary";
const name = "fallback-canary";
const fallback = "@cf/zai-org/glm-5.3";

function invoke({
	secret = "client-secret",
	release = env.RELEASE_SHA,
	url = origin + path,
	method = "POST",
	body,
}: { secret?: string; release?: string; url?: string; method?: string; body?: string } = {}) {
	return exports.default.fetch(url, {
		method,
		body,
		headers: { authorization: `Bearer ${secret}`, "if-match": `"${release}"` },
	});
}

function spyOnWorkersAI() {
	const binding: { run(...args: Parameters<Ai["run"]>): Promise<object> } = env.AI;
	return vi.spyOn(binding, "run");
}

function result(text = "upstream text must stay private") {
	return Response.json({
		model: fallback,
		choices: [
			{ message: { content: text, reasoning_content: "private reasoning" }, finish_reason: "stop" },
		],
		usage: {
			prompt_tokens: 30,
			completion_tokens: 100,
			total_tokens: 130,
			completion_tokens_details: { reasoning_tokens: 96 },
		},
	});
}

beforeEach(async () => {
	await runInDurableObject(exports.FallbackCanary.getByName(name), (_instance, ctx) =>
		ctx.storage.deleteAll(),
	);
});
afterEach(() => vi.restoreAllMocks());

it("rejects unauthorized, stale and noncanonical requests before any provider", async () => {
	const run = spyOnWorkersAI().mockRejectedValue(new Error("Unexpected call"));
	for (const [request, status] of [
		[{ secret: "" }, 401],
		[{ secret: "wrong" }, 401],
		[{ release: "a".repeat(64) }, 412],
		[{ release: "a".repeat(63) }, 412],
		[{ release: "A".repeat(64) }, 412],
		[{ url: origin + path + "?model=other" }, 400],
		[{ body: "arbitrary prompt" }, 400],
		[{ url: "https://alternate.invalid" + path }, 404],
		[{ method: "GET" }, 404],
	] as const) {
		expect((await invoke(request)).status).toBe(status);
	}
	expect(run).not.toHaveBeenCalled();
});

function post(body: ReadableStream<Uint8Array> | Uint8Array) {
	return new Request(origin + path, {
		method: "POST",
		headers: { authorization: "Bearer client-secret", "if-match": `"${env.RELEASE_SHA}"` },
		body,
	});
}

it("accepts zero bytes even when the POST has a body stream", async () => {
	const run = spyOnWorkersAI().mockImplementation(async () => result());
	const canary = exports.FallbackCanary.getByName(name);
	const claim = (release: string) => canary.run(release);
	const request = post(new Uint8Array());
	expect(request.body).not.toBeNull();
	expect((await fallbackCanaryCheck(request, env, claim)).status).toBe(200);
	const empty = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array());
			controller.close();
		},
	});
	expect((await fallbackCanaryCheck(post(empty), env, claim)).status).toBe(409);
	expect((await invoke({ body: "" })).status).toBe(409);
	expect(run).toHaveBeenCalledTimes(1);
});

it("rejects the first byte without waiting for EOF or claiming", async () => {
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array());
			controller.enqueue(new Uint8Array([0]));
		},
		cancel,
	});
	const run = vi.fn(async () => ({ verdict: "claimed" as const }));
	const request = post(body);
	request.headers.set("content-length", "0");
	expect((await fallbackCanaryCheck(request, env, run)).status).toBe(400);
	expect(cancel).toHaveBeenCalledOnce();
	expect(run).not.toHaveBeenCalled();
});

it("fails closed if the POST stream errors or stalls", async () => {
	const run = vi.fn(async () => ({ verdict: "claimed" as const }));
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error("read failed"));
		},
	});
	const noProgress = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let i = 0; i < 16; i++) {
				controller.enqueue(new Uint8Array());
			}
			controller.close();
		},
	});
	for (const body of [broken, noProgress, new ReadableStream<Uint8Array>()]) {
		expect((await fallbackCanaryCheck(post(body), env, run)).status).toBe(400);
	}
	expect(run).not.toHaveBeenCalled();
});

it("fails before claiming when the configured fallback has no prices", async () => {
	const run = spyOnWorkersAI().mockImplementation(async () => result());
	await runInDurableObject(exports.FallbackCanary.getByName(name), async (_instance, ctx) => {
		const unpriced = new FallbackCanary(ctx, { ...env, MODEL_PRICES: {} });
		expect(await unpriced.run(env.RELEASE_SHA)).toEqual({ verdict: "unavailable" });
	});
	expect(run).not.toHaveBeenCalled();
	expect((await invoke()).status).toBe(200);
	expect(run).toHaveBeenCalledTimes(1);
});

it("matches priced fallback usage to status and proves pre-provider denial", async () => {
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected upstream fetch"));
	const run = spyOnWorkersAI().mockImplementation(async () => result());
	const response = await invoke();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		verdict: "passed",
		usage: { model: fallback, input: 30, cached: 0, output: 100, costUsd: 0.0013 },
		status: { tokens: 130, costUsd: "$0.0013" },
		budgetDenied: { primary: 0, fallback: 0 },
	});
	expect(run).toHaveBeenCalledExactlyOnceWith(
		fallback,
		expect.objectContaining({
			messages: [{ role: "user", content: "Reply with OK." }],
			max_tokens: 512,
			reasoning_effort: "low",
		}),
		expect.objectContaining({
			returnRawResponse: true,
			gateway: expect.objectContaining({
				id: "think-agent",
				skipCache: true,
				collectLog: false,
				retries: { maxAttempts: 1 },
			}),
		}),
	);
	expect(run.mock.calls[0][1].stream).not.toBe(true);
	expect(gateway).not.toHaveBeenCalled();
	expect((await invoke()).status).toBe(409);
	expect(run).toHaveBeenCalledTimes(1);
});

it("denies a concurrent request while the provider awaits a result and after a release change", async () => {
	const entered = Promise.withResolvers<void>();
	const settle = Promise.withResolvers<Response>();
	const run = spyOnWorkersAI().mockImplementation(async () => {
		entered.resolve();
		return settle.promise;
	});
	const first = invoke();
	try {
		await Promise.race([entered.promise, first]);
		expect((await invoke()).status).toBe(409);
	} finally {
		settle.resolve(result());
	}
	expect((await first).status).toBe(200);
	// A fresh instance on the same storage sees the old claim, even with a new release SHA.
	await runInDurableObject(exports.FallbackCanary.getByName(name), async (_instance, ctx) => {
		const release = "a".repeat(64);
		const restarted = new FallbackCanary(ctx, { ...env, RELEASE_SHA: release });
		expect(await restarted.run(release)).toMatchObject({ verdict: "claimed" });
	});
	expect(run).toHaveBeenCalledTimes(1);
});

it.each([
	["retryable provider error", () => Response.json({ error: "private failure" }, { status: 503 })],
	["missing usage", () => Response.json({ response: "private response" })],
	["reasoning without a visible answer", () => result("")],
	[
		"lost acknowledgement",
		() => {
			throw new Error("private transport error");
		},
	],
	[
		"unexpected stream",
		() =>
			new Response("private stream", {
				headers: { "content-type": "text/event-stream", "cf-aig-run-id": "private-run-id" },
			}),
	],
] as const)("consumes the claim on %s with sanitized evidence and no retry", async (_, respond) => {
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected upstream fetch"));
	const run = spyOnWorkersAI().mockImplementation(async () => respond());
	const response = await invoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, verdict: "failed" });
	expect(gateway).not.toHaveBeenCalled();
	expect((await invoke()).status).toBe(409);
	expect(run).toHaveBeenCalledTimes(1);
});
