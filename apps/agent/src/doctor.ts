import type { McpServers } from "./mcp.ts";
import { fallbackRoutes } from "./fallback-routes.ts";
import type { ModelTarget } from "./fallback-routes.ts";
import { modelMetadataAvailable } from "./model-settings.ts";
import type { ModelSettings } from "./model-settings.ts";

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

export async function inspectDoctor(env: Env, primary: ModelTarget, fallbacks: Array<ModelTarget>) {
	const brain = env.SECOND_BRAIN;
	const [primaryAvailable, fallbackAvailability, memory] = await Promise.all([
		reachable(() => modelMetadataAvailable(env, primary)),
		Promise.all(
			fallbacks.map(async (target) => ({
				...target,
				available: await reachable(() => modelMetadataAvailable(env, target)),
			})),
		),
		brain ? reachable(async () => Array.isArray((await brain.catalog()).tools)) : undefined,
	]);
	return {
		bindings: REQUIRED_BINDINGS.map((name) => ({ name, configured: !!env[name] })),
		secrets: REQUIRED_SECRETS.map((name) => ({ name, configured: !!env[name]?.trim() })),
		primary: primaryAvailable,
		fallbacks: fallbackAvailability,
		memory,
	};
}

function modelLine(provider: ModelTarget["provider"], label: string, available: boolean) {
	const source = provider === "anthropic" ? "Anthropic" : "Workers AI";
	const binding = provider === "anthropic" ? "AI Gateway" : "the AI binding";
	return available
		? `${source} ${label}: reachable (model metadata)`
		: `${source} ${label}: unavailable. Check ${binding} and the model in /model.`;
}

export async function doctorReport(
	env: Env,
	models: ModelSettings,
	servers: Pick<McpServers, "diagnosticStates">,
) {
	const selection = await models.resolve();
	const provider = selection.provider ?? "anthropic";
	const { bindings, secrets, primary, fallbacks, memory } = await inspectDoctor(
		env,
		{ provider, id: selection.primary },
		fallbackRoutes(env, selection),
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
		modelLine(provider, "model", primary),
		...(fallbacks.length
			? fallbacks.map(({ provider, id, available }) =>
					modelLine(provider, `fallback (${id})`, available),
				)
			: ["Model fallback: disabled. Choose a fallback in /model to enable it."]),
		...selection.warnings,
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
