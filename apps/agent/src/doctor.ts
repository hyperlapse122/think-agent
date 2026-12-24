import type { McpServers } from "./mcp.ts";
import type { diagnosticModelProbes, ModelSettings } from "./model-settings.ts";

const CHECK_TIMEOUT_MS = 5000;
const REQUIRED_BINDINGS = ["AI", "BROWSER", "LOADER", "SOUL"] as const;
const REQUIRED_SECRETS = [
	"TELEGRAM_BOT_TOKEN",
	"TELEGRAM_OWNER_ID",
	"TELEGRAM_WEBHOOK_SECRET",
] as const;
const OPTIONAL_SECRETS = [
	"OWNER_EVENT_SECRET",
	"OWNER_CLIENT_SECRET",
	"MCP_OAUTH_CLIENTS",
] as const;

async function reachable(check: () => Promise<boolean>) {
	const timer = new AbortController();
	try {
		return !!(await Promise.race([
			check(),
			scheduler.wait(CHECK_TIMEOUT_MS, { signal: timer.signal }),
		]));
	} catch {
		return false;
	} finally {
		timer.abort();
	}
}

function mcpLine({
	name,
	disabled,
	connection,
	signIn,
}: ReturnType<McpServers["diagnosticStates"]>[number]) {
	if (disabled) {
		return `${name}: disabled. Use /mcp enable ${name} to enable it.`;
	}
	if (signIn || connection === "authenticating") {
		return `${name}: unavailable. Use /mcp reconnect ${name} to sign in.`;
	}
	if (connection === "ready") {
		return `${name}: reachable (last connection).`;
	}
	if (connection === "failed") {
		return `${name}: unavailable. Use /mcp reconnect ${name} to retry.`;
	}
	return `${name}: unknown. Retry /doctor or use /mcp reconnect ${name}.`;
}

export async function inspectDoctor(env: Env, probes: ReturnType<typeof diagnosticModelProbes>) {
	const brain = env.SECOND_BRAIN;
	const [primary, fallback, memory] = await Promise.all([
		env.AI && env.AI_GATEWAY_ID ? reachable(probes.primary) : false,
		probes.fallback ? !!env.AI && reachable(probes.fallback) : undefined,
		brain ? reachable(async () => Array.isArray((await brain.catalog()).tools)) : undefined,
	]);
	return {
		bindings: REQUIRED_BINDINGS.map((name) => ({ name, configured: !!env[name] })),
		secrets: REQUIRED_SECRETS.map((name) => ({ name, configured: !!env[name]?.trim() })),
		primary,
		fallback,
		memory,
	};
}

export async function doctorReport(env: Env, models: ModelSettings, servers: McpServers) {
	const { bindings, secrets, primary, fallback, memory } = await inspectDoctor(
		env,
		models.diagnosticProbes(),
	);
	const mcp = servers.diagnosticStates().map(mcpLine);
	return [
		...bindings.map(({ name, configured }) =>
			configured
				? `${name} binding: configured`
				: `${name} binding: unavailable. Restore it and redeploy.`,
		),
		memory === undefined
			? "Second Brain: disabled. Set MEMORY_ENABLED=true and redeploy to enable it."
			: memory
				? "Second Brain: reachable"
				: "Second Brain: unavailable. Check the service binding and the Second Brain Worker.",
		"",
		...secrets.map(({ name, configured }) =>
			configured
				? `${name}: configured`
				: `${name}: unavailable. Set the Worker secret and redeploy.`,
		),
		...OPTIONAL_SECRETS.map((name) =>
			env[name]?.trim()
				? `${name}: configured`
				: `${name}: disabled. Set the Worker secret if needed.`,
		),
		"",
		primary
			? "Anthropic model: reachable (model metadata)"
			: "Anthropic model: unavailable. Check the AI Gateway binding and Anthropic credentials, then check /model.",
		fallback === undefined
			? "Workers AI fallback: disabled. Choose a fallback in /model to enable it."
			: fallback
				? "Workers AI fallback: reachable (model metadata)"
				: "Workers AI fallback: unavailable. Check the AI binding and choose a listed fallback in /model.",
		"Exa: unknown. Check the provider key in AI Gateway if web search fails.",
		env.WEB_SEARCH_FALLBACK
			? "Web search fallback: unknown. Check the provider key in AI Gateway if fallback search fails."
			: "Web search fallback: disabled.",
		"ElevenLabs: unknown. Check the provider key in AI Gateway if speech fails.",
		"",
		"MCP servers",
		...(mcp.length ? mcp : ["No servers registered. Use /mcp to add one."]),
	].join("\n");
}
