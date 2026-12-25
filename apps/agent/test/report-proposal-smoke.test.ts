import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { REPORT_PROPOSAL_SMOKE, ReportProposalSmokeFacet } from "../src/report-proposal-smoke.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const fixture = () => exports.ConversationSmoke.getByName(REPORT_PROPOSAL_SMOKE);
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.report-proposal-smoke+json",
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
	await runInDurableObject(fixture(), async ({ dynamicAgents }, { storage }) => {
		expect(dynamicAgents.list(ReportProposalSmokeFacet)).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
	});
}

it("returns release evidence for the isolated proposal lifecycle", async () => {
	const response = await smoke();
	expect(await response.json()).toEqual({ release, checks: { "report-proposal": "ok" } });
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	await expectClean();
});

it("requires owner authentication and the matching release", async () => {
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	expect(await fixture().runReportProposal("stale")).toBe(false);
	await expectClean();
});

it("cleans the facet after a fault with a parked proposal", async () => {
	const fault = vi.spyOn(ReportProposalSmokeFacet.prototype, "approveWithoutWake");
	fault.mockRejectedValueOnce(new Error("private fixture failure"));
	const response = await smoke();
	expect(fault).toHaveBeenCalledOnce();
	expect(response.status).toBe(503);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release, checks: { "report-proposal": "failed" } });
	await expectClean();
});

it("cleans an interrupted facet without touching another smoke instance", async () => {
	const sibling = exports.ConversationSmoke.getByName("conversations-smoke");
	const fixtureStub = fixture();
	for (const stub of [fixtureStub, sibling]) {
		await runInDurableObject(stub, async (instance) => {
			// The registration persists even if the request dies before its finalizer.
			await instance.dynamicAgents.get(ReportProposalSmokeFacet, REPORT_PROPOSAL_SMOKE);
			if (stub === fixtureStub) {
				await instance.schedule(0, "clearInterruptedReportProposal", null);
			}
		});
	}
	expect(await sibling.runReportProposal(release)).toBe(false);
	await sibling.clearInterruptedReportProposal();
	await runDurableObjectAlarm(fixtureStub);
	await expectClean();
	await runInDurableObject(sibling, ({ dynamicAgents }) => {
		expect(dynamicAgents.has(ReportProposalSmokeFacet, REPORT_PROPOSAL_SMOKE)).toBe(true);
	});
});
