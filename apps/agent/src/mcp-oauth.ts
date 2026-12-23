import { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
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
		return new Map<string, never>();
	}
}

/**
 * Signs in with the owner's own client for the issuer, else by Client ID Metadata Document, else by
 * dynamic registration.
 */
export class McpOAuthProvider extends DurableObjectOAuthClientProvider {
	private readonly registered: ReturnType<typeof readClients>;

	constructor(
		storage: DurableObjectStorage,
		clientName: string,
		callbackUrl: string,
		clients: string | undefined,
		private missing?: (server: string, issuer: string) => void,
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

	override async runWithCodeVerifierState<T>(state: string, callback: () => Promise<T>) {
		const result = await super.runWithCodeVerifierState(state, callback);
		this.exchanged?.(state);
		return result;
	}
	override async saveDiscoveryState(
		state: Parameters<DurableObjectOAuthClientProvider["saveDiscoveryState"]>[0],
	) {
		const metadata = state.authorizationServerMetadata;
		if (
			metadata &&
			!metadata.registration_endpoint &&
			!metadata.client_id_metadata_document_supported &&
			!this.registered.has(withoutSlash(metadata.issuer))
		) {
			this.missing?.(this.serverId, metadata.issuer);
		}
		await super.saveDiscoveryState(state);
	}
	override get clientMetadata() {
		return clientMetadata(this.redirectUrl);
	}

	override async clientInformation(context?: { issuer: string }) {
		const client = context && this.registered.get(withoutSlash(context.issuer));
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
			authorizationUrl.origin === "https://github.com" &&
			authorizationUrl.pathname === "/login/oauth/authorize"
		) {
			authorizationUrl.searchParams.delete("scope");
		}
		return super.redirectToAuthorization(authorizationUrl);
	}
}
