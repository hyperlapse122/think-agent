import { DurableObject } from "cloudflare:workers";
import { routeModel } from "@h82/models";
import { createAI } from "agents/models/ai-sdk";
import { APICallError, generateText } from "ai";
import { BudgetError, meterCalls, Runs } from "./runs.ts";
import { secretsMatch } from "./telegram.ts";

export const FALLBACK_CANARY_PATH = "/owner/fallback-canary";
const origin = "https://think.h82.dev";
const releaseSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const headers = { "cache-control": "no-store" };
const failed = { verdict: "failed" } as const;

async function emptyBody(request: Request) {
	if (request.bodyUsed || request.body?.locked) {
		return false;
	}
	if (!request.body) {
		return true;
	}
	const reader = request.body.getReader();
	const cancel = () => void reader.cancel().catch(() => {});
	const timeout = AbortSignal.timeout(2000);
	timeout.addEventListener("abort", cancel);
	try {
		for (let reads = 0; reads < 16; reads++) {
			const chunk = await reader.read();
			if (chunk.done) {
				return !timeout.aborted;
			}
			const value: unknown = chunk.value;
			if (!ArrayBuffer.isView(value) || value.byteLength !== 0) {
				break;
			}
		}
		cancel();
		return false;
	} catch {
		return false;
	} finally {
		timeout.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

export async function fallbackCanaryCheck(
	request: Request,
	env: Env,
	run: (release: string) => ReturnType<FallbackCanary["run"]>,
) {
	const url = new URL(request.url);
	if (url.origin !== origin || request.method !== "POST") {
		return new Response(null, { status: 404, headers });
	}
	const secret = env.OWNER_CLIENT_SECRET;
	if (
		!secret ||
		!(await secretsMatch(request.headers.get("authorization") ?? "", `Bearer ${secret}`))
	) {
		return new Response(null, { status: 401, headers });
	}
	const release = env.RELEASE_SHA;
	if (!releaseSha.test(release) || request.headers.get("if-match") !== `"${release}"`) {
		return new Response(null, { status: 412, headers });
	}
	if (url.search || !(await emptyBody(request))) {
		return new Response(null, { status: 400, headers });
	}

	try {
		const evidence = await run(release);
		const status = {
			passed: 200,
			claimed: 409,
			stale: 412,
			unavailable: 503,
			failed: 503,
		}[evidence.verdict];
		return Response.json({ release, ...evidence }, { status, headers });
	} catch {
		return Response.json({ release, ...failed }, { status: 503, headers });
	}
}

function isResponse(value: object): value is Response {
	return Object.prototype.isPrototypeOf.call(Response.prototype, value);
}

async function exerciseFallback(storage: DurableObjectStorage, env: Env, modelId: string) {
	// GLM-5.3 requires reasoning and counts it against the completion allowance.
	const glm = modelId === "@cf/zai-org/glm-5.3";
	const maxOutputTokens = glm ? 512 : 64;
	const checkBudget = new Runs(storage, { run: 0, day: 0 }, env.MODEL_PRICES, "UTC");
	const runs = new Runs(
		storage,
		{ run: Number(env.RUN_TOKEN_BUDGET), day: Number(env.DAILY_TOKEN_BUDGET) },
		env.MODEL_PRICES,
		"UTC",
	);
	runs.setUp();
	checkBudget.start("denied", "other");
	runs.start("fallback", "other");

	let primaryAttempts = 0;
	let fallbackAttempts = 0;
	// The adapter may try to resume an unexpected streaming response through fetch.
	// Only a single non-streaming Workers AI binding call is authorized.
	const binding = new Proxy(env.AI, {
		get(target, property) {
			if (property !== "run") {
				return undefined;
			}
			return async (model: string, input: ChatCompletionsInput, options: AiOptions) => {
				if (
					fallbackAttempts !== 0 ||
					model !== modelId ||
					input.stream === true ||
					!options.returnRawResponse ||
					options.gateway?.retries?.maxAttempts !== 1
				) {
					throw new Error("Unexpected canary provider attempt");
				}
				fallbackAttempts++;
				// The binding's types omit the raw-response overload for a runtime model ID.
				const response = await target.run(model, input, options);
				if (!isResponse(response)) {
					throw new Error("Expected raw Workers AI response");
				}
				if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
					void response.body?.cancel().catch(() => {});
					throw new Error("Expected Workers AI JSON");
				}
				return response;
			};
		},
	});
	const gateway = createAI({
		binding,
		gateway: {
			id: env.AI_GATEWAY_ID,
			skipCache: true,
			collectLog: false,
			retries: { maxAttempts: 1 },
		},
	});
	const fallback = gateway.languageModel(modelId);
	const primary = {
		modelId: env.ASSISTANT_MODEL,
		provider: "synthetic",
		specificationVersion: "v4",
		supportedUrls: {},
		async doGenerate() {
			primaryAttempts++;
			throw new APICallError({
				message: "Simulated transient primary failure",
				url: "https://primary.invalid",
				statusCode: 503,
				requestBodyValues: undefined,
			});
		},
		async doStream() {
			throw new Error("Unexpected canary stream");
		},
	} satisfies Parameters<typeof routeModel>[0];
	const generate = (meter: ReturnType<Runs["meter"]>) =>
		generateText({
			model: routeModel(primary, {
				fallback: { model: fallback, capabilities: new Set() },
				meter: meterCalls(meter),
			}),
			prompt: "Reply with OK.",
			...(glm && { reasoning: "low" as const }),
			maxOutputTokens,
			maxRetries: 0,
			abortSignal: AbortSignal.timeout(15_000),
		});

	try {
		await generate(checkBudget.meter("denied"));
		return failed;
	} catch (error) {
		if (!(error instanceof BudgetError)) {
			return failed;
		}
	}
	const budgetDenied = { primary: primaryAttempts, fallback: fallbackAttempts };
	const denied = runs.get("denied");
	const deniedUsage = storage.sql
		.exec("SELECT 1 FROM run_model_usage WHERE run_id = ? LIMIT 1", "denied")
		.toArray();
	if (
		budgetDenied.primary !== 0 ||
		budgetDenied.fallback !== 0 ||
		denied?.status !== "budget" ||
		denied.model !== null ||
		deniedUsage.length !== 0 ||
		denied.input !== 0 ||
		denied.cached !== 0 ||
		denied.output !== 0 ||
		denied.cost !== 0
	) {
		return failed;
	}

	const { text, usage } = await generate(runs.meter("fallback"));
	runs.finish("fallback", "completed");
	const input = usage.inputTokens ?? 0;
	const cached = usage.inputTokenDetails.cacheReadTokens ?? 0;
	const output = usage.outputTokens ?? 0;
	const price = env.MODEL_PRICES[modelId];
	const costUsd =
		((input - cached) * price.input + cached * price.cached + output * price.output) / 1_000_000;
	const row = runs.get("fallback");
	const attributed = storage.sql
		.exec<{ model: string }>("SELECT model FROM run_model_usage WHERE run_id = ?", "fallback")
		.toArray();
	if (
		primaryAttempts !== 1 ||
		fallbackAttempts !== 1 ||
		!text.trim() ||
		![input, cached, output, input + output].every(Number.isSafeInteger) ||
		input <= 0 ||
		cached < 0 ||
		cached > input ||
		output <= 0 ||
		output > maxOutputTokens ||
		!Number.isFinite(costUsd) ||
		row?.status !== "completed" ||
		row.model !== modelId ||
		attributed.length !== 1 ||
		attributed[0]?.model !== modelId ||
		row.input !== input ||
		row.cached !== cached ||
		row.output !== output ||
		row.cost !== costUsd ||
		row.unpriced !== 0
	) {
		return failed;
	}
	const status = runs
		.report()
		.map((line) => /^other completed \d+s, (\d+) tokens, (\$\d+\.\d{4})$/u.exec(line))
		.find((line) => !!line);
	if (!status || Number(status[1]) !== input + output || status[2] !== `$${costUsd.toFixed(4)}`) {
		return failed;
	}
	return {
		verdict: "passed",
		usage: { model: modelId, input, cached, output, costUsd },
		status: { tokens: Number(status[1]), costUsd: status[2] },
		budgetDenied,
	} as const;
}

export class FallbackCanary extends DurableObject<Env> {
	async run(release: string) {
		if (!releaseSha.test(release) || release !== this.env.RELEASE_SHA) {
			return { verdict: "stale" } as const;
		}
		const { storage } = this.ctx;
		const { sql } = storage;
		sql.exec(
			"CREATE TABLE IF NOT EXISTS canary_claim (id INTEGER PRIMARY KEY CHECK (id = 1), release TEXT NOT NULL)",
		);
		if (sql.exec("SELECT id FROM canary_claim WHERE id = 1").toArray().length !== 0) {
			return { verdict: "claimed" } as const;
		}
		const model = this.env.ASSISTANT_FALLBACK_MODEL;
		const price = this.env.MODEL_PRICES[model];
		if (
			!/^@cf\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u.test(model) ||
			!this.env.AI_GATEWAY_ID ||
			!price ||
			![price.input, price.cached, price.output].every(
				(value) => Number.isFinite(value) && value >= 0,
			)
		) {
			return { verdict: "unavailable" } as const;
		}
		// The synchronous check and insert share one DO turn across all versions. The
		// claim is permanent, including when execution or delivery fails after sync.
		sql.exec("INSERT INTO canary_claim (id, release) VALUES (1, ?)", release);
		try {
			await storage.sync();
			return await exerciseFallback(storage, this.env, model);
		} catch {
			return failed;
		}
	}
}
