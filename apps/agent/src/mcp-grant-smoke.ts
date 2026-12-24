import { Approvals } from "./approvals.ts";
import { McpApprovals } from "./mcp-approvals.ts";
import { MCP_CALLBACK_PATH, McpOAuthProvider } from "./mcp-oauth.ts";
import { McpServers } from "./mcp.ts";
import type { McpApprovalBinding, McpCall, McpHost } from "./mcp.ts";
import { ownerMessage, ownerPress } from "./telegram.ts";

export const MCP_GRANT_SMOKE = "mcp-grants-smoke";
const OWNER = 1;
const ORIGIN = "https://fixture.invalid";
const SERVER_URL = ORIGIN + "/mcp";
const CALLBACK_URL = ORIGIN + MCP_CALLBACK_PATH;
const SERVER = "fixture";
const TOOL = "count_effect";
const INSPECT = "inspect_effect";
const PREVIEW = "preview_effect";
const DESCRIPTION = "Synthetic effect · 효과 조회";
const FIRST = "first";
const SECOND = "second";
const RUN = "messenger:fixture";
const MARKER = "synthetic-input";
const CALL: McpCall = { server: SERVER, tool: TOOL, input: { marker: MARKER } };

function requireCheck(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("MCP grant smoke assertion failed");
	}
}

function unexpected(): never {
	throw new Error("Unexpected MCP grant fixture operation");
}

function catalogTool(name: string) {
	return {
		serverId: SERVER,
		name,
		description: DESCRIPTION,
		inputSchema: {
			type: "object" as const,
			properties: { marker: { type: "string" } },
			required: ["marker"],
		},
	};
}

async function exerciseDiscovery(servers: McpServers, inspect: ReturnType<typeof catalogTool>) {
	const { execute } = servers.tool();
	const context = { toolCallId: MCP_GRANT_SMOKE, messages: [], context: {} };
	const list = (offset = 0, server = SERVER, query = "ＥＦＦＥＣＴ 효과") =>
		execute({ request: { operation: "list", server, query, limit: 1, offset } }, context);
	const describe = (tool: string) =>
		execute({ request: { operation: "describe", server: SERVER, tool } }, context);
	const command = (text: string) => servers.ownerCommand(`/mcp ${text}`, ORIGIN);
	const countSummary = { server: SERVER, tool: TOOL, mode: "ask", description: DESCRIPTION };
	const inspectSummary = { ...countSummary, tool: INSPECT, mode: "auto" };
	const page = async (
		result: ReturnType<typeof list>,
		tools: Array<typeof countSummary>,
		nextOffset: number | null,
	) => {
		const value = await result;
		requireCheck(
			typeof value === "object" &&
				value !== null &&
				"tools" in value &&
				JSON.stringify(value.tools) === JSON.stringify(tools) &&
				value.nextOffset === nextOffset,
		);
	};
	const unavailable = async (tool: string) => {
		const denied = await Promise.resolve(describe(tool)).then(
			() => false,
			(error: unknown) =>
				error instanceof Error && error.message === "The MCP tool is unavailable or has changed.",
		);
		requireCheck(denied);
	};

	requireCheck((await command(`trust ${SERVER} ${INSPECT}`)).includes(`${INSPECT} [auto]`));
	await page(list(), [countSummary], 1);
	await page(list(1), [inspectSummary], null);
	await page(list(0, "other"), [], null);
	await page(list(0, SERVER, "ＥＦＦＥＣＴ 없는"), [], null);
	await unavailable(PREVIEW);
	requireCheck(
		JSON.stringify(await describe(INSPECT)) ===
			JSON.stringify({ ...inspectSummary, inputSchema: inspect.inputSchema }),
	);

	inspect.inputSchema = { ...inspect.inputSchema, properties: { marker: { type: "number" } } };
	await page(list(), [countSummary], null);
	await unavailable(INSPECT);
	requireCheck((await command(`trust ${SERVER} ${INSPECT}`)).includes(`${INSPECT} [auto]`));
	requireCheck(
		JSON.stringify(await describe(INSPECT)) ===
			JSON.stringify({ ...inspectSummary, inputSchema: inspect.inputSchema }),
	);

	await command(`revoke ${SERVER} ${TOOL}`);
	await page(list(), [inspectSummary], null);
	await unavailable(TOOL);
	await command(`disable ${SERVER}`);
	await page(list(), [], null);
	await unavailable(INSPECT);
}

export async function exerciseMcpGrants(storage: DurableObjectStorage) {
	let effects = 0;
	let transportAttempts = 0;
	let duringResolution: (() => Promise<void>) | undefined;
	let beforeTransport: (() => Promise<void>) | undefined;
	let connected = false;
	const inspect = catalogTool(INSPECT);
	const catalog = [inspect, catalogTool(PREVIEW), catalogTool(TOOL)];
	const provider = new McpOAuthProvider(storage, MCP_GRANT_SMOKE, CALLBACK_URL, undefined);
	provider.serverId = SERVER;
	const transport = provider.wrapMcpFetch(async (url) => {
		requireCheck(url === SERVER_URL);
		effects++;
		return new Response("Local effect");
	});

	const host: McpHost = {
		mcp: {
			listTools: ({ serverId } = {}) => (connected && serverId === SERVER ? catalog : []),
			listServers: () =>
				connected ? [{ id: SERVER, server_url: SERVER_URL, callback_url: CALLBACK_URL }] : [],
			mcpConnections: {
				[SERVER]: {
					connectionState: "ready",
					get client() {
						return unexpected();
					},
					clearResumedSession: unexpected,
				},
			},
			waitForConnections: async () => {
				await duringResolution?.();
			},
			callTool: async ({ serverId, name, arguments: input }) => {
				transportAttempts++;
				requireCheck(serverId === SERVER && name === `${SERVER}.${TOOL}`);
				requireCheck(JSON.stringify(input) === JSON.stringify(CALL.input));
				await beforeTransport?.();
				const response = await transport(SERVER_URL);
				return { content: [{ type: "text", text: await response.text() }] };
			},
		},
		addMcpServer: async (name, url) => {
			requireCheck(!connected && name === SERVER && url === SERVER_URL);
			connected = true;
			return { state: "ready" };
		},
		reconnectMcpServer: unexpected,
		removeMcpServer: unexpected,
		tell: unexpected,
	};

	const servers = new McpServers(storage.kv, host);
	await servers.ownerCommand(`/mcp add ${SERVER} ${SERVER_URL}`, ORIGIN);
	requireCheck(
		(await servers.ownerCommand(`/mcp allow ${SERVER} ${TOOL}`, ORIGIN)).includes("[ask]"),
	);

	const approvals = new Approvals(
		storage,
		String(OWNER),
		async () => true,
		async () => {},
		unexpected,
	);
	approvals.setUp();
	const policy = new McpApprovals(approvals, servers);
	const bind = async (
		conversation: string,
		run = RUN,
		call = CALL,
	): Promise<McpApprovalBinding> => ({
		...(await policy.prepare(conversation, run, call)),
		decision: crypto.randomUUID(),
	});
	const dispatch = (conversation: string, binding: McpApprovalBinding, run = RUN, call = CALL) =>
		policy.dispatch(conversation, run, call, binding, AbortSignal.timeout(1000));

	const press = async (data: string, sender = OWNER) => {
		const callback = ownerPress(
			{
				callback_query: {
					id: "fixture",
					from: { id: sender },
					data,
					message: { chat: { type: "private" } },
				},
			},
			String(OWNER),
		);
		return callback && approvals.press(callback.data);
	};
	const command = async (text: string, sender = OWNER, type = "private") => {
		const route = ownerMessage(
			{
				message: { message_id: 1, text, from: { id: sender }, chat: { id: sender, type } },
			},
			String(OWNER),
		);
		return route?.input && approvals.ownerCommand(route.input);
	};

	const approve = async (choice: "approve" | "conversation" | "always") => {
		const binding = await bind(FIRST);
		const reuse = binding.reuse;
		requireCheck(reuse && !reuse.grant);
		await approvals.askFor(
			FIRST,
			[
				{
					executionId: binding.decision,
					run: RUN,
					action: "mcp_ask",
					summary: "Run the synthetic MCP tool.",
					input: JSON.stringify(CALL),
					mcp: {
						decision: binding.decision,
						target: binding.target,
						epoch: reuse.epoch,
						server: SERVER,
						tool: TOOL,
					},
				},
			],
			(run) => approvals.turnAccess(FIRST, run) === "owner",
		);
		const [row, extra] = approvals.pending();
		requireCheck(row && !extra);
		requireCheck((await press(`${choice}:${row.id}`, OWNER + 1)) === undefined);
		requireCheck(approvals.pending().length === 1);
		requireCheck((await press(`${choice}:${row.id}`))?.startsWith("Approved."));
		await expectEffect(FIRST, binding);
		return row.id;
	};

	async function expectEffect(conversation: string, binding: McpApprovalBinding) {
		const prior = effects;
		requireCheck((await dispatch(conversation, binding)) === "Local effect");
		requireCheck(effects === prior + 1);
	}

	async function expectDenied(attempt: () => Promise<string>, reason: RegExp) {
		const prior = effects;
		try {
			await attempt();
		} catch (error) {
			requireCheck(error instanceof Error && reason.test(error.message) && effects === prior);
			return;
		}
		unexpected();
	}

	const noLongerApplies = /MCP approval no longer applies/u;
	const noSaved = "No saved MCP approvals.";
	const listed = "/approvals grants";
	await approve("approve");
	requireCheck((await command(listed))?.startsWith(noSaved));
	const fresh = await bind(FIRST);
	requireCheck(fresh.reuse && !fresh.reuse.grant);
	await expectDenied(() => dispatch(FIRST, fresh), noLongerApplies);

	const scoped = await approve("conversation");
	const scopedList = await command(listed);
	requireCheck(
		scopedList?.includes(`${scoped} · ${SERVER}/${TOOL} · first until reset or revoked`),
	);
	requireCheck(!scopedList?.includes(MARKER));
	const matching = await bind(FIRST);
	requireCheck(matching.reuse?.grant === scoped);
	await expectEffect(FIRST, matching);
	const separate = await bind(SECOND);
	requireCheck(separate.reuse && !separate.reuse.grant);
	await expectDenied(() => dispatch(SECOND, separate), noLongerApplies);
	const different = { ...CALL, input: { marker: "different" } };
	const changed = await bind(FIRST, RUN, different);
	requireCheck(changed.reuse && !changed.reuse.grant);
	await expectDenied(() => dispatch(FIRST, matching, RUN, different), /MCP approval is stale/u);
	await policy.reset(FIRST, async () => {
		await expectDenied(() => dispatch(FIRST, matching), noLongerApplies);
	});
	requireCheck((await command(listed))?.startsWith(noSaved));
	requireCheck(!(await bind(FIRST)).reuse?.grant);
	await expectDenied(() => dispatch(FIRST, matching), noLongerApplies);

	const permanent = await approve("always");
	const revoke = `/approvals revoke ${permanent}`;
	requireCheck((await command(listed, OWNER + 1)) === undefined);
	requireCheck((await command(revoke, OWNER + 1)) === undefined);
	requireCheck((await command(revoke, OWNER, "group")) === undefined);
	const permanentList = await command(listed);
	requireCheck(permanentList?.includes(`${permanent} · ${SERVER}/${TOOL} · Always until revoked`));
	requireCheck(!permanentList?.includes(MARKER));
	await policy.reset(FIRST, async () => {});
	const reusable = await bind(SECOND);
	requireCheck(reusable.reuse?.grant === permanent);
	await expectEffect(SECOND, reusable);
	for (const run of ["schedule:fixture", "event:fixture", "delegate:fixture"]) {
		requireCheck(!(await bind(SECOND, run)).reuse);
		await expectDenied(() => dispatch(SECOND, reusable, run), noLongerApplies);
	}

	const before = transportAttempts;
	beforeTransport = async () => {
		requireCheck((await command(revoke)) === "Saved MCP approval revoked.");
	};
	await expectDenied(() => dispatch(SECOND, reusable), noLongerApplies);
	beforeTransport = undefined;
	requireCheck(transportAttempts === before + 1);
	await expectDenied(() => dispatch(SECOND, reusable), noLongerApplies);
	requireCheck(transportAttempts === before + 1);
	requireCheck((await command(listed))?.startsWith(noSaved));
	const revoked = await bind(SECOND);
	requireCheck(revoked.reuse && !revoked.reuse.grant);
	await expectDenied(() => dispatch(SECOND, revoked), noLongerApplies);
	const resolvingGrant = await approve("always");
	const resolving = await bind(SECOND);
	requireCheck(resolving.reuse?.grant === resolvingGrant);
	const beforeResolving = transportAttempts;
	duringResolution = async () => {
		requireCheck(
			(await command(`/approvals revoke ${resolvingGrant}`)) === "Saved MCP approval revoked.",
		);
	};
	await expectDenied(() => dispatch(SECOND, resolving), noLongerApplies);
	duringResolution = undefined;
	requireCheck(transportAttempts === beforeResolving && effects === 6);
	await exerciseDiscovery(servers, inspect);
	requireCheck(transportAttempts === beforeResolving && effects === 6);
	return true;
}
