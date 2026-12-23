import { afterEach, expect, it, vi } from "vite-plus/test";
import { choiceModel, maxInput, maxOutput, releaseProvider } from "./tool-choice-provider.ts";

const modelRequest = {
	model: choiceModel,
	messages: [{ role: "user", content: "When does the museum open?" }],
	system: [{ type: "text", text: "Answer clearly." }],
	tools: [
		{
			name: "web_fetch",
			input_schema: { type: "object", properties: { url: { type: "string" } } },
		},
	],
	output_config: { effort: "low" },
	stream: true,
	max_tokens: maxOutput,
};

const request = (body = modelRequest) =>
	new Request("https://workers-binding.ai/ai-gateway/gateways/local/anthropic/v1/messages", {
		method: "POST",
		body: JSON.stringify(body),
	});

afterEach(() => vi.unstubAllGlobals());

it("counts complete model input and preserves the tool schema and effort during generation", async () => {
	const outbound = vi.fn(async (url: string) =>
		url.endsWith("/count_tokens")
			? Response.json({ input_tokens: maxInput })
			: new Response(null, { headers: { "content-type": "text/event-stream" } }),
	);
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only");
	expect((await handle(request())).ok).toBe(true);

	const provider = "https://api.anthropic.com/v1/messages";
	expect(outbound).toHaveBeenNthCalledWith(
		1,
		provider + "/count_tokens",
		expect.objectContaining({
			body: JSON.stringify({
				model: modelRequest.model,
				messages: modelRequest.messages,
				tools: modelRequest.tools,
				system: modelRequest.system,
			}),
			redirect: "error",
		}),
	);
	expect(outbound).toHaveBeenNthCalledWith(
		2,
		provider,
		expect.objectContaining({
			body: expect.stringContaining('"output_config":{"effort":"low"}'),
			redirect: "error",
		}),
	);
});

it("refuses an over-budget input before starting generation and caps provider calls", async () => {
	const outbound = vi.fn(async () => Response.json({ input_tokens: maxInput + 1 }));
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only");
	for (let i = 0; i < 6; i++) {
		expect((await handle(request())).status).toBe(413);
	}
	expect((await handle(request())).status).toBe(400);
	expect(outbound).toHaveBeenCalledTimes(6);
});

it("refuses a missing credential or oversized generation before contacting the provider", async () => {
	const outbound = vi.fn();
	vi.stubGlobal("fetch", outbound);
	expect((await releaseProvider(undefined)(request())).status).toBe(503);
	expect(
		(await releaseProvider("fixture-only")(request({ ...modelRequest, max_tokens: maxOutput + 1 })))
			.status,
	).toBe(502);
	expect(outbound).not.toHaveBeenCalled();
});
