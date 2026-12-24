import type { ModelMessage, ToolResultPart, ToolSet, UIMessage } from "ai";
import { containsCredentialFields, CREDENTIAL_BLOCKED } from "./credential-filter.ts";
import { REPORT_TOOL_DENIED } from "./report-tools.ts";

export function checkToolOutput<T>(output: T): T {
	if (containsCredentialFields(output)) {
		throw new Error(CREDENTIAL_BLOCKED);
	}
	return output;
}

export function safeToolError(error: unknown) {
	return containsCredentialFields(error) ? new Error(CREDENTIAL_BLOCKED) : error;
}

type ExecutionObserver = (toolName: string) => ((succeeded: boolean) => void) | undefined;

async function* checkedStream(
	stream: AsyncIterable<unknown>,
	finish?: (succeeded: boolean) => void,
) {
	try {
		for await (const output of stream) {
			yield checkToolOutput(output);
		}
		finish?.(true);
	} catch (error) {
		finish?.(false);
		throw safeToolError(error);
	}
}

function isStream(output: unknown): output is AsyncIterable<unknown> {
	return (
		typeof output === "object" &&
		output !== null &&
		Symbol.asyncIterator in output &&
		typeof output[Symbol.asyncIterator] === "function"
	);
}

export function guardToolOutputs(tools: ToolSet, observe?: ExecutionObserver): ToolSet {
	return Object.fromEntries(
		Object.entries(tools).map(([name, { execute, toModelOutput, ...definition }]) => [
			name,
			{
				...definition,
				...(execute && {
					execute: (...args: Parameters<typeof execute>) => {
						const finish = observe?.(name);
						try {
							const result: unknown = execute(...args);
							return isStream(result)
								? checkedStream(result, finish)
								: Promise.resolve(result)
										.then(checkToolOutput)
										.then(
											(output) => {
												finish?.(true);
												return output;
											},
											(error: unknown) => {
												finish?.(false);
												throw safeToolError(error);
											},
										);
						} catch (error) {
							finish?.(false);
							throw safeToolError(error);
						}
					},
				}),
				...(toModelOutput && {
					toModelOutput: async (options: Parameters<typeof toModelOutput>[0]) => {
						if (options.output === REPORT_TOOL_DENIED) {
							return { type: "error-text" as const, value: REPORT_TOOL_DENIED };
						}
						if (containsCredentialFields(options.output)) {
							return { type: "error-text" as const, value: CREDENTIAL_BLOCKED };
						}
						try {
							const output = await toModelOutput(options);
							return containsCredentialFields(output)
								? { type: "error-text" as const, value: CREDENTIAL_BLOCKED }
								: output;
						} catch (error) {
							throw safeToolError(error);
						}
					},
				}),
			},
		]),
	);
}

const WORKSPACE_TOOLS = new Set([
	"read",
	"ls",
	"grep",
	"find",
	"write",
	"edit",
	"delete",
	"exec",
	"publish",
]);

export function guardWorkspaceOutputs(tools: ToolSet) {
	return guardToolOutputs(
		Object.fromEntries(Object.entries(tools).filter(([name]) => WORKSPACE_TOOLS.has(name))),
	);
}

export function scanModelToolOutputs(messages: Array<ModelMessage>, history: Array<UIMessage>) {
	const blocked = new Set<string>();
	for (const { parts } of history) {
		for (const part of parts) {
			if (
				"toolCallId" in part &&
				(("output" in part && containsCredentialFields(part.output)) ||
					("errorText" in part && containsCredentialFields(part.errorText)))
			) {
				blocked.add(part.toolCallId);
			}
		}
	}
	let changed = false;
	const scan = (part: ToolResultPart): ToolResultPart => {
		if (!blocked.has(part.toolCallId) && !containsCredentialFields(part.output)) {
			return part;
		}
		changed = true;
		return { ...part, output: { type: "error-text", value: CREDENTIAL_BLOCKED } };
	};
	const scanned = messages.map((message): ModelMessage => {
		if (message.role === "tool") {
			return {
				...message,
				content: message.content.map((part) => (part.type === "tool-result" ? scan(part) : part)),
			};
		}
		if (message.role === "assistant" && Array.isArray(message.content)) {
			return {
				...message,
				content: message.content.map((part) => (part.type === "tool-result" ? scan(part) : part)),
			};
		}
		return message;
	});
	return changed ? { messages: scanned } : undefined;
}
