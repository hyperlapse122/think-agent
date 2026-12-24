import { getAgentByName } from "agents";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Checkpoints } from "../src/checkpoints.ts";
import { spyOnGateway } from "./harness.ts";

const checks = {
	memory: "ok",
	gateway: "ok",
	search: "ok",
};

function smoke(secret?: string, release = env.RELEASE_SHA, checkpoints = false) {
	const headers = new Headers({ "if-match": `"${release}"` });
	if (checkpoints) {
		headers.set("accept", "application/vnd.think-agent.checkpoints-smoke+json");
	}
	if (secret !== undefined) {
		headers.set("authorization", `Bearer ${secret}`);
	}
	return exports.default.fetch(
		checkpoints
			? "https://agent.test/owner/smoke?workspace=main"
			: "https://agent.test/owner/smoke",
		{
			method: "POST",
			headers,
			body: checkpoints ? '{"workspace":"main","path":"/workspace/owner.txt"}' : undefined,
		},
	);
}

afterEach(() => vi.restoreAllMocks());

it("runs concurrent and repeated checkpoint checks without touching the owner's workspace or services", async () => {
	const main = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(main, async ({ workspace }) => {
		await workspace.fs.mkdir("/workspace", { recursive: true });
		await workspace.fs.writeFile("/workspace/owner.txt", "owner workspace sentinel");
	});
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected gateway call"));
	const search = vi
		.spyOn(env.AI, "websearch")
		.mockRejectedValue(new Error("Unexpected search call"));
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected outbound fetch"));
	await env.SECOND_BRAIN?.call("test_requests", {});
	try {
		const concurrent = await Promise.all([
			smoke("client-secret", env.RELEASE_SHA, true),
			smoke("client-secret", env.RELEASE_SHA, true),
		]);
		for (const response of [...concurrent, await smoke("client-secret", env.RELEASE_SHA, true)]) {
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.json()).toEqual({
				release: env.RELEASE_SHA,
				checks: { checkpoints: "ok" },
			});
		}
		expect(gateway).not.toHaveBeenCalled();
		expect(search).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
		await runInDurableObject(main, async ({ workspace }) => {
			expect((await workspace.fs.readdir("/workspace")).map(({ name }) => name)).toEqual([
				"owner.txt",
			]);
			expect(await workspace.fs.readFile("/workspace/owner.txt", "utf8")).toBe(
				"owner workspace sentinel",
			);
		});
	} finally {
		await runInDurableObject(main, async ({ workspace }) => {
			await workspace.fs.rm("/workspace/owner.txt");
		});
	}
});

it("rejects unauthorized and stale checkpoint checks without opening or resetting the fixture", async () => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		await storage.put("test-fixture", "interrupted run");
	});
	try {
		const responses = await Promise.all([
			smoke(undefined, env.RELEASE_SHA, true),
			smoke("wrong", env.RELEASE_SHA, true),
			smoke("client-secret", "stale", true),
		]);
		expect(responses.map(({ status }) => status)).toEqual([401, 401, 412]);
		for (const response of responses) {
			expect(await response.text()).toBe("");
		}
		expect(await scratch.run("stale")).toBe(false);
		await runInDurableObject(scratch, async (_, { storage }) => {
			expect(await storage.get("test-fixture")).toBe("interrupted run");
		});
	} finally {
		await runInDurableObject(scratch, async (_, { storage }) => storage.deleteAll());
	}
});

it("returns a sanitized failure, clears fixture storage, and can retry", async () => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	const expectCleared = () =>
		runInDurableObject(scratch, async (_, { storage }) => {
			expect(
				storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'").toArray(),
			).toEqual([]);
			expect(await storage.getAlarm()).toBeNull();
		});
	const diff = vi
		.spyOn(Checkpoints.prototype, "diff")
		.mockRejectedValueOnce(new Error("private workspace failure"));
	const response = await smoke("client-secret", env.RELEASE_SHA, true);
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { checkpoints: "failed" },
	});
	expect(diff).toHaveBeenCalledTimes(1);
	await expectCleared();
	expect((await smoke("client-secret", env.RELEASE_SHA, true)).status).toBe(200);
	await expectCleared();
});

it("clears an interrupted scratch write when the cleanup alarm fires", async () => {
	const scratch = exports.CheckpointSmoke.getByName("checkpoints-smoke");
	await runInDurableObject(scratch, async (_, { storage }) => {
		await storage.setAlarm(Date.now() + 60_000);
		storage.sql.exec("CREATE TABLE interrupted_fixture (value TEXT)");
		storage.sql.exec("INSERT INTO interrupted_fixture VALUES ('synthetic')");
	});
	expect(await runDurableObjectAlarm(scratch)).toBe(true);
	await runInDurableObject(scratch, async (_, { storage }) => {
		expect(
			storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name = 'interrupted_fixture'")
				.toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
});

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
