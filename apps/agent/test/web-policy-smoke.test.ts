import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { WebToolPolicy } from "../src/web-tool-policy.ts";
// oxlint-disable-next-line import/no-namespace -- Vitest injects a dispatch fault at the binding.
import * as web from "../src/web.ts";
import { spyOnGateway } from "./harness.ts";

const fixture = () => exports.ConversationSmoke.getByName("conversations-smoke");
const release = env.RELEASE_SHA;
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke?conversation=main", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.web-policy-smoke+json",
			authorization: auth,
			"if-match": `"${expectedRelease}"`,
		},
		body: "/web_tools disable chat",
	});
}

async function expectClean() {
	await runInDurableObject(fixture(), async (_, { storage }) => {
		expect(Array.from(storage.kv.list({ prefix: "web-tools:" }))).toEqual([]);
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'allowed_urls'").toArray(),
		).toEqual([]);
		expect(await storage.getAlarm()).toBeNull();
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

it("returns a release-bound isolated web policy verdict", async () => {
	const owner = exports.Assistant.getByName("main");
	await runInDurableObject(owner, (_, { storage }) => {
		new WebToolPolicy(storage.kv).command("/web_tools disable delegate", 100);
	});
	for (const response of await Promise.all([smoke(), smoke()])) {
		expect(await response.json()).toEqual({ release, checks: { "web-policy": "ok" } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	await expectClean();
	await runInDurableObject(owner, (_, { storage }) => {
		const policy = new WebToolPolicy(storage.kv);
		expect(policy.enabled("chat")).toBe(true);
		expect(policy.enabled("delegate")).toBe(false);
		expect(policy.command("/web_tools restore delegate", 100)).toContain("already handled");
	});
});

it("rejects the wrong secret or release and clears interrupted synthetic state on alarm", async () => {
	await runInDurableObject(fixture(), async (_, { storage }) => {
		new WebToolPolicy(storage.kv).command("/web_tools disable chat", 100);
		new web.UrlGrants(storage.sql).setUp();
		await storage.setAlarm(Date.now() + 60_000);
	});
	expect((await smoke("wrong")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	expect(await fixture().runWebPolicy("stale")).toBe(false);
	await runInDurableObject(fixture(), (_, { storage }) => {
		expect(new WebToolPolicy(storage.kv).enabled("chat")).toBe(false);
	});
	expect(await runDurableObjectAlarm(fixture())).toBe(true);
	await expectClean();
});

it.each(["dispatch bypass", "replayed command", "expanded URL grants"])(
	"fails closed and cleans up after a %s fault",
	async (fault) => {
		let restoreFault: () => void;
		switch (fault) {
			case "dispatch bypass": {
				const bind = web.bindWebTools;
				const bypass = vi
					.spyOn(web, "bindWebTools")
					.mockImplementation((sources, grants) => bind(sources, grants, () => true));
				restoreFault = () => bypass.mockRestore();
				break;
			}
			case "replayed command": {
				const command = WebToolPolicy.prototype.command;
				const replay = vi.spyOn(WebToolPolicy.prototype, "command").mockImplementation(function (
					this: WebToolPolicy,
					text,
					messageId,
				) {
					return command.call(
						this,
						text,
						text.startsWith("/web_tools restore ") && messageId === 2 ? 3 : messageId,
					);
				});
				restoreFault = () => replay.mockRestore();
				break;
			}
			case "expanded URL grants": {
				const grant = vi.spyOn(web.UrlGrants.prototype, "has").mockReturnValue(true);
				restoreFault = () => grant.mockRestore();
				break;
			}
			default:
				throw new Error("Unknown web policy fault");
		}
		const response = await smoke();
		expect(await response.json()).toEqual({ release, checks: { "web-policy": "failed" } });
		expect(response.status).toBe(503);
		expect(response.headers.get("cache-control")).toBe("no-store");
		await expectClean();
		restoreFault();
		expect((await smoke()).status).toBe(200);
		await expectClean();
	},
);
