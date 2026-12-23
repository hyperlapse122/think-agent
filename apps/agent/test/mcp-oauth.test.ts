import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { command, fakeTelegram, mcpResponse, resetFakes, toolResult } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();

const issued = {
	registrations: [] as Array<object>,
	tokenRequests: [] as Array<{ params: URLSearchParams; authorization: string | null }>,
	accessTokens: new Set<string>(),
	bearers: [] as Array<string>,
	refreshRefused: false,
	count: 0,
};
beforeEach(() => {
	issued.registrations.length = 0;
	issued.tokenRequests.length = 0;
	issued.bearers.length = 0;
	issued.refreshRefused = false;
});

/**
 * An MCP server at NAME.test that needs a sign-in at auth-NAME.test. Only the one named `dcr`
 * doesn't advertise Client ID Metadata Documents.
 */
async function serve(url: URL, request: Request) {
	const name =
		url.hostname === "github.com" ? "gh" : url.hostname.replaceAll(/^auth-|\.test$/gu, "");
	const github = name === "gh";
	const issuer = github ? "https://github.com/login/oauth" : `https://auth-${name}.test`;
	const path = github ? url.pathname.replace("/login/oauth", "") : url.pathname;
	if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
		return Response.json({
			resource: `https://${name}.test/mcp`,
			authorization_servers: [issuer],
			scopes_supported: ["repo", "write:packages"],
		});
	}
	switch (`${url.origin === issuer || url.hostname === "github.com" ? "auth" : "api"} ${path}`) {
		case "auth /.well-known/oauth-authorization-server":
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				registration_endpoint: name === "manual" ? undefined : `${issuer}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: github ? undefined : ["none", "client_secret_basic"],
				client_id_metadata_document_supported: name !== "dcr" && name !== "manual",
			});
		case "auth /register": {
			const metadata = await request.json<object>();
			issued.registrations.push(metadata);
			return Response.json({ ...metadata, client_id: `${name}-client` }, { status: 201 });
		}
		case "auth /token": {
			const params = new URLSearchParams(await request.text());
			issued.tokenRequests.push({ params, authorization: request.headers.get("authorization") });
			if (params.get("grant_type") === "refresh_token" && issued.refreshRefused) {
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			}
			const token = `token-${++issued.count}`;
			issued.accessTokens.add(token);
			return Response.json({
				access_token: token,
				token_type: "Bearer",
				expires_in: 3600,
				refresh_token: `refresh-${issued.count}`,
			});
		}
		case "api /mcp": {
			const bearer = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
			if (!issued.accessTokens.has(bearer)) {
				return new Response(null, {
					status: 401,
					headers: {
						"www-authenticate": `Bearer resource_metadata="https://${name}.test/.well-known/oauth-protected-resource/mcp"`,
					},
				});
			}
			issued.bearers.push(bearer);
			return mcpResponse(request, { tools: {} }, (method) => {
				if (method === "tools/list") {
					return { tools: [{ name: "whoami", inputSchema: { type: "object" } }] };
				}
				return method === "tools/call"
					? { content: [{ type: "text", text: "the owner" }] }
					: undefined;
			});
		}
		default:
			return new Response(null, { status: 404 });
	}
}

function linkIn(reply: string) {
	return new URL(/https:\S+/u.exec(reply)?.[0] ?? "");
}

/** What the owner's browser does with the link: agree, and follow the redirect back. */
async function signIn(link: URL) {
	const redirect = new URL(link.searchParams.get("redirect_uri") ?? "");
	redirect.searchParams.set("code", "code");
	redirect.searchParams.set("state", link.searchParams.get("state") ?? "");
	const response = await exports.default.fetch(redirect);
	expect(await response.text()).toContain("Signed in");
	const exchange = issued.tokenRequests.at(-1);
	const verifier = exchange?.params.get("code_verifier") ?? "";
	expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
		link.searchParams.get("code_challenge"),
	);
	return exchange;
}

const whoami = { request: { operation: "call", server: "dcr", tool: "whoami", input: {} } };

it("registers itself where it must, stays signed in, and refreshes an expired token", async () => {
	const sent = fakeTelegram(serve);
	const link = linkIn(await command("/mcp add dcr https://dcr.test/mcp"));
	expect(issued.registrations).toMatchObject([
		{ client_name: "Think Agent", redirect_uris: ["https://agent.test/mcp/callback"] },
	]);
	expect(link.searchParams.get("client_id")).toBe("dcr-client");
	await signIn(link);
	expect(await command("/mcp tools dcr")).toContain("whoami [off]");
	expect(issued.bearers).toContain(`token-${issued.count}`);
	await command("/mcp trust dcr whoami");

	await abortAllDurableObjects();
	expect(await toolResult("mcp", whoami, sent)).toContain("the owner");
	expect(issued.tokenRequests).toHaveLength(1);

	issued.accessTokens.clear();
	expect(await toolResult("mcp", whoami, sent)).toContain("the owner");
	expect(issued.tokenRequests.at(-1)?.params.get("grant_type")).toBe("refresh_token");

	issued.accessTokens.clear();
	issued.refreshRefused = true;
	const refused = await toolResult("mcp", whoami, sent);
	expect(refused).toContain("The owner has the link");
	expect(refused).not.toContain("auth-dcr.test");
	await vi.waitFor(() => expect(sent.join()).toContain("https://auth-dcr.test/authorize"));
	await abortAllDurableObjects();
	expect(await toolResult("mcp", whoami, sent)).toContain("/mcp reconnect dcr");
});

it("names its metadata document as the client where the server takes one", async () => {
	fakeTelegram(serve);
	const link = linkIn(await command("/mcp add cimd https://cimd.test/mcp"));
	const id = "https://agent.test/oauth/client.json";
	expect(link.searchParams.get("client_id")).toBe(id);
	expect(issued.registrations).toEqual([]);
	const document = await exports.default.fetch(id);
	expect(await document.json()).toMatchObject({
		client_id: id,
		client_name: "Think Agent",
		redirect_uris: [link.searchParams.get("redirect_uri")],
		token_endpoint_auth_method: "none",
	});
	const exchange = await signIn(link);
	expect(exchange?.params.get("client_id")).toBe(id);
	expect(await command("/mcp tools cimd")).toContain("whoami");
});

it("uses the client that the owner registered, and follows a new domain", async () => {
	fakeTelegram(serve);
	const link = linkIn(await command("/mcp add registered https://registered.test/mcp"));
	expect(link.searchParams.get("client_id")).toBe("by-hand");
	expect(issued.registrations).toEqual([]);
	const exchange = await signIn(link);
	expect(exchange?.authorization).toBe(`Basic ${btoa("by-hand:hush")}`);
	await abortAllDurableObjects();
	expect(await command("/mcp tools registered")).toContain("whoami");

	const reply = await command("/mcp reconnect registered", "https://think.example.com");
	const moved = linkIn(reply);
	expect(moved.searchParams.get("redirect_uri")).toBe("https://think.example.com/mcp/callback");
	await signIn(moved);
	expect(await command("/mcp tools registered", "https://think.example.com")).toContain("whoami");
});

it("names the issuer when an administrator must register a client", async () => {
	fakeTelegram(serve);
	expect(await command("/mcp add manual https://manual.test/mcp")).toContain(
		"MCP_OAUTH_CLIENTS for https://auth-manual.test",
	);
});
it("reports one successful sign-in after a restart", async () => {
	const sent = fakeTelegram(serve);
	const link = linkIn(await command("/mcp add again https://again.test/mcp"));
	await abortAllDurableObjects();
	await signIn(link);
	await vi.waitFor(() => expect(sent.join()).toContain("Signed in to again."));
	const redirect = new URL(link.searchParams.get("redirect_uri") ?? "");
	redirect.searchParams.set("state", link.searchParams.get("state") ?? "");
	redirect.searchParams.set("code", "code");
	await exports.default.fetch(redirect);
	expect(sent.filter((body) => body.includes("Signed in to again."))).toHaveLength(1);
});
it("reports a refusal without disclosing the provider error", async () => {
	const sent = fakeTelegram(serve);
	const link = linkIn(await command("/mcp add refusal https://refusal.test/mcp"));
	const redirect = new URL(link.searchParams.get("redirect_uri") ?? "");
	redirect.searchParams.set("error", "access_denied");
	redirect.searchParams.set("error_description", "PRIVATE");
	redirect.searchParams.set("state", link.searchParams.get("state") ?? "");
	expect(await (await exports.default.fetch(redirect)).text()).not.toContain("PRIVATE");
	await vi.waitFor(() => expect(sent.join()).toContain("/mcp reconnect refusal"));
	expect(sent.join()).not.toContain("PRIVATE");
});

it("uses one rotating GitHub credential for concurrent expired calls", async () => {
	fakeTelegram(serve);
	const link = linkIn(await command("/mcp add gh https://gh.test/mcp"));
	expect(link.searchParams.has("scope")).toBe(false);
	await signIn(link);
	await command("/mcp trust gh whoami");
	await abortAllDurableObjects();
	const assistant = await getAgentByName(exports.Assistant, "main");
	const call = () => assistant.callMcp({ server: "gh", tool: "whoami", input: {} });
	expect(await call()).toBe("the owner");
	issued.accessTokens.clear();
	expect(await Promise.all([call(), call()])).toEqual(["the owner", "the owner"]);
	expect(issued.tokenRequests.map((r) => r.params.get("grant_type"))).toEqual([
		"authorization_code",
		"refresh_token",
	]);
	for (const request of issued.tokenRequests) {
		expect(request.authorization).toBe("Basic " + btoa("app:fake-secret"));
		expect(request.params.has("client_secret")).toBe(false);
		expect(request.params.get("scope")).toBeNull();
	}
});
