import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { McpOAuthProvider } from "../src/mcp-oauth.ts";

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
