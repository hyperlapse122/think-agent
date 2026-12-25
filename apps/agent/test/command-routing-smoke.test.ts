import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { Approvals } from "../src/approvals.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;
const fixture = () => exports.ConversationSmoke.getByName("command-routing-smoke");

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.command-routing-smoke+json",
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
			storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name IN ('approvals', 'mcp_approval_grants')")
				.toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

it("gives exact release evidence and cleans up overlapping runs", async () => {
	for (const response of await Promise.all([smoke(), smoke()])) {
		expect(await response.json()).toEqual({ release, checks: { "command-routing": "ok" } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	await expectClean();
});

it("rejects unauthorized and stale requests", async () => {
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	expect(await fixture().runCommandRouting("stale")).toBe(false);
	await expectClean();
});

it("keeps the sibling fixture outside both exercise and cleanup", async () => {
	const sibling = exports.ConversationSmoke.getByName("conversations-smoke");
	await runInDurableObject(sibling, (_, { storage }) => {
		storage.sql.exec(
			"CREATE TABLE approvals (sentinel TEXT); INSERT INTO approvals VALUES ('sibling')",
		);
	});
	expect(await sibling.runCommandRouting(release)).toBe(false);
	await sibling.clearInterruptedCommandRouting();
	expect((await smoke()).status).toBe(200);
	await expectClean();
	await runInDurableObject(sibling, (_, { storage }) => {
		expect(storage.sql.exec("SELECT sentinel FROM approvals").one()).toEqual({
			sentinel: "sibling",
		});
	});
});

it("cleans abandoned approval tables on the recovery alarm", async () => {
	await runInDurableObject(fixture(), async (instance, { storage }) => {
		new Approvals(storage, "fixture", vi.fn(), vi.fn(), vi.fn()).setUp();
		await instance.schedule(0, "clearInterruptedCommandRouting", null);
	});
	await runDurableObjectAlarm(fixture());
	await expectClean();
	expect((await smoke()).status).toBe(200);
});

it("rejects a wrong verdict and exceptions without exposing fault details", async () => {
	const command = vi.spyOn(Approvals.prototype, "ownerCommand");
	command.mockResolvedValueOnce("private wrong reply");
	for (const fault of ["reply", "exception"]) {
		if (fault === "exception") {
			command.mockRejectedValueOnce(new Error("private command failure"));
		}
		const response = await smoke();
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({ release, checks: { "command-routing": "failed" } });
		await expectClean();
	}
	command.mockRestore();
	expect((await smoke()).status).toBe(200);
	await expectClean();
});
