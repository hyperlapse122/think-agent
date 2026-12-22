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
const preamble = { type: "stream-start", warnings: [] } as const;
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

async function collect(model: Model) {
	const { stream } = await model.doStream({ prompt: [] });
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
		const recordUsage = vi.fn();
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set() },
			recordUsage,
		});
		expect(await collect(model)).toEqual([{ type: "stream-start", warnings: [] }, output, finish]);
		expect(primary.doStream).toHaveBeenCalledTimes(1);
		expect(fallback.doStream).toHaveBeenCalledTimes(1);
		expect(recordUsage).toHaveBeenCalledExactlyOnceWith(fallback, usage);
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
			recordUsage: vi.fn(),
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
			recordUsage: vi.fn(),
		});
		expect(await collect(model)).toEqual(parts);
		expect(fallback.doStream).not.toHaveBeenCalled();
	});

	it("caps both generation paths while honoring a lower caller limit", async () => {
		const primary = fake("primary", [finish]);
		const recordUsage = vi.fn();
		const model = routeModel(primary, { maxOutputTokens: 100, recordUsage });
		await model.doGenerate({ prompt: [], maxOutputTokens: 50 });
		expect(primary.doGenerate).toHaveBeenCalledWith({ prompt: [], maxOutputTokens: 50 });
		expect(recordUsage).toHaveBeenCalledExactlyOnceWith(primary, usage);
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
			recordUsage: vi.fn(),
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

	it("stops after one failed fallback attempt", async () => {
		const primary = fake("primary", []);
		const fallback = fake("fallback", []);
		primary.doStream.mockRejectedValue(failure(503));
		const lastError = failure(429);
		fallback.doStream.mockRejectedValue(lastError);
		const model = routeModel(primary, {
			fallback: { model: fallback, capabilities: new Set() },
			recordUsage: vi.fn(),
		});
		await expect(model.doStream({ prompt: [] })).rejects.toBe(lastError);
		expect(primary.doStream).toHaveBeenCalledTimes(1);
		expect(fallback.doStream).toHaveBeenCalledTimes(1);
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
});
