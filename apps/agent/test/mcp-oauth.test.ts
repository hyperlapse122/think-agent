import "../src/index.ts";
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
	const name = url.hostname.replaceAll(/^auth-|\.test$/gu, "");
	const issuer = `https://auth-${name}.test`;
	if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
		return Response.json({
			resource: `https://${name}.test/mcp`,
			authorization_servers: [issuer],
		});
	}
	switch (`${url.origin === issuer ? "auth" : "api"} ${url.pathname}`) {
		case "auth /.well-known/oauth-authorization-server":
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				registration_endpoint: `${issuer}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
				client_id_metadata_document_supported: name !== "dcr",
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
