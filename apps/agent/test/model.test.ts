import { createAnthropic } from "@ai-sdk/anthropic";
import { routeModel } from "@h82/models";
import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import { readSettings } from "../settings.ts";

type Model = Parameters<typeof routeModel>[0];
type Part =
	Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<infer T> ? T : never;

const usage = {
	inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 2, text: 2, reasoning: 0 },
};
const finish = { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage } as const;
const preamble: Part = { type: "stream-start", warnings: [] };
const output = { type: "text-delta", id: "1", delta: "hello" } as const;

function failure(statusCode: number) {
	return new APICallError({
		message: "failed",
		url: "https://example.invalid",
		requestBodyValues: {},
		statusCode,
	});
}

function fake(modelId: string, parts: Array<Part>) {
	return {
		specificationVersion: "v4",
		provider: "fake",
		modelId,
		supportedUrls: {},
		doGenerate: vi.fn<Model["doGenerate"]>(async () => ({
			content: [],
			warnings: [],
			finishReason: finish.finishReason,
			usage,
		})),
		doStream: vi.fn<Model["doStream"]>(async () => ({
			stream: new ReadableStream<Part>({
				start(controller) {
					for (const part of parts) {
						controller.enqueue(part);
					}
					controller.close();
				},
			}),
		})),
	} satisfies Model;
}

function fakeMeter() {
	return { admit: vi.fn(), settle: vi.fn() };
}

async function collect(model: Model, call: Parameters<Model["doStream"]>[0] = { prompt: [] }) {
	const { stream } = await model.doStream(call);
	const parts: Array<Part> = [];
	for await (const part of stream) {
		parts.push(part);
	}
	return parts;
}

describe("model routing", () => {
	it("uses exactly one fallback after a transient pre-output stream error and records its usage", async () => {
		const primary = fake("primary", [
			{ ...preamble, warnings: [{ type: "other", message: "discard me" }] },
			{ type: "error", error: failure(503) },
		]);
		const fallback = fake("fallback", [{ type: "stream-start", warnings: [] }, output, finish]);
		const meter = fakeMeter();
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set() },
			meter,
		});
		expect(await collect(model)).toEqual([{ type: "stream-start", warnings: [] }, output, finish]);
		expect(primary.doStream).toHaveBeenCalledTimes(1);
		expect(fallback.doStream).toHaveBeenCalledTimes(1);
		expect(meter.settle.mock.calls).toEqual([
			[{ prompt: [] }, primary, undefined],
			[{ prompt: [] }, fallback, usage],
		]);
	});

	it("discards intermediate preambles and settles failed streams before admitting the next", async () => {
		const retryable = failure(503);
		const primary = fake("primary", [preamble, { type: "error", error: retryable }]);
		const intermediate = fake("intermediate", [
			{ type: "response-metadata", id: "discard" },
			{ type: "text-start", id: "discard" },
			{ type: "error", error: retryable },
		]);
		const last = fake("last", [preamble, output, finish]);
		const events: Array<string> = [];
		const meter = fakeMeter();
		meter.admit.mockImplementation(() => {
			events.push("admitted");
		});
		meter.settle.mockImplementation(async (_call, model, counted) => {
			await Promise.resolve();
			events.push(counted ? model.modelId : `${model.modelId} failed`);
		});
		const model = routeModel(primary, {
			fallback: { model: intermediate, capabilities: new Set() },
			fallbacks: [{ model: last, capabilities: new Set() }],
			maxOutputTokens: 12,
			meter,
		});

		expect(await collect(model)).toEqual([preamble, output, finish]);
		expect(events).toEqual([
			"admitted",
			"primary failed",
			"admitted",
			"intermediate failed",
			"admitted",
			"last",
		]);
		for (const attempted of [primary, intermediate, last]) {
			expect(attempted.doStream).toHaveBeenCalledExactlyOnceWith({
				prompt: [],
				maxOutputTokens: 12,
			});
		}
	});

	it("routes tool history and files only to compatible, distinct provider and model pairs", async () => {
		const retryable = failure(503);
		const primary = fake("shared-name", []);
		const duplicatePrimary = fake(primary.modelId, []);
		const toolsOnly = fake("tools-only", []);
		const filesOnly = fake("files-only", []);
		const intermediate = fake("intermediate", []);
		const duplicateIntermediate = fake(intermediate.modelId, []);
		const last = { ...fake(primary.modelId, []), provider: "different" };
		primary.doGenerate.mockRejectedValue(retryable);
		intermediate.doGenerate.mockRejectedValue(retryable);
		const meter = fakeMeter();
		const both = new Set(["tools", "files"] as const);
		const model = routeModel(primary, {
			fallbacks: [
				{ model: duplicatePrimary, capabilities: both },
				{ model: toolsOnly, capabilities: new Set(["tools"]) },
				{ model: filesOnly, capabilities: new Set(["files"]) },
				{ model: intermediate, capabilities: both },
				{ model: duplicateIntermediate, capabilities: both },
				{ model: last, capabilities: both },
			],
			meter,
		});
		const call: Parameters<Model["doGenerate"]>[0] = {
			prompt: [
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: "1",
							toolName: "read",
							output: {
								type: "content",
								value: [
									{
										type: "file",
										mediaType: "image/png",
										data: { type: "data", data: "AAAA" },
									},
								],
							},
						},
					],
				},
			],
		};

		await expect(model.doGenerate(call)).resolves.toHaveProperty("usage", usage);
		for (const skipped of [duplicatePrimary, toolsOnly, filesOnly, duplicateIntermediate]) {
			expect(skipped.doGenerate).not.toHaveBeenCalled();
		}
		expect(meter.settle.mock.calls).toEqual([
			[call, primary, undefined],
			[call, intermediate, undefined],
			[call, last, usage],
		]);
	});

	it.each(["generate", "stream"] as const)(
		"stops the %s chain when exhausted, canceled, denied admission, or unable to settle",
		async (mode) => {
			const retryable = failure(503);
			const terminal = failure(429);
			for (const stop of ["exhausted", "canceled", "denied", "settle failed"] as const) {
				const primary = fake("primary", []);
				const intermediate = fake("intermediate", []);
				const last = fake("last", []);
				const method = mode === "generate" ? "doGenerate" : "doStream";
				primary[method].mockRejectedValue(retryable);
				intermediate[method].mockRejectedValue(retryable);
				last[method].mockRejectedValue(terminal);
				const controller = new AbortController();
				const meter = fakeMeter();
				const model = routeModel(primary, {
					fallbacks: [intermediate, last].map((model) => ({ model, capabilities: new Set() })),
					meter,
				});
				if (stop === "denied") {
					meter.admit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(terminal);
				}
				if (stop === "settle failed") {
					meter.settle.mockRejectedValueOnce(terminal);
				}
				if (stop === "canceled") {
					meter.settle.mockImplementationOnce(() => controller.abort());
				}

				await expect(model[method]({ prompt: [], abortSignal: controller.signal })).rejects.toBe(
					stop === "canceled" ? retryable : terminal,
				);
				expect(primary[method]).toHaveBeenCalledTimes(1);
				expect(intermediate[method]).toHaveBeenCalledTimes(stop === "exhausted" ? 1 : 0);
				expect(last[method]).toHaveBeenCalledTimes(stop === "exhausted" ? 1 : 0);
				expect(meter.settle).toHaveBeenCalledTimes(stop === "exhausted" ? 3 : 1);
			}
		},
	);

	it.each([
		output,
		{ type: "tool-input-start", id: "tool", toolName: "lookup", providerExecuted: true },
	] satisfies Array<Part>)(
		"keeps intermediate output of type $type without calling the next model",
		async (part) => {
			const error = { type: "error", error: failure(503) } as const;
			const primary = fake("primary", [error]);
			const intermediate = fake("intermediate", [preamble, part, error]);
			const last = fake("last", []);
			const model = routeModel(primary, {
				fallbacks: [intermediate, last].map((model) => ({ model, capabilities: new Set() })),
				meter: fakeMeter(),
			});

			expect(await collect(model)).toEqual([preamble, part, error]);
			expect(last.doStream).not.toHaveBeenCalled();
		},
	);

	it("settles an admitted fallback without dispatching it when admission aborts the call", async () => {
		const primary = fake("primary", []);
		const fallback = fake("fallback", []);
		primary.doGenerate.mockRejectedValue(failure(503));
		const controller = new AbortController();
		const meter = fakeMeter();
		const aborted = new DOMException("Canceled during admission", "AbortError");
		meter.admit
			.mockResolvedValueOnce(undefined)
			.mockImplementationOnce(() => controller.abort(aborted));
		const model = routeModel(primary, {
			fallbacks: [{ model: fallback, capabilities: new Set() }],
			meter,
		});
		const call = { prompt: [], abortSignal: controller.signal };

		await expect(model.doGenerate(call)).rejects.toBe(aborted);
		expect(fallback.doGenerate).not.toHaveBeenCalled();
		expect(meter.settle.mock.calls).toEqual([
			[call, primary, undefined],
			[call, fallback, undefined],
		]);
	});

	it("retains the last stream error and cancels discarded source streams", async () => {
		const cancel = vi.fn();
		const retryable = failure(503);
		const primary = fake("primary", []);
		primary.doStream.mockResolvedValue({
			stream: new ReadableStream<Part>({
				start(controller) {
					controller.enqueue(preamble);
					controller.enqueue({ type: "error", error: retryable });
				},
				cancel,
			}),
		});
		const intermediate = fake("intermediate", []);
		intermediate.doStream.mockResolvedValue({
			stream: new ReadableStream<Part>({
				pull(controller) {
					controller.error(retryable);
				},
			}),
		});
		const lastError = { type: "error", error: failure(429) } as const;
		const last = fake("last", [preamble, lastError]);
		const model = routeModel(primary, {
			fallbacks: [intermediate, last].map((model) => ({ model, capabilities: new Set() })),
			meter: fakeMeter(),
		});

		expect(await collect(model)).toEqual([preamble, lastError]);
		expect(cancel).toHaveBeenCalledExactlyOnceWith(retryable);
	});

	it("does not replay requests that can execute tools at the provider before output", async () => {
		const error = failure(503);
		const primary = fake("primary", [preamble, { type: "error", error }]);
		primary.doGenerate.mockRejectedValue(error);
		const fallback = fake("fallback", []);
		const model = routeModel(primary, {
			fallbacks: [{ model: fallback, capabilities: new Set(["tools"]) }],
			meter: fakeMeter(),
		});
		const call: Parameters<Model["doGenerate"]>[0] = {
			prompt: [],
			tools: [{ type: "provider", id: "fake.lookup", name: "lookup", args: {} }],
		};

		await expect(model.doGenerate(call)).rejects.toBe(error);
		expect(await collect(model, call)).toEqual([preamble, { type: "error", error }]);
		expect(fallback.doGenerate).not.toHaveBeenCalled();
		expect(fallback.doStream).not.toHaveBeenCalled();
	});

	it("recognizes Anthropic overload events from a successful HTTP response", async () => {
		const primary = createAnthropic({
			apiKey: "placeholder",
			fetch: async () =>
				new Response(
					'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				),
		})("claude-sonnet-5-6");
		const fallback = fake("fallback", [output, finish]);
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set() },
			meter: fakeMeter(),
		});
		expect(await collect(model)).toEqual([output, finish]);
		expect(fallback.doStream).toHaveBeenCalledTimes(1);
	});

	it.each([
		["after text", [output], 503],
		[
			"after tool execution begins",
			[{ type: "tool-input-start", id: "tool", toolName: "lookup" }],
			503,
		],
		["on permanent failure", [], 401],
	] as const)("keeps the primary stream %s", async (_, head, statusCode) => {
		const parts: Array<Part> = [...head, { type: "error", error: failure(statusCode) }];
		const fallback = fake("fallback", []);
		const model = routeModel(fake("primary", parts), {
			fallback: { model: fallback, capabilities: new Set() },
			meter: fakeMeter(),
		});
		expect(await collect(model)).toEqual(parts);
		expect(fallback.doStream).not.toHaveBeenCalled();
	});

	it("caps both generation paths while honoring a lower caller limit", async () => {
		const primary = fake("primary", [finish]);
		const meter = fakeMeter();
		const model = routeModel(primary, { maxOutputTokens: 100, meter });
		await model.doGenerate({ prompt: [], maxOutputTokens: 50 });
		expect(primary.doGenerate).toHaveBeenCalledWith({ prompt: [], maxOutputTokens: 50 });
		expect(meter.settle).toHaveBeenCalledExactlyOnceWith(
			{ prompt: [], maxOutputTokens: 50 },
			primary,
			usage,
		);
		await collect(model);
		expect(primary.doStream).toHaveBeenCalledWith({ prompt: [], maxOutputTokens: 100 });
	});

	it("uses transient generation fallback only for compatible calls", async () => {
		const primary = fake("primary", []);
		const error = failure(429);
		primary.doGenerate.mockRejectedValue(error);
		const fallback = fake("fallback", []);
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set() },
			meter: fakeMeter(),
		});
		await expect(
			model.doGenerate({
				prompt: [],
				tools: [{ type: "function", name: "lookup", inputSchema: {} }],
			}),
		).rejects.toBe(error);
		expect(fallback.doGenerate).not.toHaveBeenCalled();
		await model.doGenerate({ prompt: [] });
		expect(fallback.doGenerate).toHaveBeenCalledTimes(1);
		const signal = AbortSignal.abort();
		await expect(model.doGenerate({ prompt: [], abortSignal: signal })).rejects.toBe(error);
		expect(fallback.doGenerate).toHaveBeenCalledTimes(1);
	});

	it("keeps an image in a tool result away from a fallback that can't read files", async () => {
		const primary = fake("primary", []);
		primary.doGenerate.mockRejectedValue(failure(503));
		const fallback = fake("fallback", []);
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set(["tools"] as const) },
			meter: fakeMeter(),
		});
		const image = {
			type: "file",
			mediaType: "image/png",
			data: { type: "data", data: "AAAA" },
		} as const;
		const output = { type: "content" as const, value: [image] };
		await expect(
			model.doGenerate({
				prompt: [
					{
						role: "tool",
						content: [{ type: "tool-result", toolCallId: "1", toolName: "read", output }],
					},
				],
			}),
		).rejects.toThrow("failed");
		expect(fallback.doGenerate).not.toHaveBeenCalled();
	});

	it("stops after one failed fallback attempt", async () => {
		const primary = fake("primary", []);
		const fallback = fake("fallback", []);
		primary.doStream.mockRejectedValue(failure(503));
		const lastError = failure(429);
		fallback.doStream.mockRejectedValue(lastError);
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set() },
			meter: fakeMeter(),
		});
		await expect(model.doStream({ prompt: [] })).rejects.toBe(lastError);
		expect(primary.doStream).toHaveBeenCalledTimes(1);
		expect(fallback.doStream).toHaveBeenCalledTimes(1);
	});

	it("makes no call that the meter refuses, and settles one that the reader abandons", async () => {
		const primary = fake("primary", [output, finish]);
		const meter = fakeMeter();
		const model = routeModel(primary, { meter });
		const { stream } = await model.doStream({ prompt: [] });
		await stream.cancel();
		expect(meter.settle).toHaveBeenCalledExactlyOnceWith({ prompt: [] }, primary, undefined);

		meter.admit.mockRejectedValue(new Error("over budget"));
		await expect(model.doStream({ prompt: [] })).rejects.toThrow("over budget");
		await expect(model.doGenerate({ prompt: [] })).rejects.toThrow("over budget");
		expect(primary.doStream).toHaveBeenCalledTimes(1);
		expect(primary.doGenerate).not.toHaveBeenCalled();
	});

	it("keeps fallback and budget opt-in and rejects invalid configuration", () => {
		expect(readSettings({})).toMatchObject({
			ASSISTANT_MODEL: "claude-sonnet-5-6",
			ASSISTANT_FALLBACK_TOOLS: "false",
		});
		expect(readSettings({}).ASSISTANT_FALLBACK_MODEL).toBeUndefined();
		expect(readSettings({}).ASSISTANT_MAX_OUTPUT_TOKENS).toBeUndefined();
		expect(() => readSettings({ ASSISTANT_MAX_OUTPUT_TOKENS: "-1" })).toThrow();
		expect(() => readSettings({ ASSISTANT_FALLBACK_MODEL: "not-workers-ai" })).toThrow();
	});

	it("reads an ordered list of priced routes and keeps the first declaration of a model", () => {
		const workers = { provider: "workers-ai", id: "@cf/test/text", tools: false };
		const anthropic = { provider: "anthropic", id: "claude-test", tools: true };
		const price = { input: 1, cached: 0, output: 2 };
		const routes = [workers, anthropic, { ...workers, tools: true }];
		expect(
			readSettings({
				ASSISTANT_FALLBACK_ROUTES: JSON.stringify(routes),
				MODEL_PRICES: JSON.stringify({ [workers.id]: price, [anthropic.id]: price }),
			}),
		).toHaveProperty("ASSISTANT_FALLBACK_ROUTES", [workers, anthropic]);
	});

	it.each([
		"bad JSON",
		'[{"provider":"workers-ai","id":"claude-test","tools":true}]',
		'[{"provider":"anthropic","id":"claude-test","tools":"true"}]',
		'[{"provider":"anthropic","id":"claude-test"}]',
		'[{"provider":"anthropic","id":"claude-test","tools":true,"files":true}]',
		'[{"provider":"workers-ai","id":"@cf/test/text","tools":true}]',
	])("rejects an invalid or unpriced fallback list (%s)", (routes) => {
		expect(() =>
			readSettings({
				ASSISTANT_FALLBACK_ROUTES: routes,
				MODEL_PRICES: '{"claude-test":{"input":1,"cached":0,"output":2}}',
			}),
		).toThrow("ASSISTANT_FALLBACK_ROUTES");
	});
});
