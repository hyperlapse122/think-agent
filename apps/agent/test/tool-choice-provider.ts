import { z } from "zod";

export const choiceModel = "claude-sonnet-5-6";
export const maxInput = 11_600;
export const maxOutput = 512;
const maxCalls = 6;
const provider = "https://api.anthropic.com/v1/messages";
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

export function parseChoiceRequest(body: string) {
	return choiceRequest.parse(
		JSON.parse(body, (key, value: unknown) =>
			key === "cache_control" ? cacheControl.parse(value) : value,
		),
	);
}

export function releaseProvider(apiKey: string | undefined) {
	let calls = 0;
	return async (wire: Request) => {
		let stage = "credential";
		let http: number | undefined;
		let counted: number | undefined;
		function report(status: number, body: ReadableStream | null = null, headers = new Headers()) {
			headers.set("x-choice-stage", stage);
			if (http !== undefined) {
				headers.set("x-choice-http", String(http));
			}
			if (counted !== undefined) {
				headers.set("x-choice-counted", String(counted));
			}
			return new Response(body, { status, headers });
		}
		if (!apiKey) {
			return report(503);
		}
		stage = "request";
		const body = await wire.text();
		if (wire.method !== "POST" || ++calls > maxCalls || body.length > 40_000) {
			return report(400);
		}
		try {
			const payload = parseChoiceRequest(body);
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
			stage = "count";
			const count = await send("/count_tokens", input);
			http = count.status;
			if (!count.ok) {
				await count.body?.cancel();
				return report(502);
			}
			counted = tokenCount.parse(await count.json()).input_tokens;
			if (counted > maxInput) {
				stage = "budget";
				return report(413);
			}
			stage = "generation";
			http = undefined;
			const result = await send("", {
				...payload,
				service_tier: "standard_only",
			});
			http = result.status;
			if (!result.ok) {
				await result.body?.cancel();
				return report(502);
			}
			const responseHeaders = new Headers();
			const contentType = result.headers.get("content-type");
			if (contentType) {
				responseHeaders.set("content-type", contentType);
			}
			return report(result.status, result.body, responseHeaders);
		} catch {
			return report(502);
		}
	};
}
