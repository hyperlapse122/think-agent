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

type ModelPolicy = {
  fallback?: ModelRoute;
  maxOutputTokens?: number;
  recordUsage: (model: LanguageModelV4, usage: LanguageModelV4Usage) => void;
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
          message.content.some((part) => part.type === "file" || part.type === "reasoning-file"),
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

export function routeModel(primary: LanguageModelV4, policy: ModelPolicy): LanguageModelV4 {
  function limit(call: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
    const cap = policy.maxOutputTokens;
    return cap === undefined
      ? call
      : { ...call, maxOutputTokens: Math.min(cap, call.maxOutputTokens ?? cap) };
  }

  async function route<T>(
    call: LanguageModelV4CallOptions,
    attempt: (model: LanguageModelV4, probe: boolean) => Promise<T>,
  ) {
    const fallback = policy.fallback;
    const eligible = fallback && supports(fallback, call);
    try {
      return await attempt(primary, Boolean(eligible));
    } catch (error) {
      if (!eligible || !canFallback(error, call)) throw error;
      return attempt(fallback.model, false);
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
        policy.recordUsage(model, result.usage);
        return result;
      });
    },
    doStream(options) {
      const call = limit(options);
      return route(call, async (model, probe) => {
        const result = await model.doStream(call);
        const observed = result.stream.pipeThrough(
          new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
            transform(part, controller) {
              if (part.type === "finish") policy.recordUsage(model, part.usage);
              controller.enqueue(part);
            },
          }),
        );
        if (!probe) return { ...result, stream: observed };

        const reader = observed.getReader();
        const head: Array<LanguageModelV4StreamPart> = [];
        try {
          // Limit buffering even if a provider sends an endless series of pings.
          while (head.length < 32) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.type === "error" && canFallback(value.error, call)) throw value.error;
            head.push(value);
            if (!preambleTypes.has(value.type)) break;
          }
        } catch (error) {
          void reader.cancel(error).catch(() => {});
          throw error;
        }

        return {
          ...result,
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async pull(controller) {
              const next = head.shift();
              if (next) {
                controller.enqueue(next);
                return;
              }
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            },
            cancel: (reason) => reader.cancel(reason),
          }),
        };
      });
    },
  };
}
