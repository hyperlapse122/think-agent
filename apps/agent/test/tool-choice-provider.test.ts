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
	cache_control: { type: "ephemeral" },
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

it.each([
	{ stage: "count", count: 401, generation: 200, http: "401", counted: null },
	{ stage: "budget", count: 200, generation: 200, http: "200", counted: String(maxInput + 1) },
	{ stage: "generation", count: 200, generation: 429, http: "429", counted: String(maxInput) },
])(
	"reports only safe diagnostics for a $stage failure",
	async ({ stage, count, generation, http, counted }) => {
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/count_tokens")
				? Response.json({ input_tokens: Number(counted), error: "private" }, { status: count })
				: new Response("private", { status: generation }),
		);
		const response = await releaseProvider("fixture-only")(request());
		expect(response.ok).toBe(false);
		expect(response.headers.get("x-choice-stage")).toBe(stage);
		expect(response.headers.get("x-choice-http")).toBe(http);
		expect(response.headers.get("x-choice-counted")).toBe(counted);
		expect(await response.text()).toBe("");
	},
);

it("admits the release page and control counts with room for the tool result", async () => {
	const counts = [10_721, 11_600, 10_715, 10_721, 11_600, 10_715];
	const outbound = vi.fn(async (url: string) =>
		url.endsWith("/count_tokens")
			? Response.json({ input_tokens: counts.shift() })
			: new Response(null),
	);
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only");
	for (let i = 0; i < 6; i++) {
		const response = await handle(request({ ...modelRequest, max_tokens: 512 }));
		expect(response.status).toBe(200);
	}
	expect(outbound).toHaveBeenCalledTimes(12);
	expect(6 * (2.5 * maxInput + 10 * maxOutput)).toBeLessThanOrEqual(210_000);
});

it("blocks hour-long cache writes even inside prompt blocks", async () => {
	const outbound = vi.fn();
	vi.stubGlobal("fetch", outbound);
	const system = [{ ...modelRequest.system[0], cache_control: { type: "ephemeral", ttl: "1h" } }];
	const response = await releaseProvider("fixture-only")(request({ ...modelRequest, system }));
	expect(response.headers.get("x-choice-stage")).toBe("request");
	expect(outbound).not.toHaveBeenCalled();
});

it("forwards decoded SSE without the upstream compression or framing", async () => {
	const event = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({ input_tokens: 120 }))
			.mockResolvedValueOnce(
				new Response(event, {
					headers: {
						"content-type": "text/event-stream",
						"content-encoding": "br",
						"content-length": "32",
					},
				}),
			),
	);

	const response = await releaseProvider("fixture-only")(request());
	expect(response.headers.get("content-type")).toBe("text/event-stream");
	expect(response.headers.has("content-encoding")).toBe(false);
	expect(response.headers.has("content-length")).toBe(false);
	expect(await response.text()).toBe(event);
});
