import { z } from "zod";

export const choiceModel = "claude-sonnet-5-6";
export const maxInput = 6000;
export const maxOutput = 1024;
const maxCalls = 6;
const provider = "https://api.anthropic.com/v1/messages";
export const choiceRequest = z.object({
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
const tokenCount = z.object({ input_tokens: z.number().int().nonnegative() });

export function releaseProvider(apiKey: string | undefined) {
	let calls = 0;
	return async (wire: Request) => {
		if (!apiKey) {
			return new Response("Release Anthropic credential missing", { status: 503 });
		}
		const body = await wire.text();
		if (wire.method !== "POST" || ++calls > maxCalls || body.length > 40_000) {
			return new Response("Tool choice transport refused the request", { status: 400 });
		}
		try {
			const payload = choiceRequest.parse(JSON.parse(body));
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
			const count = await send("/count_tokens", input);
			if (!count.ok) {
				await count.body?.cancel();
				return new Response(`Anthropic token count HTTP ${count.status}`, { status: 502 });
			}
			if (tokenCount.parse(await count.json()).input_tokens > maxInput) {
				return new Response("Tool choice input exceeds the token budget", { status: 413 });
			}
			const result = await send("", {
				...payload,
				service_tier: "standard_only",
			});
			if (!result.ok) {
				await result.body?.cancel();
				return new Response(`Anthropic generation HTTP ${result.status}`, { status: 502 });
			}
			return result;
		} catch {
			return new Response("Provider transport or budget check failed", { status: 502 });
		}
	};
}
