import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { Deliveries } from "../src/deliveries.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;
const fixture = () => exports.ConversationSmoke.getByName("delivery-safety-smoke");

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.delivery-safety-smoke+json",
			authorization: auth,
			"if-match": `"${expectedRelease}"`,
		},
	});
}

beforeEach(async () => {
	await env.SECOND_BRAIN?.call("test_requests", {});
	const blocked = new Error("Unexpected live dependency");
	const calls = [
		vi.spyOn(globalThis, "fetch").mockRejectedValue(blocked),
		vi.spyOn(env.AI, "websearch").mockRejectedValue(blocked),
		vi.spyOn(env.AI, "run").mockRejectedValue(blocked),
		spyOnGateway().mockRejectedValue(blocked),
	];
	return async () => {
		try {
			for (const call of calls) {
				expect(call).not.toHaveBeenCalled();
			}
			expect((await env.SECOND_BRAIN?.call("test_requests", {}))?.text).toBe("[]");
		} finally {
			vi.restoreAllMocks();
		}
	};
});

async function expectClean() {
	await runInDurableObject(fixture(), async (_, { storage }) => {
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'deliveries'").toArray(),
		).toEqual([]);
		expect(storage.kv.get("delivery:destination-key")).toBeUndefined();
		expect(await storage.getAlarm()).toBeNull();
	});
}

it("returns exact release evidence and isolates overlapping requests", async () => {
	const sibling = exports.ConversationSmoke.getByName("conversations-smoke");
	await runInDurableObject(sibling, (_, { storage }) => {
		storage.sql.exec(
			"CREATE TABLE deliveries (sentinel TEXT); INSERT INTO deliveries VALUES ('sibling')",
		);
		storage.kv.put("delivery:destination-key", "sibling-key");
	});
	for (const response of await Promise.all([smoke(), smoke()])) {
		expect(await response.json()).toEqual({ release, checks: { "delivery-safety": "ok" } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	await expectClean();
	await runInDurableObject(sibling, (_, { storage }) => {
		expect(storage.sql.exec("SELECT sentinel FROM deliveries").one()).toEqual({
			sentinel: "sibling",
		});
		expect(storage.kv.get("delivery:destination-key")).toBe("sibling-key");
	});
});

it("rejects unauthorized and stale requests before opening the delivery queue", async () => {
	const open = vi.spyOn(Deliveries.prototype, "setUp");
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	expect(await fixture().runDeliverySafety("stale")).toBe(false);
	expect(open).not.toHaveBeenCalled();
	await expectClean();
});

it("cleans abandoned delivery storage on the recovery alarm", async () => {
	await runInDurableObject(fixture(), async (instance, { storage }) => {
		storage.sql.exec(
			"CREATE TABLE deliveries (parts TEXT); INSERT INTO deliveries VALUES ('interrupted')",
		);
		storage.kv.put("delivery:destination-key", "abandoned-key");
		await instance.schedule(0, "clearInterruptedDeliverySafety", null);
	});
	await runDurableObjectAlarm(fixture());
	await expectClean();
	expect((await smoke()).status).toBe(200);
});

const ownerCommand = Deliveries.prototype.ownerCommand;

it("fails closed on an exposed preview and cleans up before a successful rerun", async () => {
	const leaked = vi.spyOn(Deliveries.prototype, "ownerCommand").mockImplementation(async function (
		this: Deliveries,
		command,
	) {
		const result = await ownerCommand.call(this, command);
		return result.replace("Original destination could not be verified.", "Synthetic delivery body");
	});
	const response = await smoke();
	expect(await response.json()).toEqual({ release, checks: { "delivery-safety": "failed" } });
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	await expectClean();
	leaked.mockRestore();
	expect((await smoke()).status).toBe(200);
	await expectClean();
});
