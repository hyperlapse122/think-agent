import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ModelSettings } from "../src/model-settings.ts";
import { ModelSmoke } from "../src/model-smoke.ts";
import { ReminderState } from "../src/reminders.ts";
import { Runs } from "../src/runs.ts";
import { spyOnGateway } from "./harness.ts";

function smoke(secret = "client-secret", release = env.RELEASE_SHA) {
	return exports.default.fetch("https://agent.test/owner/smoke?workspace=main", {
		method: "POST",
		headers: {
			authorization: `Bearer ${secret}`,
			"if-match": `"${release}"`,
			accept: "application/vnd.think-agent.models-smoke+json",
		},
	});
}

function catalogs() {
	const primary = spyOnGateway().mockImplementation(async (input, init) => {
		const url = new URL(String(input));
		expect(init?.method).toBe("GET");
		expect(url.pathname).toMatch(/\/anthropic\/v1\/models$/u);
		return Response.json({
			data: [
				{
					id: "claude-fixture",
					display_name: "Private catalog label",
					capabilities: {
						effort: {
							supported: true,
							[env.ASSISTANT_EFFORT === "medium" ? "low" : "medium"]: { supported: true },
						},
					},
				},
			],
			has_more: false,
		});
	});
	const fallback = vi
		.spyOn(env.AI, "models")
		.mockResolvedValue([workersModel("@cf/fixture/model")]);
	return { primary, fallback };
}

function workersModel(name: string, tools = true): Awaited<ReturnType<Ai["models"]>>[number] {
	return {
		id: name,
		source: 0,
		name,
		description: "",
		task: { id: "text", name: "Text Generation", description: "" },
		tags: [],
		properties: [{ property_id: "function_calling", value: String(tools) }],
	};
}

const fixture = () => exports.ModelSmoke.getByName("models-smoke");

function expectClean() {
	return runInDurableObject(fixture(), async (_, { storage }) => {
		expect(Array.from(storage.kv.list())).toEqual([]);
		expect(
			storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'",
				)
				.toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

async function expectFailure(stage: string) {
	const response = await smoke();
	expect(await response.json()).toEqual({
		release: env.RELEASE_SHA,
		checks: { models: "failed" },
		stage,
	});
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
}

afterEach(() => vi.restoreAllMocks());

it("runs an authenticated model selection probe with only catalog reads", async () => {
	const { primary, fallback } = catalogs();
	const generate = vi.spyOn(env.AI, "run").mockRejectedValue(new Error("Unexpected generation"));
	const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	const response = await smoke();
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { models: "ok" } });
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(primary).toHaveBeenCalledTimes(1);
	expect(fallback).toHaveBeenCalledExactlyOnceWith({
		task: "Text Generation",
		page: 1,
		per_page: 50,
	});
	expect(generate).not.toHaveBeenCalled();
	expect(outbound).not.toHaveBeenCalled();
	await expectClean();
});

it.each([
	"Anthropic error",
	"empty Anthropic catalog",
	"Workers AI error",
	"incompatible fallback",
])("fails closed and recovers after %s", async (fault) => {
	const { primary, fallback } = catalogs();
	switch (fault) {
		case "Anthropic error":
			primary.mockRejectedValueOnce(new Error("Private provider error"));
			break;
		case "empty Anthropic catalog":
			primary.mockResolvedValueOnce(Response.json({ data: [], has_more: false }));
			break;
		case "Workers AI error":
			fallback.mockRejectedValueOnce(new Error("Private provider error"));
			break;
		case "incompatible fallback":
			fallback.mockResolvedValueOnce([workersModel("@cf/no/tools", false)]);
			break;
	}
	await expectFailure("catalog");
	await expectClean();
	expect((await smoke()).status).toBe(200);
	await expectClean();
});

it("rejects wrong credentials and Worker release before reading catalogs", async () => {
	const { primary, fallback } = catalogs();
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke("client-secret", "stale")).status).toBe(412);
	expect(primary).not.toHaveBeenCalled();
	expect(fallback).not.toHaveBeenCalled();
});

it("selects a compatible fallback after paging through the provider catalog and the shipped menu", async () => {
	const { fallback } = catalogs();
	fallback.mockResolvedValueOnce(
		Array.from({ length: 50 }, (_, index) => workersModel(`@cf/fixture/other-${index}`, false)),
	);
	expect((await smoke()).status).toBe(200);
	expect(fallback.mock.calls.map(([params]) => params?.page)).toEqual([1, 2]);
	await expectClean();
});

it("fails and cleans up if the stale reset is accepted", async () => {
	catalogs();
	const change = ModelSettings.prototype.change;
	const bypass = vi.spyOn(ModelSettings.prototype, "change").mockImplementation(function (
		this: ModelSettings,
		action,
		value,
		revision,
		primary,
	) {
		return action === "reset" && revision === ""
			? Promise.resolve(undefined)
			: change.call(this, action, value, revision, primary);
	});
	await expectFailure("stale-reset");
	await expectClean();
	bypass.mockRestore();
	expect((await smoke()).status).toBe(200);
});

it("fails and cleans up if report routing is lost before dispatch", async () => {
	const { primary, fallback } = catalogs();
	const drop = vi.spyOn(Runs.prototype, "snapshotReportModel").mockImplementation(() => {});
	await expectFailure("report-routing");
	await expectClean();
	expect(primary).toHaveBeenCalledTimes(1);
	expect(fallback).toHaveBeenCalledTimes(1);
	drop.mockRestore();
	expect((await smoke()).status).toBe(200);
	await expectClean();
});

it("fails and cleans up if the report override cannot be cleared", async () => {
	catalogs();
	const set = ReminderState.prototype.setReportModel;
	const ignoreClear = vi
		.spyOn(ReminderState.prototype, "setReportModel")
		.mockImplementation(function (this: ReminderState, id, model) {
			if (model) {
				set.call(this, id, model);
			}
		});
	await expectFailure("report-routing");
	await expectClean();
	ignoreClear.mockRestore();
	expect((await smoke()).status).toBe(200);
	await expectClean();
});

it("bounds stalled Workers AI metadata and prevents follow-up pages after the deadline", async () => {
	const { fallback } = catalogs();
	const late = Promise.withResolvers<Awaited<ReturnType<Ai["models"]>>>();
	fallback.mockReturnValueOnce(late.promise);
	try {
		await expectFailure("catalog");
		await expectClean();
	} finally {
		late.resolve(
			Array.from({ length: 50 }, (_, index) => workersModel(`@cf/fixture/late-${index}`)),
		);
	}
	expect((await smoke()).status).toBe(200);
	expect(fallback.mock.calls.map(([params]) => params?.page)).toEqual([1, 1]);
});

it("isolates concurrent probes and clears their settings and menu state", async () => {
	catalogs();
	const responses = await Promise.all([smoke(), smoke()]);
	expect(responses.map(({ status }) => status)).toEqual([200, 200]);
	await expectClean();
});

it("includes the model object in readiness without reading catalogs", async () => {
	const { primary, fallback } = catalogs();
	vi.spyOn(ModelSmoke.prototype, "smokeRelease").mockReturnValueOnce("a".repeat(40));
	const response = await exports.default.fetch("https://agent.test/owner/smoke", {
		headers: { authorization: "Bearer client-secret", "if-match": `"${env.RELEASE_SHA}"` },
	});
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, readiness: "skew" });
	expect(primary).not.toHaveBeenCalled();
	expect(fallback).not.toHaveBeenCalled();
});

it("rejects object release skew and lets its alarm clean up an interrupted run", async () => {
	const { primary, fallback } = catalogs();
	await runInDurableObject(fixture(), async (_, { storage }) => {
		storage.kv.put("owner-model-settings", { primary: "synthetic-interrupted" });
		storage.sql.exec("CREATE TABLE owner_menus (id TEXT)");
		await storage.setAlarm(Date.now() + 60_000);
	});
	expect(await fixture().run("stale")).toBe("release");
	await runInDurableObject(fixture(), (_, { storage }) => {
		expect(storage.kv.get("owner-model-settings")).toEqual({ primary: "synthetic-interrupted" });
	});
	expect(primary).not.toHaveBeenCalled();
	expect(fallback).not.toHaveBeenCalled();
	expect(await runDurableObjectAlarm(fixture())).toBe(true);
	await expectClean();
});
