import { forAISDKTools } from "@cloudflare/computer/tools/ai-sdk";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import type { CodemodeResult } from "@earendil-works/pi-codemode/cloudflare";
import {
	CODEMODE_DESCRIPTION,
	codemodeSection,
	DISCOVERY_GLOBALS,
	discover,
} from "@earendil-works/pi-codemode/discovery";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { asSchema, tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import { REPORT_TOOL_DENIED } from "./report-tools.ts";
import { checkToolOutput, guardToolOutputs } from "./tool-output.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
const CHARS_PER_TOKEN = 4;
// A script that computes without awaiting a tool blocks the whole object until this runs out.
const INTERRUPT_BUDGET = 50_000;
// The isolate has 128 MB.
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
// One entry per key, because a single entry would pass the 2 MB value limit.
const STORE_PREFIX = "codemode:store:";
const scriptArguments = z.record(z.string(), z.json());

export type Exposure = "direct" | "codemode";

/** A source of tools that share a name prefix and instructions. */
export interface Namespace {
	name: string;
	instructions: string;
	exposure: Exposure;
	/** Overrides `exposure` for single tools, by their name without the prefix. */
	toolExposure: Readonly<Record<string, Exposure>>;
	/** Keyed `<name>__<tool>`. */
	tools: ToolSet;
}

/** The namespaces' tools that the model is offered itself. */
export function directTools(namespaces: Array<Namespace>): ToolSet {
	return Object.fromEntries(
		namespaces.flatMap(({ name, exposure, toolExposure, tools }) =>
			Object.entries(tools).filter(
				([key]) => (toolExposure[key.slice(name.length + 2)] ?? exposure) === "direct",
			),
		),
	);
}

function describeNamespaces(namespaces: Array<Namespace>) {
	return namespaces.map(({ name, instructions }) => ({
		name,
		instructions,
		description: instructions.split("\n", 1)[0],
	}));
}

/** The prompt section that lists the namespaces. */
export function namespaceSection(namespaces: Array<Namespace>): string {
	return codemodeSection({ tools: [], namespaces: describeNamespaces(namespaces) }, 0) ?? "";
}

/** Keeps the start and the end of output that is over the budget. */
function truncate(text: string, maxTokens: number) {
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (text.length <= budget) {
		return text;
	}
	const head = Math.floor(budget / 2);
	const tail = budget - head;
	const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
	return [
		`Warning: truncated output (original token count: ${tokens(text.length)})`,
		`Total output lines: ${text.split("\n").length}`,
		"",
		`${text.slice(0, head)}…${tokens(text.length - budget)} tokens truncated…${text.slice(text.length - tail)}`,
	].join("\n");
}

function describeFailure({ error, calls }: Extract<CodemodeResult, { ok: false }>) {
	const reason =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: `Script ${error.kind} error: ${error.message}`;
	const made =
		calls.length === 0
			? "No tool calls were made."
			: `Tool calls made before the failure (they are not undone): ${calls.map(({ name, status }) => `${name} (${status})`).join(", ")}`;
	return `Script error:\n${reason}\n\n${made}`;
}

function formatResult(result: CodemodeResult) {
	const printed: Array<string> = [];
	const logged: Array<string> = [];
	for (const item of result.output) {
		if (item.type === "image") {
			printed.push("[An image was left out: image() isn't supported here.]");
		} else {
			(item.console ? logged : printed).push(item.text);
		}
	}
	if (result.ok && result.value !== undefined) {
		const value = checkToolOutput(result.value);
		printed.push(typeof value === "string" ? value : JSON.stringify(value));
	}
	const parts =
		printed.length > 1
			? printed.map((text, index) => `==> text ${index + 1}/${printed.length} <==\n${text}`)
			: printed;
	if (logged.length > 0) {
		parts.push(`<console_output>\n${logged.join("\n")}\n</console_output>`);
	}
	if (!result.ok) {
		parts.push(describeFailure(result));
	}
	return parts.join("\n");
}

/** What scripts call: each tool checks its arguments as for a model's call, and resolves with text. */
async function sandboxTools(
	tools: ToolSet,
	namespaces: Array<Namespace>,
	allowed: (name: string) => boolean,
) {
	const namespaceOf = new Map(
		namespaces.flatMap((namespace) =>
			Object.keys(namespace.tools).map((key) => [key, namespace.name]),
		),
	);
	return Promise.all(
		Object.entries(guardToolOutputs(tools))
			.filter(([name]) => allowed(name))
			.flatMap(([key, offered]) =>
				// No binding for a tool that code can't run.
				forAISDKTools({ [key]: offered })().map(async (binding) => {
					const { description, inputSchema } = offered;
					return {
						name: binding.name,
						namespace: namespaceOf.get(binding.name),
						...(typeof description === "string" && { description }),
						inputSchema: { ...(await asSchema(inputSchema).jsonSchema) },
						async execute(args: unknown, { signal }: { signal: AbortSignal }) {
							if (!allowed(binding.name)) {
								throw new Error(REPORT_TOOL_DENIED);
							}
							const result = await binding.call(
								scriptArguments.parse(args ?? {}),
								// The binding reads only the signal.
								// oxlint-disable-next-line typescript/no-unsafe-type-assertion
								{ signal } as Parameters<typeof binding.call>[1],
							);
							if (result.isError) {
								throw new Error(result.text);
							}
							return result.text;
						},
					};
				}),
			),
	);
}

/**
 * The `codemode` tool, after pi's: it runs a script that can call `tools` and every namespace's
 * tools. `store()` and `load()` keep their values in `kv`.
 */
export function createCodemodeTool({
	tools,
	namespaces,
	kv,
	allowed = () => true,
}: {
	tools: () => Promise<ToolSet>;
	namespaces: Array<Namespace>;
	kv: SyncKvStorage;
	allowed?: (name: string) => boolean;
}) {
	return tool({
		description: `${CODEMODE_DESCRIPTION}\n\`image()\` isn't supported here.`,
		inputSchema: z.object({ code: z.string().describe("Raw JavaScript source.") }),
		execute: async ({ code }, { abortSignal }) => {
			const source = parseCodemodeSource(code);
			const scriptable = await tools();
			for (const namespace of namespaces) {
				Object.assign(scriptable, namespace.tools);
			}
			const nested = await sandboxTools(scriptable, namespaces, allowed);
			const catalog = { tools: nested, namespaces: describeNamespaces(namespaces) };
			const sandbox = createInlineCodemodeSandbox({
				tools: nested,
				globals: DISCOVERY_GLOBALS.map((name) => ({
					name,
					spread: true,
					// A spread global gets the argument list.
					execute: (args: unknown) => discover(catalog, name, [args].flat()),
				})),
				timeoutMs: source.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				interruptBudget: INTERRUPT_BUDGET,
				memoryLimitBytes: MEMORY_LIMIT_BYTES,
			});
			let result: CodemodeResult;
			try {
				result = await sandbox.execute(source.code, {
					signal: abortSignal,
					store: Object.fromEntries(
						Array.from(kv.list({ prefix: STORE_PREFIX }), ([key, value]) => [
							key.slice(STORE_PREFIX.length),
							value,
						]),
					),
				});
			} finally {
				await sandbox.close();
			}
			if (result.ok) {
				for (const [key, value] of Object.entries(result.storeWrites.set)) {
					kv.put(STORE_PREFIX + key, value);
				}
				for (const key of result.storeWrites.delete) {
					kv.delete(STORE_PREFIX + key);
				}
			}
			// Half of a cut emoji would stay in the conversation, and it isn't valid in a model request.
			const output = truncate(
				checkToolOutput(formatResult(result)),
				source.options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
			).toWellFormed();
			if (!result.ok) {
				throw new Error(output);
			}
			return output;
		},
	});
}
