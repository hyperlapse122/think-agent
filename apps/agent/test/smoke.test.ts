import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { spyOnGateway } from "./harness.ts";

const checks = {
	memory: "ok",
	gateway: "ok",
	search: "ok",
};

function smoke(secret?: string, release = env.RELEASE_SHA) {
	const headers = new Headers({ "if-match": `"${release}"` });
	if (secret !== undefined) {
		headers.set("authorization", `Bearer ${secret}`);
	}
	return exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers,
	});
}

afterEach(() => vi.restoreAllMocks());

it("rejects unauthenticated and stale release probes before calling paid services", async () => {
	const gateway = spyOnGateway();
	const search = vi.spyOn(env.AI, "websearch");

	expect((await smoke()).status).toBe(401);
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke("client-secret", "stale")).status).toBe(412);
	expect(gateway).not.toHaveBeenCalled();
	expect(search).not.toHaveBeenCalled();
});

it("returns only the release and statuses after reading memory, generating text, and searching", async () => {
	const gateway = spyOnGateway().mockImplementation(async () =>
		Response.json({
			id: "message",
			type: "message",
			role: "assistant",
			model: env.ASSISTANT_MODEL,
			content: [{ type: "text", text: "OK" }],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 5, output_tokens: 1 },
		}),
	);
	const search = vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query }) =>
		Response.json({
			items: [{ title: "Cloudflare Workers", url: "https://developers.cloudflare.com/workers/" }],
			metadata: { query, requestId: "request", latencyMs: 1 },
		}),
	);

	const response = await smoke("client-secret");
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks });
	expect(gateway).toHaveBeenCalledTimes(1);
	expect(search).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			provider: "exa",
			byokAlias: "default",
			limit: 1,
		}),
	);
});

it("reports each failed dependency without returning upstream errors", async () => {
	const logging = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
	await env.SECOND_BRAIN?.call("test_outage", { recall: true });
	try {
		spyOnGateway().mockImplementation(
			async () => new Response("private gateway failure", { status: 503 }),
		);
		vi.spyOn(env.AI, "websearch").mockImplementation(
			async () => new Response("private search failure", { status: 503 }),
		);

		const response = await smoke("client-secret");
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			release: env.RELEASE_SHA,
			checks: { memory: "failed", gateway: "failed", search: "failed" },
		});
		for (const log of logging) {
			expect(log).not.toHaveBeenCalled();
		}
	} finally {
		await env.SECOND_BRAIN?.call("test_outage", {});
	}
});
