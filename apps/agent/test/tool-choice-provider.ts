import { parseJsonEventStream } from "ai";
import { z } from "zod";

export const choiceModel = "claude-sonnet-5-6";
export const correctionLimits = [
	{ maxInput: 13_000, maxOutput: 176 },
	{ maxInput: 13_600, maxOutput: 16 },
	{ maxInput: 13_000, maxOutput: 32 },
] as const;
export const skillOutput = 96;
export const maxOutput = 512;
export const releaseLimits = {
	toolChoice: { maxInput: 11_600, maxCalls: 6, maxOutput },
	memory: { maxInput: 13_000, maxCalls: 2, maxOutput },
	skill: { maxInput: 11_600, maxCalls: 2, maxOutput: skillOutput },
	correction: {
		maxInput: correctionLimits[1].maxInput,
		maxCalls: correctionLimits.length,
		maxOutput,
	},
	delegation: { maxInput: 11_600, maxCalls: 5, maxOutput: 256 },
} as const;
const delegationChildLimits = { maxInput: 2000, maxOutput: 128 };
export type ReleaseProfile = keyof typeof releaseLimits;
const provider = "https://api.anthropic.com/v1/messages";
const releaseBudget = 210_000_000;
const rates = { input: 2000, write: 2500, read: 200, output: 10_000 };
const cacheBreakpoint = { type: "ephemeral" };
const maxStreamBytes = 256 * 1024;
const choiceRequest = z.object({
	model: z.literal(choiceModel),
	messages: z.array(z.unknown()),
	system: z.unknown().optional(),
	tools: z.array(z.looseObject({ name: z.string(), type: z.literal("custom").optional() })),
	tool_choice: z.unknown().optional(),
	thinking: z.unknown().optional(),
	output_config: z.unknown().optional(),
	cache_control: z.unknown().optional(),
	max_tokens: z.number().int().positive().max(maxOutput),
	stream: z.literal(true),
	inference_geo: z.literal("global").optional(),
	service_tier: z.literal("standard_only").optional(),
});
const cacheControl = z.object({
	type: z.literal("ephemeral"),
	ttl: z.literal("5m").optional(),
});
const tokenCount = z.object({ input_tokens: z.number().int().nonnegative() });
const tokens = z.number().int().nonnegative();
const usageFields = z.object({
	input_tokens: tokens.nullish(),
	cache_creation_input_tokens: tokens.nullish(),
	cache_read_input_tokens: tokens.nullish(),
	output_tokens: tokens.nullish(),
	cache_creation: z.object({ ephemeral_1h_input_tokens: z.literal(0) }).nullish(),
	service_tier: z.literal("standard").nullish(),
	speed: z.literal("standard").nullish(),
	iterations: z.tuple([]).nullish(),
	server_tool_use: z.record(z.string(), z.literal(0)).nullish(),
});
const start = z.object({
	message: z.object({ model: z.literal(choiceModel), usage: usageFields }),
});
const delta = z.object({
	delta: z.object({ stop_reason: z.string().nullish() }),
	usage: usageFields,
});
const streamEvent = z.looseObject({ type: z.string() });

type Spend = { reserved: number; actual: number | null; committed: number };

export function createReleaseLedger(limit = releaseBudget) {
	const ceiling = Math.min(limit, releaseBudget);
	let committed = 0;
	let pending = false;
	return {
		reserve(
			profile: ReleaseProfile,
			outputLimit: number,
			inputLimit: number = releaseLimits[profile].maxInput,
		) {
			const reserved = inputLimit * rates.write + outputLimit * rates.output;
			if (pending) {
				return "busy";
			}
			if (committed + reserved > ceiling) {
				return "budget";
			}
			pending = true;
			committed += reserved;
			return (actual: number | null): Spend => {
				committed += (actual ?? reserved) - reserved;
				pending = false;
				return { reserved, actual, committed };
			};
		},
	};
}

async function generationCost(stream: ReadableStream<Uint8Array>) {
	let usage: z.infer<typeof usageFields> | undefined;
	let stopped = false;
	let complete = false;
	let valid = true;
	for await (const event of parseJsonEventStream({ stream, schema: streamEvent })) {
		if (!event.success) {
			valid = false;
			continue;
		}
		switch (event.value.type) {
			case "message_start": {
				const parsed = start.safeParse(event.value);
				valid &&= !usage && parsed.success;
				if (parsed.success) {
					usage = parsed.data.message.usage;
				}
				break;
			}
			case "message_delta": {
				const parsed = delta.safeParse(event.value);
				if (!usage || stopped || !parsed.success) {
					valid = false;
					break;
				}
				const {
					input_tokens,
					cache_creation_input_tokens,
					cache_read_input_tokens,
					output_tokens,
				} = parsed.data.usage;
				for (const field of [
					"input_tokens",
					"cache_creation_input_tokens",
					"cache_read_input_tokens",
					"output_tokens",
				] as const) {
					const count = parsed.data.usage[field];
					valid &&= (count ?? usage[field] ?? 0) >= (usage[field] ?? 0);
				}
				usage = {
					input_tokens: input_tokens ?? usage.input_tokens,
					cache_creation_input_tokens:
						cache_creation_input_tokens ?? usage.cache_creation_input_tokens,
					cache_read_input_tokens: cache_read_input_tokens ?? usage.cache_read_input_tokens,
					output_tokens,
				};
				stopped = ["end_turn", "tool_use", "max_tokens", "stop_sequence"].includes(
					parsed.data.delta.stop_reason ?? "",
				);
				valid &&= (parsed.data.delta.stop_reason ?? null) === null || stopped;
				break;
			}
			case "message_stop":
				valid &&= stopped && !complete;
				complete = true;
				break;
			case "error":
				valid = false;
				break;
		}
	}
	const {
		input_tokens = null,
		cache_creation_input_tokens = null,
		cache_read_input_tokens = null,
		output_tokens = null,
	} = usage ?? {};
	if (
		!valid ||
		!complete ||
		input_tokens === null ||
		cache_creation_input_tokens === null ||
		cache_read_input_tokens === null ||
		output_tokens === null ||
		output_tokens === 0 ||
		input_tokens + cache_creation_input_tokens + cache_read_input_tokens === 0
	) {
		return null;
	}
	const cost =
		input_tokens * rates.input +
		cache_creation_input_tokens * rates.write +
		cache_read_input_tokens * rates.read +
		output_tokens * rates.output;
	return Number.isSafeInteger(cost) ? cost : null;
}

export function parseChoiceRequest(body: string, cache = true) {
	return choiceRequest.parse(
		JSON.parse(body, (key, value: unknown) => {
			if (key !== "cache_control") {
				return value;
			}
			const control = cacheControl.parse(value);
			return cache ? control : undefined;
		}),
	);
}

export function releaseProvider(
	apiKey: string | undefined,
	ledger = createReleaseLedger(),
	profile: ReleaseProfile = "toolChoice",
) {
	const limits = releaseLimits[profile];
	let calls = 0;
	return async (wire: Request) => {
		let stage = "credential";
		let http: number | undefined;
		let counted: number | undefined;
		let spend: Spend | undefined;
		function report(status: number, body: ReadableStream | null = null, headers = new Headers()) {
			headers.set("x-choice-stage", stage);
			if (http !== undefined) {
				headers.set("x-choice-http", String(http));
			}
			if (counted !== undefined) {
				headers.set("x-choice-counted", String(counted));
			}
			if (spend) {
				headers.set("x-choice-spend", JSON.stringify(spend));
			}
			return new Response(body, { status, headers });
		}
		if (!apiKey) {
			return report(503);
		}
		stage = "request";
		const body = await wire.text();
		if (wire.method !== "POST" || ++calls > limits.maxCalls || body.length > 40_000) {
			return report(400);
		}
		try {
			const payload = parseChoiceRequest(body, false);
			const callLimits =
				(profile === "correction" && correctionLimits[calls - 1]) ||
				(profile === "delegation" &&
					["web_fetch", "web_search"].every((name) =>
						payload.tools.some((tool) => tool.name === name),
					) &&
					payload.tools.length === 2 &&
					delegationChildLimits) ||
				limits;
			const inputLimit = callLimits.maxInput;
			payload.max_tokens = Math.min(payload.max_tokens, callLimits.maxOutput);
			const headers = new Headers({
				"content-type": "application/json",
				"anthropic-version": wire.headers.get("anthropic-version") ?? "2023-06-01",
				"x-api-key": apiKey,
			});
			const beta = wire.headers.get("anthropic-beta");
			if (beta) {
				headers.set("anthropic-beta", beta);
			}
			const signal = AbortSignal.timeout(25_000);
			const send = (path: string, request: object) =>
				fetch(provider + path, {
					method: "POST",
					headers,
					body: JSON.stringify(request),
					signal,
					redirect: "error",
				});
			const { model, messages, tools, tool_choice, system, thinking } = payload;
			const input = { model, messages, tools, tool_choice, system, thinking };
			const settle = ledger.reserve(profile, payload.max_tokens, inputLimit);
			if (typeof settle === "string") {
				stage = "budget";
				return report(settle === "busy" ? 429 : 413);
			}
			const responseHeaders = new Headers();
			let responseBody: ReadableStream<Uint8Array> | null = null;
			let actual: number | null = null;
			try {
				stage = "count";
				const count = await send("/count_tokens", input);
				http = count.status;
				if (!count.ok) {
					await count.body?.cancel();
					return report(502);
				}
				counted = tokenCount.parse(await count.json()).input_tokens;
				if (counted > inputLimit) {
					stage = "budget";
					return report(413);
				}
				stage = "generation";
				http = undefined;
				// The tool definitions can be reused across turns even when system context
				// or messages change. Leave that changing suffix outside the cache.
				const generationTools = tools.map((tool, index) =>
					index === tools.length - 1 ? { ...tool, cache_control: cacheBreakpoint } : tool,
				);
				const result = await send("", {
					...payload,
					tools: generationTools,
					service_tier: "standard_only",
				});
				http = result.status;
				if (result.ok) {
					const contentType = result.headers.get("content-type");
					if (contentType) {
						responseHeaders.set("content-type", contentType);
					}
					responseBody = result.body;
					if (responseBody && contentType?.startsWith("text/event-stream")) {
						let bytes = 0;
						const [forward, meter] = responseBody
							.pipeThrough(
								new TransformStream<Uint8Array, Uint8Array>({
									transform(chunk, controller) {
										bytes += chunk.byteLength;
										if (bytes > maxStreamBytes) {
											throw new Error("Release generation exceeded response limit");
										}
										controller.enqueue(chunk);
									},
								}),
							)
							.tee();
						responseBody = forward;
						actual = await generationCost(meter);
					}
				} else {
					await result.body?.cancel();
				}
			} catch (error) {
				void responseBody?.cancel().catch(() => {});
				throw error;
			} finally {
				const charged = settle(stage === "generation" ? actual : 0);
				if (stage === "generation") {
					spend = charged;
				}
			}
			return http && http >= 200 && http < 300
				? report(http, responseBody, responseHeaders)
				: report(502);
		} catch {
			return report(502);
		}
	};
}
