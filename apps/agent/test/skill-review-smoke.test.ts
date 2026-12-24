import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Approvals } from "../src/approvals.ts";
import { Runs } from "../src/runs.ts";
import { Skills } from "../src/skills.ts";
import { Transcript } from "../src/transcript.ts";

const probe = () =>
	exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.skills-smoke+json",
			authorization: "Bearer client-secret",
			"if-match": `"${env.RELEASE_SHA}"`,
		},
	});

async function expectClean() {
	await runInDurableObject(exports.SkillSmoke.getByName("skills-smoke"), async (_, { storage }) => {
		expect(Array.from(storage.kv.list())).toEqual([]);
		expect(await storage.list()).toEqual(new Map());
		expect(await storage.getAlarm()).toBeNull();
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		).toEqual([]);
	});
}

afterEach(() => vi.restoreAllMocks());

it("runs the background skill review probe without provider or outbound calls", async () => {
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
	const model = vi.spyOn(env.AI, "run").mockRejectedValue(new Error("Unexpected model call"));
	const response = await probe();
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "ok" } });
	expect(fetch).not.toHaveBeenCalled();
	expect(model).not.toHaveBeenCalled();
	await expectClean();
});

it.each([
	"transcript lookup fails",
	"review budget is bypassed",
	"completed work can be replayed",
	"pending procedure is visible",
	"approved procedure is not delivered",
	"reset does not invalidate the in-flight review",
] as const)("fails the skills smoke and cleans up when %s", async (fault) => {
	const claim = Runs.prototype.claimSkillReview;
	const { tool, catalog } = Skills.prototype;
	const inject = {
		"transcript lookup fails": () =>
			vi.spyOn(Transcript.prototype, "reviewRequest").mockReturnValue(""),
		"review budget is bypassed": () =>
			vi.spyOn(Runs.prototype, "skillReviewMeter").mockImplementation(function (this: Runs, id) {
				return this.meter(id);
			}),
		"completed work can be replayed": () =>
			vi.spyOn(Runs.prototype, "claimSkillReview").mockImplementation(function (this: Runs, id) {
				claim.call(this, id);
				return true;
			}),
		"pending procedure is visible": () =>
			vi.spyOn(Skills.prototype, "catalog").mockImplementation(function (this: Skills) {
				return this.menu().pending.some(({ name }) => name === "review-scale-calibration")
					? "- review-scale-calibration: Calibrate a bench scale with its reference mass."
					: catalog.call(this);
			}),
		"reset does not invalidate the in-flight review": () =>
			vi.spyOn(Approvals.prototype, "beginMcpReset").mockImplementation(() => {}),
		"approved procedure is not delivered": () =>
			vi.spyOn(Skills.prototype, "tool").mockImplementation(function (this: Skills) {
				const original = tool.call(this);
				return {
					...original,
					execute(input, options) {
						const result = original.execute(input, options);
						return input.request.operation === "read" &&
							input.request.name === "review-crate-audit" &&
							"procedure" in result
							? { ...result, procedure: "Wrong procedure." }
							: result;
					},
				};
			}),
	}[fault]();
	const response = await probe();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release: env.RELEASE_SHA, checks: { skills: "failed" } });
	await expectClean();
	inject.mockRestore();
	expect((await probe()).status).toBe(200);
	await expectClean();
});
