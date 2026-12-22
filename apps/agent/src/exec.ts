import type { Workspace } from "@cloudflare/computer";
import { defineExec } from "@cloudflare/computer/tools/core";
import { tool } from "ai";

type Value = string | number | boolean | null | undefined | Array<Value> | { [key: string]: Value };

function toWellFormed(value: unknown): Value {
	if (typeof value === "string") {
		return value.toWellFormed();
	}
	if (Array.isArray(value)) {
		return value.map(toWellFormed);
	}
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key.toWellFormed(), toWellFormed(item)]),
		);
	}
	// The codemode backend lets a script return nothing else.
	return typeof value === "number" || typeof value === "boolean" || value === null
		? value
		: undefined;
}

/**
 * Think's own `exec` tool, except that its output is well-formed. Half of a cut emoji would stay in
 * the conversation, and it isn't valid in a model request.
 */
export function createExecTool(workspace: Workspace) {
	const exec = defineExec({ workspace });
	return tool({
		description: exec.description,
		inputSchema: exec.inputSchema,
		async *execute(input, { abortSignal, toolCallId }) {
			for await (const output of exec.execute(input, { abortSignal, toolCallId })) {
				yield toWellFormed(output);
			}
		},
	});
}
