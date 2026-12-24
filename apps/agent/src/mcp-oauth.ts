import { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
import {
	auth,
	OAuthError,
	SdkHttpError,
	SseError,
	RegistrationRejectedError,
} from "@modelcontextprotocol/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

export const MCP_CALLBACK_PATH = "/mcp/callback";
export const CLIENT_METADATA_PATH = "/oauth/client.json";

/** What the agent says of itself to an authorization server, with and without registration. */
function clientMetadata(callbackUrl: string) {
	return {
		client_name: "Think Agent",
		client_uri: new URL(callbackUrl).origin,
		redirect_uris: [callbackUrl],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
	};
}

/** The Client ID Metadata Document, whose own URL is the client ID. */
export function clientMetadataDocument(origin: string) {
	return {
		client_id: new URL(CLIENT_METADATA_PATH, origin).href,
		...clientMetadata(new URL(MCP_CALLBACK_PATH, origin).href),
	};
}

const clientsSchema = z.record(
	z.string(),
	z.object({ client_id: z.string().min(1), client_secret: z.string().min(1).optional() }),
);
const withoutSlash = (issuer: string) => issuer.replace(/\/$/u, "");
const codeExchange = new AsyncLocalStorage<McpOAuthProvider>();
export const mcpDispatch = new AsyncLocalStorage<(() => void) | undefined>();
const authorizationQueues = new WeakMap<DurableObjectStorage, Map<string, Promise<void>>>();

/** The clients that the owner registered by hand, by issuer. A bad value must not stop the agent. */
function readClients(text: string | undefined) {
	try {
		const clients = clientsSchema.parse(JSON.parse(text || "{}"));
		return new Map(
			Object.entries(clients).map(([issuer, client]) => [withoutSlash(issuer), client]),
		);
	} catch {
		// Without the error, which quotes the secret.
		console.error("MCP_OAUTH_CLIENTS is not JSON of the form in docs/extensions.md");
		return undefined;
	}
}

export type RefreshState = {
	issued?: number;
	expires?: number;
	refreshExpires?: number;
	due: number;
	failures: number;
	refused?: boolean;
	needsLink?: boolean;
};
export const refreshKey = (server: string) => "mcp-refresh:" + server;
type Tokens = Parameters<DurableObjectOAuthClientProvider["saveTokens"]>[0];

export class McpOAuthProvider extends DurableObjectOAuthClientProvider {
	private readonly registered: ReturnType<typeof readClients>;

	invalidateApprovals?: (server: string) => void;
	scheduleRefresh?: (server: string, state: RefreshState) => Promise<void>;
	private refreshFetch?: typeof fetch;
	setRefreshFetch(request: typeof fetch) {
		this.refreshFetch = request;
	}

	async refresh(serverUrl: string) {
		if (!this.refreshFetch) {
			throw new Error("Missing MCP transport");
		}
		const tokens = await this.tokens();
		if (!tokens?.refresh_token) {
			return;
		}
		const options = {
			serverUrl,
			fetchFn: this.refreshFetch,
			refreshOnly: true,
			tokenSent: tokens.access_token,
			scope: this.scopesForServer?.(this.serverId),
		};
		return auth(this, options);
	}

	override async saveTokens(tokens: Tokens, context?: { issuer: string }) {
		// A code exchange can switch accounts. Invalidate before the SDK publishes the tokens,
		// even if the Worker restarts before the callback finishes.
		if (codeExchange.getStore() === this) {
			this.invalidateApprovals?.(this.serverId);
		}
		const scope =
			tokens.scope ??
			this.storage.kv.get<string>("mcp-grant:" + this.serverId) ??
			this.scopesForServer?.(this.serverId);
		const grant = { ...tokens, scope };
		if (!tokens.refresh_token) {
			await super.saveTokens(grant, context);
			this.storage.kv.delete(refreshKey(this.serverId));
			return;
		}
		const now = Date.now();
		const refreshSeconds =
			"refresh_token_expires_in" in tokens ? tokens.refresh_token_expires_in : undefined;
		const expires = tokens.expires_in ? now + tokens.expires_in * 1000 : undefined;
		const refreshExpires =
			typeof refreshSeconds === "number" ? now + refreshSeconds * 1000 : undefined;
		const lifetime = Math.min(expires ?? Infinity, refreshExpires ?? Infinity) - now;
		const delay = Number.isFinite(lifetime)
			? lifetime * (0.8 + Math.random() * 0.1)
			: (22 + Math.random()) * 3_600_000;
		const timing = {
			issued: now,
			expires,
			refreshExpires,
			due: now + Math.max(1000, Math.floor(delay)),
			failures: 0,
		};
		const stored = { ...grant, timing };
		await super.saveTokens(stored, context);
		await this.scheduleRefresh?.(this.serverId, timing);
	}

	async runWithAuthorization<T>(callback: () => Promise<T>): Promise<T> {
		let queues = authorizationQueues.get(this.storage);
		if (!queues) {
			queues = new Map();
			authorizationQueues.set(this.storage, queues);
		}
		const key = `${this.clientName}/${this.serverId}`;
		const previous = queues.get(key) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		queues.set(key, current);
		await previous;
		try {
			return await callback();
		} finally {
			if (queues.get(key) === current) {
				queues.delete(key);
			}
			release();
		}
	}
	/** Returns the owner's chosen scopes for the current server, if configured. */
	scopesForServer?: (server: string) => string | undefined;

	wrapMcpFetch(next: typeof fetch): typeof fetch {
		return async (input, init) => {
			mcpDispatch.getStore()?.();
			const response = await next(input, init);
			const selected = this.scopesForServer?.(this.serverId);
			const scope =
				selected && response.status === 401
					? ((await this.tokens())?.scope ?? selected)
					: undefined;
			if (
				!scope ||
				!/^[\u0021\u0023-\u005b\u005d-\u007e]+(?: [\u0021\u0023-\u005b\u005d-\u007e]+)*$/u.test(
					scope,
				) ||
				response.status !== 401
			) {
				return response;
			}
			const challenge = response.headers.get("www-authenticate") ?? "Bearer";
			if (!/^Bearer\b/iu.test(challenge)) {
				return response;
			}
			const headers = new Headers(response.headers);
			const withoutScope = challenge.replaceAll(/,?\s*scope\s*=\s*(?:"[^"]*"|[^,\s]+)/giu, "");
			headers.set(
				"www-authenticate",
				`${withoutScope}${/^Bearer\s*$/iu.test(withoutScope) ? " " : ", "}scope="${scope}"`,
			);
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			});
		};
	}

	constructor(
		storage: DurableObjectStorage,
		clientName: string,
		callbackUrl: string,
		clients: string | undefined,
		private report?: (server: string, reason: string) => void,
		private exchanged?: (state: string) => void,
	) {
		super(storage, clientName, callbackUrl, {
			// The document needs https, which local development lacks.
			clientMetadataUrl: callbackUrl.startsWith("https:")
				? new URL(CLIENT_METADATA_PATH, callbackUrl).href
				: undefined,
		});
		this.registered = readClients(clients);
	}

	private issuer?: string;
	private missingIssuer?: string;

	onConnectionFailure(error: unknown) {
		const reason = connectionFailure(
			this.serverId,
			error,
			!this.registered,
			this.missingIssuer,
			this.issuer,
		);
		this.report?.(this.serverId, reason);
	}

	override async runWithCodeVerifierState<T>(state: string, callback: () => Promise<T>) {
		const result = await codeExchange.run(this, () =>
			super.runWithCodeVerifierState(state, callback),
		);
		this.exchanged?.(state);
		return result;
	}
	override async saveDiscoveryState(
		state: Parameters<DurableObjectOAuthClientProvider["saveDiscoveryState"]>[0],
	) {
		const metadata = state.authorizationServerMetadata;
		this.issuer = metadata?.issuer;
		this.missingIssuer = undefined;
		if (
			metadata &&
			!metadata.registration_endpoint &&
			!metadata.client_id_metadata_document_supported &&
			!this.registered?.has(withoutSlash(metadata.issuer))
		) {
			this.missingIssuer = metadata.issuer;
		}
		await super.saveDiscoveryState(state);
	}
	override get clientMetadata() {
		return clientMetadata(this.redirectUrl);
	}

	override async clientInformation(context?: { issuer: string }) {
		const client = context && this.registered?.get(withoutSlash(context.issuer));
		if (!client) {
			return super.clientInformation(context);
		}
		// The SDK finds the tokens by this ID, and saves no client that names its issuer.
		this.clientId = client.client_id;
		return { ...client, issuer: context.issuer };
	}

	override async redirectToAuthorization(url: URL) {
		const authorizationUrl = new URL(url);
		if (
			!this.scopesForServer?.(this.serverId) &&
			authorizationUrl.origin === "https://github.com" &&
			authorizationUrl.pathname === "/login/oauth/authorize"
		) {
			authorizationUrl.searchParams.delete("scope");
		}
		const scope = authorizationUrl.searchParams.get("scope");
		if (scope) {
			this.storage.kv.put("mcp-grant:" + this.serverId, scope);
		} else {
			this.storage.kv.delete("mcp-grant:" + this.serverId);
		}
		return super.redirectToAuthorization(authorizationUrl);
	}
}

const safeIssuer = (value?: string) =>
	value && /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._~-]*)*$/iu.test(value)
		? value
		: "the authorization server";
export function connectionFailure(
	name: string,
	error: unknown,
	malformed = false,
	missing?: string,
	issuer?: string,
) {
	if (malformed) {
		return "I couldn't read MCP_OAUTH_CLIENTS. Check the JSON and deploy again.";
	}
	if (missing) {
		return `${name} needs a registered client. Set MCP_OAUTH_CLIENTS for ${safeIssuer(missing)}. See https://github.com/hyperlapse122/think-agent/blob/main/docs/extensions.md#sign-in-with-oauth`;
	}
	if (
		error instanceof RegistrationRejectedError ||
		(error instanceof OAuthError && ["invalid_client", "unauthorized_client"].includes(error.code))
	) {
		return `${name} refused the client. Check MCP_OAUTH_CLIENTS for ${safeIssuer(issuer)}.`;
	}
	const status =
		error instanceof SdkHttpError
			? error.status
			: error instanceof SseError
				? error.code
				: undefined;
	if (status === 404 || status === 405 || status === 415) {
		return `I couldn't find an MCP server for ${name}. Check the URL.`;
	}
	const retry = `Try /mcp reconnect ${name}.`;
	if (
		status === 429 ||
		status === 408 ||
		(status && status >= 500) ||
		error instanceof TypeError ||
		error instanceof SseError ||
		(error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
	) {
		return `${name} may be temporarily unavailable. ${retry}`;
	}
	return `${name} didn't connect. ${retry}`;
}
