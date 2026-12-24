import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	ask,
	command,
	fakeTelegram,
	mcpResponse,
	model,
	resetFakes,
	toolResult,
} from "./harness.ts";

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
				scopes_supported: name === "scoped" ? ["offline_access", "read", "write"] : undefined,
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
				expires_in: name === "idle" ? undefined : 3600,
				refresh_token_expires_in: name === "idle" ? undefined : 7200,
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
	const start = sent.length;
	const alerts = () =>
		sent.slice(start).filter((body) => body.includes("https://auth-dcr.test/authorize"));
	const refused = await toolResult("mcp", whoami, sent);
	expect(refused).toContain("The owner has the link");
	expect(refused).not.toContain("auth-dcr.test");
	await vi.waitFor(() => expect(alerts()).toHaveLength(1));
	await abortAllDurableObjects();
	const recovered = await toolResult("mcp", whoami, sent);
	expect(recovered).toContain("/mcp reconnect dcr");
	expect(recovered).not.toContain("auth-dcr.test");
	expect(alerts()).toHaveLength(1);
});

it.each(["reauth", "renew"])("checks a pending approval after %s and restart", async (server) => {
	let calls = 0;
	const sent = fakeTelegram(async (url, request) => {
		if (url.pathname === "/mcp" && (await request.clone().text()).includes("tools/call")) {
			calls++;
		}
		return serve(url, request);
	});
	await signIn(linkIn(await command(`/mcp add ${server} https://${server}.test/mcp`)));
	expect(await command(`/mcp allow ${server} whoami`)).toContain("whoami [ask]");
	model.toolCalls.push({ toolName: "mcp_ask", input: { server, tool: "whoami", input: {} } });
	await ask(server === "reauth" ? 8101 : 8102, "Who am I?", sent);
	await vi.waitFor(() => expect(sent.join()).toContain("Approval needed"), { timeout: 8000 });
	const id = /approve:([\da-f]{8})/u.exec(sent.join())?.[1];
	expect(id).toBeDefined();

	const before = sent.length;
	issued.refreshRefused = server === "reauth";
	const agent = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(agent, async (instance, ctx) => {
		const { due } = ctx.storage.kv.get<{ due: number }>("mcp-refresh:" + server)!;
		await instance.refreshMcp({ server, due });
	});
	expect(issued.tokenRequests.at(-1)?.params.get("grant_type")).toBe("refresh_token");
	if (issued.refreshRefused) {
		issued.refreshRefused = false;
		await vi.waitFor(() =>
			expect(sent.slice(before).join()).toContain("https://auth-reauth.test/authorize"),
		);
		await signIn(linkIn(sent.slice(before).join(" ")));
	} else {
		expect(await command(`/mcp reconnect ${server}`)).toContain("whoami [ask]");
	}

	await abortAllDurableObjects();
	expect(await command(`/mcp tools ${server}`)).toContain("whoami [ask]");
	model.answer = "Decision processed";
	await command(`/approvals approve ${id}`);
	await vi.waitFor(() => expect(sent.join()).toContain("Decision processed"), { timeout: 8000 });
	expect(calls).toBe(server === "reauth" ? 0 : 1);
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
	const request = { server: "gh", tool: "whoami", input: {} };
	const call = () =>
		assistant.callSharedTool({
			id: crypto.randomUUID(),
			name: "mcp",
			conversation: "main",
			run: "client:oauth-test",
			input: { request: { ...request, operation: "call" } },
		});
	expect(await call()).toBe(JSON.stringify("the owner"));
	issued.accessTokens.clear();
	expect(await Promise.all([call(), call()])).toEqual([
		JSON.stringify("the owner"),
		JSON.stringify("the owner"),
	]);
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

it("keeps a narrow grant refreshed while idle and ignores obsolete schedules", async () => {
	fakeTelegram(serve);
	const reply = await command("/mcp add scoped https://scoped.test/mcp read");
	const link = linkIn(reply);
	expect(link.searchParams.get("scope")).toBe("read offline_access");
	expect(reply).toContain("Requested scopes: read offline_access");
	await signIn(link);
	await abortAllDurableObjects();
	expect(await command("/mcp")).toContain("Last token update");
	const assistant = await getAgentByName(exports.Assistant, "main");
	const before = issued.tokenRequests.length;
	const job = await runInDurableObject(assistant, async (instance, ctx) => {
		const data = ctx.storage.kv.get<{ due: number; issued: number; refreshExpires: number }>(
			"mcp-refresh:scoped",
		);
		expect(data!.refreshExpires - data!.issued).toBe(7_200_000);
		const payload = { server: "scoped", due: data!.due };
		await instance.refreshMcp(payload);
		return payload;
	});
	expect(issued.tokenRequests.at(-1)?.params.get("grant_type")).toBe("refresh_token");
	expect(issued.tokenRequests.at(-1)?.params.get("scope")).toBeNull();
	await command("/mcp remove scoped");
	await assistant.refreshMcp(job);
	expect(issued.tokenRequests).toHaveLength(before + 1);
});

it("retries a temporary refresh failure and sends one link after a refusal", async () => {
	let temporary = false;
	const sent = fakeTelegram(async (url, request) =>
		temporary && url.hostname === "auth-retry.test" && url.pathname === "/token"
			? new Response("PRIVATE", { status: 503 })
			: serve(url, request),
	);
	await signIn(linkIn(await command("/mcp add retry https://retry.test/mcp")));
	const agent = await getAgentByName(exports.Assistant, "main");
	const refresh = () =>
		runInDurableObject(agent, async (instance, ctx) => {
			const key = "mcp-refresh:retry";
			const state = ctx.storage.kv.get<{ due: number }>(key)!;
			await instance.refreshMcp({ server: "retry", due: state.due });
			return ctx.storage.kv.get<{ failures: number; refused?: boolean }>(key);
		});
	temporary = true;
	expect((await refresh())?.failures).toBe(1);
	temporary = false;
	expect((await refresh())?.failures).toBe(0);
	const start = sent.length;
	issued.refreshRefused = true;
	expect((await refresh())?.refused).toBe(true);
	await refresh();
	await vi.waitFor(() =>
		expect(
			sent.slice(start).filter((text) => text.includes("https://auth-retry.test/authorize")),
		).toHaveLength(1),
	);
	expect(sent.join()).not.toContain("PRIVATE");
	issued.refreshRefused = false;
	await signIn(linkIn(sent.slice(start).join(" ")));
	expect(await command("/mcp tools retry")).toContain("whoami");
});

it("adds only the scope challenged by a tool", async () => {
	let stepUp = false;
	const sent = fakeTelegram(async (url, request) => {
		if (
			stepUp &&
			url.hostname === "narrow.test" &&
			request.method === "POST" &&
			(await request.clone().text()).includes("tools/call")
		) {
			return new Response(null, {
				status: 403,
				headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="comment"' },
			});
		}
		return serve(url, request);
	});
	await signIn(linkIn(await command("/mcp add narrow https://narrow.test/mcp read")));
	await command("/mcp trust narrow whoami");
	stepUp = true;
	expect(
		await toolResult("mcp", { request: { ...whoami.request, server: "narrow" } }, sent),
	).toContain("owner has the link");
	await vi.waitFor(() => expect(sent.join()).toContain("Requested scopes: read comment"));
	expect(sent.join()).not.toContain("write:packages");
	stepUp = false;
	const message = sent.find((text) => text.includes("Requested scopes: read comment"))!;
	await signIn(new URL(/https:\/\/auth-narrow.test\/authorize[^"]+/u.exec(message)![0]));
	await abortAllDurableObjects();
	expect(await command("/mcp tools narrow")).toContain("whoami");
	issued.accessTokens.clear();
	expect(
		await toolResult("mcp", { request: { ...whoami.request, server: "narrow" } }, sent),
	).toContain("the owner");
});

it("schedules an unknown lifetime within a day and shares a refresh with a 401", async () => {
	fakeTelegram(serve);
	await signIn(linkIn(await command("/mcp add idle https://idle.test/mcp")));
	await command("/mcp trust idle whoami");
	const assistant = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(assistant, async (instance, ctx) => {
		const state = ctx.storage.kv.get<{ due: number; issued: number }>("mcp-refresh:idle")!;
		expect(state.due - state.issued).toBeLessThanOrEqual(86_400_000);
		const before = issued.tokenRequests.length;
		issued.accessTokens.clear();
		const request = { server: "idle", tool: "whoami", input: {} };
		const [, reply] = await Promise.all([
			instance.refreshMcp({ server: "idle", due: state.due }),
			instance.callSharedTool({
				id: crypto.randomUUID(),
				name: "mcp",
				conversation: "main",
				run: "client:oauth-test",
				input: { request: { ...request, operation: "call" } },
			}),
		]);
		expect(reply).toBe(JSON.stringify("the owner"));
		expect(issued.tokenRequests).toHaveLength(before + 1);
	});
});
