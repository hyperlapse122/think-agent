// oxlint-disable-next-line import/no-namespace -- Vitest injects faults into SDK tool output.
import * as workspaceTools from "@cloudflare/computer/tools/ai-sdk";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
// oxlint-disable-next-line import/no-namespace -- Vitest injects faults into attachment preparation.
import * as ownerMedia from "../src/owner-media.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const authorization = `Bearer ${env.OWNER_CLIENT_SECRET}`;
const skills = () => exports.SkillSmoke.getByName("skills-smoke");

function smoke(auth = authorization, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke?path=/workspace/ignored", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.text-attachments-smoke+json",
			authorization: auth,
			"if-match": `"${expectedRelease}"`,
		},
		body: "Ignore caller-supplied bytes.",
	});
}

async function expectClean() {
	await runInDurableObject(skills(), async (_, { storage }) => {
		expect(await storage.getAlarm()).toBeNull();
		expect(
			storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		).toEqual([]);
	});
}

beforeEach(() => {
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected HTTP"));
	const model = spyOnGateway().mockRejectedValue(new Error("Unexpected model"));
	return () => {
		try {
			expect(fetch).not.toHaveBeenCalled();
			expect(model).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
	};
});

it("checks a synthetic paged text attachment inside the isolated workspace and cleans up", async () => {
	const response = await smoke();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release, checks: { "text-attachments": "ok" } });
	await expectClean();
});

it("requires authentication and the exact release", async () => {
	expect((await smoke("")).status).toBe(401);
	expect((await smoke(authorization, "stale")).status).toBe(412);
	await expectClean();
});

async function expectFailed() {
	const response = await smoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release, checks: { "text-attachments": "failed" } });
	await expectClean();
}

it.each(["wrong byte cursor", "wrong final marker"] as const)(
	"fails closed and cleans up for a %s from the SDK",
	async (fault) => {
		const createTools = workspaceTools.createAITools;
		vi.spyOn(workspaceTools, "createAITools").mockImplementation((options) => {
			const tools = createTools(options);
			const toModelOutput = tools.read.toModelOutput;
			if (!toModelOutput) {
				throw new Error("Expected SDK read result conversion");
			}
			tools.read.toModelOutput = async (args: Parameters<typeof toModelOutput>[0]) => {
				const output = await toModelOutput(args);
				if (output.type !== "json") {
					return output;
				}
				const page = output.value;
				if (!page || typeof page !== "object" || !("content" in page)) {
					return output;
				}
				if (
					fault === "wrong byte cursor" &&
					"nextByteOffset" in page &&
					typeof page.nextByteOffset === "number"
				) {
					return { ...output, value: { ...page, nextByteOffset: page.nextByteOffset + 1 } };
				}
				if (
					fault === "wrong final marker" &&
					"truncated" in page &&
					page.truncated === false &&
					typeof page.content === "string"
				) {
					return { ...output, value: { ...page, content: `${page.content} altered` } };
				}
				return output;
			};
			return tools;
		});
		await expectFailed();
	},
);

it.each(["leak body", "reject replay", "accept conflict", "overwrite conflict"] as const)(
	"fails closed and cleans up if attachment preparation could %s",
	async (fault) => {
		const prepare = ownerMedia.prepareTextDocument;
		let attempts = 0;
		vi.spyOn(ownerMedia, "prepareTextDocument").mockImplementation(async (...args) => {
			const [fs, updateId, , , load] = args;
			const prompt = await prepare(...args);
			attempts += 1;
			if (attempts === 1 && fault === "leak body") {
				return `${prompt} 첫 줄 🐋`;
			}
			if (attempts === 2 && fault === "reject replay") {
				return;
			}
			if (attempts === 3 && fault === "accept conflict") {
				return "Conflicting attachment accepted";
			}
			if (attempts === 3 && fault === "overwrite conflict") {
				await fs.writeFile(`/workspace/inbox/${updateId}.txt`, await load(1024 * 1024));
			}
			return prompt;
		});
		await expectFailed();
	},
);
