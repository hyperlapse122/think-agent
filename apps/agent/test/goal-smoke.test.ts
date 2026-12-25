import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { GoalRuns } from "../src/goal-runs.ts";
import { Deliveries } from "../src/deliveries.ts";
import { GoalLedger } from "../src/goal-ledger.ts";
import { goalScope, OwnerGoals } from "../src/owner-goals.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;
const fixture = () => exports.ConversationSmoke.getByName("conversations-smoke");

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke?conversation=main", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.goals-smoke+json",
			authorization: auth,
			"if-match": `"${expectedRelease}"`,
		},
		body: "/goal cancel g-101 confirm",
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
			expect(calls.map((call) => call.mock.calls.length)).toEqual([0, 0, 0, 0]);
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
				.exec(`SELECT name FROM sqlite_master
				 WHERE name LIKE 'goal%' OR name LIKE 'conversation%'
					OR name IN ('deliveries', 'runs', 'run_model_usage', 'report_run_budgets')`)
				.toArray(),
		).toEqual([]);
		expect(storage.kv.get("owner-goal:update-cursor")).toBeUndefined();
		expect(storage.kv.get("last-owner-message")).toBeUndefined();
		expect(Array.from(storage.kv.list({ prefix: "mcp:epoch:" }))).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

it.each(["wake", "recovery", "delivery"])(
	"fails closed and cleans up after a %s fault",
	async (fault) => {
		const injected =
			fault === "wake"
				? vi.spyOn(GoalRuns.prototype, "wake").mockResolvedValue(undefined)
				: fault === "recovery"
					? vi.spyOn(GoalRuns.prototype, "recoverInterrupted").mockImplementation(() => {})
					: vi.spyOn(Deliveries.prototype, "deliver").mockResolvedValue(undefined);
		const response = await smoke();
		expect(await response.json()).toEqual({ release, checks: { goals: "failed" } });
		expect(response.status).toBe(503);
		expect(injected).toHaveBeenCalled();
		await expectClean();
		injected.mockRestore();
		expect((await smoke()).status).toBe(200);
		await expectClean();
	},
);

it("reports the release and goal verdict for concurrent probes without changing owner state", async () => {
	const owner = exports.Assistant.getByName("main");
	const scope = { conversation: goalScope("main", ""), id: "g-101" };
	const saved = { objective: "Owner sentinel", criteria: "Keep it", runLimit: 2, tokenLimit: 500 };
	await runInDurableObject(owner, (_, { storage }) => {
		const ledger = new GoalLedger(storage);
		ledger.setUp();
		ledger.create(scope, saved);
		storage.kv.put("last-owner-message", 900);
	});
	for (const response of await Promise.all([smoke(), smoke()])) {
		expect(await response.json()).toEqual({ release, checks: { goals: "ok" } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	await expectClean();
	await runInDurableObject(owner, (_, { storage }) => {
		expect(new GoalLedger(storage).get(scope)).toMatchObject({ ...saved, reason: null });
		expect(storage.kv.get("last-owner-message")).toBe(900);
	});
});

it("rejects unauthorized and stale requests and clears interrupted goal state on alarm", async () => {
	await runInDurableObject(fixture(), (_, { storage }) => {
		const goals = new OwnerGoals(storage, () => false);
		goals.ledger.setUp();
		const scope = { conversation: goalScope("goal-alpha", ""), id: "g-100" };
		goals.ledger.create(scope, { criteria: "Retire fixture", runLimit: 2, tokenLimit: 10 });
		goals.ledger.claim(scope, "interrupted", 5);
		goals.observe(100);
		storage.kv.put("last-owner-message", 100);
		storage.sql.exec(
			"CREATE TABLE goal_executions (id TEXT); INSERT INTO goal_executions VALUES ('g-100')",
		);
		storage.sql.exec(
			"CREATE TABLE deliveries (id TEXT); INSERT INTO deliveries VALUES ('lost-notice')",
		);
	});
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	expect(await fixture().runGoals("stale")).toBe(false);
	await runInDurableObject(fixture(), async (instance, { storage }) => {
		expect(storage.kv.get("last-owner-message")).toBe(100);
		await instance.schedule(0, "clearInterruptedFixture", null);
	});
	await vi.waitFor(expectClean);
});

it.each(["replay", "token cap", "retirement"])(
	"fails closed and cleans up after a %s fault",
	async (fault) => {
		const injected =
			fault === "replay"
				? vi.spyOn(OwnerGoals.prototype, "observe").mockReturnValue(true)
				: fault === "token cap"
					? vi.spyOn(GoalLedger.prototype, "claim").mockReturnValue("claimed")
					: vi.spyOn(GoalLedger.prototype, "removeConversation").mockImplementation(() => {});
		const response = await smoke();
		expect(await response.json()).toEqual({ release, checks: { goals: "failed" } });
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		await expectClean();
		injected.mockRestore();
		expect((await smoke()).status).toBe(200);
		await expectClean();
	},
);
