import { action } from "@cloudflare/think";
import type { LanguageModel } from "ai";
import { FILE_EDIT_ACTION, fileEditActionInput } from "./delegate-files.ts";

export function delegatedEditAction(
	apply: (run: string, requestId: string, toolCallId: string) => Promise<string>,
) {
	return action({
		description: "Present one owner-requested workspace edit for approval.",
		approvalSummary: "Apply delegated workspace edit",
		inputSchema: fileEditActionInput,
		kind: "durable-pause",
		approval: true,
		execute: ({ run }, { requestId, toolCallId, signal }) => {
			signal.throwIfAborted();
			return apply(run, requestId, toolCallId);
		},
	});
}

type LocalModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Stream = Awaited<ReturnType<LocalModel["doStream"]>>["stream"];
type Part = Stream extends ReadableStream<infer Chunk> ? Chunk : never;
const noTokens = {
	inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 0, text: 0, reasoning: 0 },
};

// Think parks actions from tool calls. The server already knows which draft to park, so this
// turn submits that call locally without sending the draft, its source or the transcript to AI.
export function editApprovalTurn(run?: string): LocalModel {
	return {
		specificationVersion: "v4",
		provider: "local",
		modelId: "delegated-edit-approval",
		supportedUrls: {},
		async doGenerate() {
			throw new Error("The approval turn requires streaming.");
		},
		async doStream() {
			return {
				stream: new ReadableStream<Part>({
					start(controller) {
						controller.enqueue({ type: "stream-start", warnings: [] });
						if (run) {
							controller.enqueue({
								type: "tool-call",
								toolCallId: crypto.randomUUID(),
								toolName: FILE_EDIT_ACTION,
								input: JSON.stringify({ run }),
							});
						}
						controller.enqueue({
							type: "finish",
							finishReason: { unified: run ? "tool-calls" : "stop", raw: undefined },
							usage: noTokens,
						});
						controller.close();
					},
				}),
			};
		},
	};
}
