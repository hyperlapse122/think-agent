import { APICallError } from "@ai-sdk/provider";
import { isProviderStreamError } from "@ai-sdk/provider-utils";
import type {
	LanguageModelV4,
	LanguageModelV4CallOptions,
	LanguageModelV4StreamPart,
	LanguageModelV4Usage,
} from "@ai-sdk/provider";

export type ModelRoute = {
	model: LanguageModelV4;
	capabilities: ReadonlySet<"tools" | "files">;
};

export type ModelPolicy = {
	fallback?: ModelRoute;
	fallbacks?: ReadonlyArray<ModelRoute>;
	maxOutputTokens?: number;
	meter: Meter;
};

/** Called around each attempt, so that a retry on the fallback counts too. */
export type Meter = {
	/** Throws to refuse the call. */
	admit(call: LanguageModelV4CallOptions): void | Promise<void>;
	/** Runs once for each admitted attempt. The usage is missing when the attempt failed. */
	settle(
		call: LanguageModelV4CallOptions,
		model: LanguageModelV4,
		usage?: LanguageModelV4Usage,
	): void | Promise<void>;
};

function supports(route: ModelRoute, call: LanguageModelV4CallOptions) {
	return (
		(route.capabilities.has("tools") ||
			(!call.tools?.length &&
				!call.prompt.some(
					(message) =>
						message.role === "tool" ||
						(message.role === "assistant" &&
							message.content.some(
								(part) => part.type === "tool-call" || part.type === "tool-result",
							)),
				))) &&
		(route.capabilities.has("files") ||
			!call.prompt.some(
				(message) =>
					message.role !== "system" &&
					message.content.some(
						(part) =>
							part.type === "file" ||
							part.type === "reasoning-file" ||
							(part.type === "tool-result" &&
								part.output.type === "content" &&
								part.output.value.some((output) => output.type === "file")),
					),
			))
	);
}

function canFallback(error: unknown, call: LanguageModelV4CallOptions) {
	return (
		!call.abortSignal?.aborted &&
		(APICallError.isInstance(error) || isProviderStreamError(error)) &&
		error.isRetryable === true
	);
}

const preambleTypes = new Set<LanguageModelV4StreamPart["type"]>([
	"stream-start",
	"response-metadata",
	"text-start",
	"reasoning-start",
	"ping",
]);

function modelKey(model: LanguageModelV4) {
	return JSON.stringify([model.provider, model.modelId]);
}

export function routeModel(primary: LanguageModelV4, policy: ModelPolicy): LanguageModelV4 {
	function limit(call: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
		const cap = policy.maxOutputTokens;
		return cap === undefined
			? call
			: { ...call, maxOutputTokens: Math.min(cap, call.maxOutputTokens ?? cap) };
	}

	function* eligibleFallbacks(call: LanguageModelV4CallOptions) {
		// A provider can execute its own tools before it sends any output.
		if (call.tools?.some((tool) => tool.type === "provider")) {
			return;
		}

		const seen = new Set([modelKey(primary)]);
		const routes = policy.fallback
			? [policy.fallback, ...(policy.fallbacks ?? [])]
			: policy.fallbacks;
		for (const route of routes ?? []) {
			const identity = modelKey(route.model);
			if (!seen.has(identity) && supports(route, call)) {
				seen.add(identity);
				yield route.model;
			}
		}
	}

	async function route<T>(
		call: LanguageModelV4CallOptions,
		attempt: (
			model: LanguageModelV4,
			probe: boolean,
			settle: (usage?: LanguageModelV4Usage) => Promise<void>,
		) => Promise<{ result: T; usage?: LanguageModelV4Usage }>,
	) {
		const remaining = eligibleFallbacks(call);
		let model = primary;
		while (true) {
			const next = remaining.next().value;
			await policy.meter.admit(call);

			const attemptedModel = model;
			let settled = false;
			async function settle(usage?: LanguageModelV4Usage) {
				if (!settled) {
					settled = true;
					await policy.meter.settle(call, attemptedModel, usage);
				}
			}

			let outcome;
			try {
				if (attemptedModel !== primary) {
					call.abortSignal?.throwIfAborted();
				}
				outcome = await attempt(attemptedModel, next !== undefined, settle);
			} catch (error) {
				await settle();
				if (next === undefined || !canFallback(error, call)) {
					throw error;
				}
				model = next;
				continue;
			}

			if (outcome.usage !== undefined) {
				await settle(outcome.usage);
			}
			return outcome.result;
		}
	}

	return {
		specificationVersion: "v4",
		modelId: primary.modelId,
		provider: primary.provider,
		get supportedUrls() {
			return primary.supportedUrls;
		},
		doGenerate(options) {
			const call = limit(options);
			return route(call, async (model) => {
				const result = await model.doGenerate(call);
				return { result, usage: result.usage };
			});
		},
		doStream(options) {
			const call = limit(options);
			return route(call, async (model, probe, settle) => {
				const result = await model.doStream(call);
				const reader = result.stream.getReader();
				const head: Array<LanguageModelV4StreamPart> = [];
				if (probe) {
					try {
						// Keep preamble buffering bounded even if the provider keeps sending pings.
						while (head.length < 32) {
							const { done, value } = await reader.read();
							if (done) {
								break;
							}
							if (value.type === "error" && canFallback(value.error, call)) {
								throw value.error;
							}
							head.push(value);
							if (!preambleTypes.has(value.type)) {
								break;
							}
						}
					} catch (error) {
						void reader.cancel(error).catch(() => {});
						throw error;
					}
				}

				const stream = new ReadableStream<LanguageModelV4StreamPart>({
					async pull(controller) {
						try {
							const next = head.shift();
							const { done, value } = next ? { done: false, value: next } : await reader.read();
							if (done) {
								await settle();
								controller.close();
								return;
							}
							if (value.type === "finish") {
								await settle(value.usage);
							}
							controller.enqueue(value);
						} catch (error) {
							await settle();
							controller.error(error);
						}
					},
					async cancel(reason) {
						try {
							await settle();
						} finally {
							await reader.cancel(reason);
						}
					},
				});
				return { result: { ...result, stream } };
			});
		},
	};
}
