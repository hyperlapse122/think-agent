import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { OAuthError } from "@modelcontextprotocol/client";
import { connectionFailure, McpOAuthProvider } from "../src/mcp-oauth.ts";

it("narrows the initial bearer challenge and leaves other responses alone", async () => {
	await runInDurableObject(
		await getAgentByName(exports.Assistant, "main"),
		async (_instance, { storage }) => {
			const provider = new McpOAuthProvider(
				storage,
				"test",
				"https://example.test/mcp/callback",
				undefined,
			);
			provider.serverId = "other";
			provider.scopesForServer = () => "issues:read";
			const request = provider.wrapMcpFetch(
				async () =>
					new Response(null, {
						status: 401,
						headers: {
							"www-authenticate":
								'Bearer resource_metadata="https://example.test/metadata", scope="read write"',
						},
					}),
			);
			const response = await request("https://example.test/mcp");
			expect(response.headers.get("www-authenticate")).toBe(
				'Bearer resource_metadata="https://example.test/metadata", scope="issues:read"',
			);
		},
	);
});

it("requests no advertised scopes for GitHub", async () => {
	await runInDurableObject(
		await getAgentByName(exports.Assistant, "main"),
		async (_instance, { storage }) => {
			const provider = new McpOAuthProvider(
				storage,
				"test",
				"https://example.test/mcp/callback",
				JSON.stringify({
					"https://github.com/login/oauth": { client_id: "id", client_secret: "secret" },
				}),
			);
			provider.serverId = "github";
			expect(
				await provider.clientInformation({ issuer: "https://github.com/login/oauth" }),
			).toMatchObject({
				client_id: "id",
			});
			await provider.redirectToAuthorization(
				new URL("https://github.com/login/oauth/authorize?scope=repo%20write%3Apackages"),
			);
			expect(new URL(provider.authUrl!).searchParams.has("scope")).toBe(false);
		},
	);
});

it("preserves scopes for other providers", async () => {
	await runInDurableObject(
		await getAgentByName(exports.Assistant, "main"),
		async (_instance, { storage }) => {
			const provider = new McpOAuthProvider(
				storage,
				"test",
				"https://example.test/mcp/callback",
				undefined,
			);
			provider.serverId = "other";
			await provider.redirectToAuthorization(
				new URL("https://auth.example.test/authorize?scope=read"),
			);
			expect(new URL(provider.authUrl!).searchParams.get("scope")).toBe("read");
		},
	);
});

it("keeps secrets and untrusted descriptions out of connection advice", () => {
	const refusal = new OAuthError("invalid_client", "PRIVATE");
	expect(connectionFailure("shop", refusal, false, undefined, "https://issuer.test")).toBe(
		"shop refused the client. Check MCP_OAUTH_CLIENTS for https://issuer.test.",
	);
	expect(connectionFailure("shop", refusal, true)).toContain("couldn't read MCP_OAUTH_CLIENTS");
	expect(connectionFailure("shop", new Error("PRIVATE"))).toBe(
		"shop didn't connect. Try /mcp reconnect shop.",
	);
	expect(
		connectionFailure("shop", refusal, false, "https://issuer.test/?code=PRIVATE"),
	).not.toContain("PRIVATE");
});
