import { APICallError } from "@ai-sdk/provider";
import type { LanguageModelV4, LanguageModelV4Usage } from "@ai-sdk/provider";
import { routeModel } from "@h82/models";
// @ts-expect-error Internal files are not exported.
import type {} from "@h82/models/src/index.ts";

function expect(actual: unknown, expected: unknown) {
	const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (left !== right) {
		throw new Error("Expected " + right + ", got " + left);
	}
}

const usage: LanguageModelV4Usage = {
	inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const overloaded = new APICallError({
	message: "overloaded",
	url: "https://example.com",
	requestBodyValues: {},
	statusCode: 529,
});

const caps: Array<number | undefined> = [];
const primary: LanguageModelV4 = {
	specificationVersion: "v4",
	provider: "test",
	modelId: "primary",
	supportedUrls: {},
	doGenerate: () => Promise.reject(overloaded),
	doStream: () => Promise.reject(overloaded),
};
const fallback: LanguageModelV4 = {
	...primary,
	modelId: "fallback",
	async doGenerate(options) {
		caps.push(options.maxOutputTokens);
		return {
			content: [{ type: "text", text: "generated" }],
			finishReason: { unified: "stop", raw: undefined },
			usage,
			warnings: [],
		};
	},
	async doStream() {
		return {
			stream: new ReadableStream({
				start(controller) {
					controller.enqueue({
						type: "finish",
						finishReason: { unified: "stop", raw: undefined },
						usage,
					});
					controller.close();
				},
			}),
		};
	},
};

const recorded: Array<string> = [];
const model = routeModel(primary, {
	fallback: { model: fallback, capabilities: new Set() },
	maxOutputTokens: 10,
	meter: {
		admit() {},
		settle(_call, used, counted) {
			recorded.push(counted ? used.modelId : `${used.modelId} failed`);
		},
	},
});

const generated = await model.doGenerate({ prompt: [], maxOutputTokens: 100 });
expect(generated.content, [{ type: "text", text: "generated" }]);
expect(caps, [10]);

const reader = (await model.doStream({ prompt: [] })).stream.getReader();
const first = await reader.read();
expect(first.value?.type, "finish");
expect((await reader.read()).done, true);
expect(recorded, ["primary failed", "fallback", "primary failed", "fallback"]);
