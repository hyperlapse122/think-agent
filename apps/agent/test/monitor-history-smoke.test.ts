import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { Monitors } from "../src/monitors.ts";
import { UrlGrants } from "../src/web.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;
const fixture = () => exports.ConversationSmoke.getByName("monitor-history-smoke");

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.monitor-history-smoke+json",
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
		vi.spyOn(env.BROWSER, "quickAction").mockRejectedValue(blocked),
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
				.exec("SELECT name FROM sqlite_master WHERE name IN ('monitors', 'monitor_history')")
				.toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

it("keeps concurrent monitor history probes isolated from the conversation fixture", async () => {
	const sibling = exports.ConversationSmoke.getByName("conversations-smoke");
	await runInDurableObject(sibling, (_, { storage }) => {
		storage.sql.exec(
			"CREATE TABLE monitors (sentinel TEXT); INSERT INTO monitors VALUES ('sibling')",
		);
	});
	for (const response of await Promise.all([smoke(), smoke()])) {
		expect(await response.json()).toEqual({ release, checks: { "monitor-history": "ok" } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	await expectClean();
	await runInDurableObject(sibling, (_, { storage }) => {
		expect(storage.sql.exec("SELECT sentinel FROM monitors").toArray()).toEqual([
			{ sentinel: "sibling" },
		]);
	});
});

it("rejects unauthorized and stale requests before opening monitor history", async () => {
	const history = vi.spyOn(Monitors.prototype, "historyCommand");
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	expect(await fixture().runMonitorHistory("stale")).toBe(false);
	expect(history).not.toHaveBeenCalled();
	await expectClean();
});

function unexpected(): never {
	throw new Error("Unexpected monitor callback during cleanup");
}

it("cleans interrupted monitor state on the recovery alarm", async () => {
	await runInDurableObject(fixture(), async (instance, { storage }) => {
		new Monitors(storage, {
			grants: new UrlGrants(storage.sql),
			read: unexpected,
			run: unexpected,
			alert: unexpected,
			reschedule: unexpected,
		}).setUp();
		await instance.schedule(0, "clearInterruptedMonitorHistory", null);
	});
	await runDurableObjectAlarm(fixture());
	await expectClean();
	expect((await smoke()).status).toBe(200);
});

const historyCommand = Monitors.prototype.historyCommand;

it.each(["schedule missing", "raw history"] as const)(
	"fails closed and cleans up after %s",
	async (fault) => {
		const injected =
			fault === "schedule missing"
				? vi.spyOn(Monitors.prototype, "schedules").mockReturnValue({})
				: vi.spyOn(Monitors.prototype, "historyCommand").mockImplementation(function (
						this: Monitors,
						input,
					) {
						return historyCommand.call(this, input) + " Synthetic private page";
					});
		const response = await smoke();
		expect(await response.json()).toEqual({ release, checks: { "monitor-history": "failed" } });
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		await expectClean();
		injected.mockRestore();
		expect((await smoke()).status).toBe(200);
		await expectClean();
	},
);
