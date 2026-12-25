import type { Workspace } from "@cloudflare/computer";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";
import { action } from "@cloudflare/think";
import type { Think } from "@cloudflare/think";
import { jsonSchema, tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import { BrowserSessions, browserOpenAction } from "./browser.ts";
import { Checkpoints } from "./checkpoints.ts";
import type { Hub, SharedTools } from "./chat.ts";
import { createCodemodeTool, directTools } from "./codemode.ts";
import type { Namespace } from "./codemode.ts";
import type { Caller, Delegations } from "./delegate.ts";
import type { TurnAccess } from "./dispatch-policy.ts";
import { createExecTool } from "./exec.ts";
import { mcpAskAction } from "./mcp.ts";
import type { McpServers } from "./mcp.ts";
import type { Monitors } from "./monitors.ts";
import type { reminderTools } from "./reminders.ts";
import { REPORT_PROPOSAL, reportProposalAction } from "./report-proposal.ts";
import { REPORT_TOOL_DENIED } from "./report-tools.ts";
import { memoryAdminAction, readSecondBrain, secondBrainReads } from "./second-brain.ts";
import type { Skills } from "./skills.ts";
import { checkToolOutput, guardToolOutputs, safeToolError } from "./tool-output.ts";
import type { Transcript } from "./transcript.ts";
import { UrlGrants, webTools } from "./web.ts";

type SharedBindings = WebBindings & {
	caller: Caller;
	reportToolAllowed: (name: string) => boolean;
	access: () => TurnAccess;
	browsers: BrowserSessions;
	reminders: (conversation: string, access: () => TurnAccess) => ReturnType<typeof reminderTools>;
	workspace: Workspace;
	delegations: Delegations;
	servers: McpServers;
	monitors: Monitors;
	skills: Skills;
	memory?: { namespaces: Array<Namespace>; kv: DurableObjectStorage["kv"] };
};
type WebBindings = {
	env: Env;
	grants: UrlGrants;
	webAllowed: () => boolean | Promise<boolean>;
	reportAllowed?: (name: string) => boolean | Promise<boolean>;
};
type ChatBindings = { env: Env; conversation: string; hub: () => Hub | Promise<Hub> };
type LocalBindings = {
	transcript: Transcript;
	report: (() => Promise<string>) | undefined;
};
type NamedBindings = { env: Env; storage: DurableObjectStorage; conversation: string };
type Actions = Awaited<ReturnType<Think<Env>["getActions"]>>;
type SharedToolBindings = SharedBindings & {
	web: ReturnType<typeof webTools>;
	mcp: ReturnType<McpServers["tool"]>;
};

// Shared tools are the only tools callable over the named-conversation RPC.
type Capability = {
	shared?: (bindings: SharedToolBindings) => ToolSet;
	local?: (bindings: LocalBindings) => ToolSet;
	namedOutput?: (bindings: NamedBindings) => ToolSet;
	delegate?: (bindings: WebBindings, names: Array<string> | null) => ToolSet | Promise<ToolSet>;
	actions?: (bindings: ChatBindings) => Actions;
};

const capabilities: ReadonlyArray<Capability> = [
	{
		shared: ({ web }) => web,
		namedOutput: ({ env, storage }) => webTools(env, new UrlGrants(storage.sql), () => false),
		delegate: ({ env, grants, webAllowed, reportAllowed }) =>
			webTools(env, grants, webAllowed, reportAllowed),
	},
	{
		shared: ({ browsers, caller, access }) => ({
			browser: browsers.tool(caller.conversation, () => access() !== "none"),
		}),
		namedOutput: ({ env, storage, conversation }) => ({
			browser: new BrowserSessions(storage.kv, env).tool(conversation, () => false),
		}),
		actions: ({ hub, conversation }) => ({
			browser_open: browserOpenAction(async (request, run) =>
				(await hub()).openBrowser(conversation, request, run),
			),
		}),
	},
	{
		shared: ({ reminders, caller, access }) => reminders(caller.conversation, access),
		actions: ({ hub, conversation }) => ({
			[REPORT_PROPOSAL]: reportProposalAction(
				async (input, run) => (await hub()).prepareReportProposal(conversation, run, input),
				async (terms, run, signal) =>
					(await hub()).dispatchReportProposal(conversation, run, terms, signal),
			),
		}),
	},
	{
		shared: ({ workspace }) => ({ checkpoint: new Checkpoints(workspace).tool() }),
	},
	{
		shared: ({ delegations, caller }) => ({ delegate: delegations.tool(caller) }),
	},
	{
		// Replaces the exec tool that Think offers for the workspace.
		shared: ({ workspace }) => ({ exec: createExecTool(workspace) }),
	},
	{
		shared: ({ mcp }) => ({ mcp }),
		actions: ({ hub, conversation }) => ({
			mcp_ask: mcpAskAction(
				async (call, run) => (await hub()).prepareMcpApproval(conversation, run, call),
				async (call, binding, run, signal) =>
					(await hub()).dispatchMcpApproval(conversation, run, call, binding, signal),
			),
		}),
	},
	{
		shared: ({ monitors, caller, access }) => ({
			monitor: monitors.tool(caller.conversation, access),
		}),
	},
	{
		shared: ({ skills }) => ({ skills: skills.tool() }),
	},
	{
		shared: ({ memory, env, grants, webAllowed, servers, workspace, reportToolAllowed }) => {
			if (!memory) {
				return {};
			}
			const allowed = (name: string) => reportToolAllowed("codemode") && reportToolAllowed(name);
			return {
				...directTools(memory.namespaces),
				codemode: createCodemodeTool({
					tools: async () => ({
						...((await webAllowed()) && webTools(env, grants, webAllowed, allowed)),
						mcp: servers.tool(allowed),
						...createAITools({ workspace }),
					}),
					...memory,
					allowed,
				}),
			};
		},
		delegate: async ({ env: { SECOND_BRAIN: brain } }, names) =>
			brain && (names === null || names.some((name) => name.startsWith("second_brain__")))
				? secondBrainReads(brain, await readSecondBrain(() => brain.catalog()))
				: {},
		actions: ({ env: { SECOND_BRAIN: brain } }): Actions =>
			brain ? { memory_admin: memoryAdminAction(brain) } : {},
	},
	{
		local: ({ report }): ToolSet =>
			report
				? {
						report_capability: tool({
							description:
								"Report a missing capability revealed by the owner's current direct Telegram message. Use when no available tool can fulfill the owner's request, or the owner describes a recurring limitation or requests a missing feature. Pass no conversation data.",
							inputSchema: z.strictObject({}),
							execute: report,
						}),
					}
				: {},
	},
	{
		local: ({ transcript }) => ({ search_conversation: transcript.tool() }),
	},
];

export function bindSharedTools(bindings: SharedBindings): ToolSet {
	const bound = {
		...bindings,
		web: webTools(bindings.env, bindings.grants, bindings.webAllowed, bindings.reportToolAllowed),
		mcp: bindings.servers.tool(bindings.reportToolAllowed),
	};
	return guardToolOutputs(
		Object.fromEntries(capabilities.flatMap(({ shared }) => Object.entries(shared?.(bound) ?? {}))),
		(name) => {
			if (!bindings.reportToolAllowed(name)) {
				throw new Error(REPORT_TOOL_DENIED);
			}
		},
	);
}

export function bindLocalTools(bindings: LocalBindings): ToolSet {
	return guardToolOutputs(
		Object.fromEntries(
			capabilities.flatMap(({ local }) => Object.entries(local?.(bindings) ?? {})),
		),
	);
}

export function bindActions(
	bindings: ChatBindings & {
		actionRefusal: (run: string, name: string) => Promise<string | undefined>;
	},
): Actions {
	return Object.fromEntries(
		capabilities.flatMap(({ actions }) =>
			Object.entries(actions?.(bindings) ?? {}).map(([name, { config }]) => [
				name,
				action({
					...config,
					async execute(...args: Parameters<typeof config.execute>) {
						try {
							const context = args[1];
							const refusal = await bindings.actionRefusal(context.requestId, name);
							if (refusal) {
								throw new Error(refusal);
							}
							context.signal.throwIfAborted();
							return checkToolOutput(await config.execute(...args));
						} catch (error) {
							throw safeToolError(error);
						}
					},
				}),
			]),
		),
	);
}

export async function bindDelegateTools(
	bindings: WebBindings,
	names: Array<string> | null,
): Promise<ToolSet> {
	const sets = await Promise.all(capabilities.map(({ delegate }) => delegate?.(bindings, names)));
	return Object.fromEntries(
		sets.flatMap((set) =>
			Object.entries(set ?? {}).filter(([name]) => names === null || names.includes(name)),
		),
	);
}

export function bindNamedTools(
	descriptions: SharedTools["tools"],
	bindings: NamedBindings,
	call: (name: string, input: unknown, id: string, signal?: AbortSignal) => Promise<string>,
): ToolSet {
	const local: ToolSet = Object.fromEntries(
		capabilities.flatMap(({ namedOutput }) => Object.entries(namedOutput?.(bindings) ?? {})),
	);
	return guardToolOutputs(
		Object.fromEntries(
			descriptions.map(({ name, description, inputSchema }) => [
				name,
				tool({
					description,
					inputSchema: jsonSchema(inputSchema),
					toModelOutput: local[name]?.toModelOutput,
					execute: async (input, { toolCallId, abortSignal }) => {
						const result = await call(name, input, toolCallId, abortSignal);
						const value: unknown = JSON.parse(result);
						return value;
					},
				}),
			]),
		),
	);
}
