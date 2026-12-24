import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
// oxlint-disable-next-line import/no-namespace -- Vitest injects a fault into the DOCX extractor.
import * as docx from "../src/docx.ts";
// oxlint-disable-next-line import/no-namespace -- Vitest injects a fault into the XLSX extractor.
import * as xlsx from "../src/xlsx.ts";
import { spyOnGateway } from "./harness.ts";

const release = env.RELEASE_SHA;
const secret = env.OWNER_CLIENT_SECRET;

function smoke(authorization = `Bearer ${secret}`, expectedRelease = release) {
	return exports.default.fetch("https://agent.test/owner/smoke?path=/workspace/ignored", {
		method: "POST",
		headers: {
			accept: "application/vnd.think-agent.documents-smoke+json",
			authorization,
			"if-match": `"${expectedRelease}"`,
		},
		body: "The smoke must ignore caller-supplied document data.",
	});
}

beforeEach(() => {
	const http = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected outgoing HTTP request"));
	const gateway = spyOnGateway().mockRejectedValue(new Error("Unexpected model request"));
	return () => {
		try {
			expect(http).not.toHaveBeenCalled();
			expect(gateway).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
	};
});

it("returns only the release and verdict for the bundled DOCX and XLSX", async () => {
	const response = await smoke();
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ release, checks: { documents: "ok" } });
	expect(response.status).toBe(200);
});

it("requires owner authentication and an exact release match before extraction", async () => {
	const extract = vi.spyOn(docx, "extractDocx");
	const unauthorized = await smoke("");
	expect(unauthorized.status).toBe(401);
	expect(await unauthorized.text()).toBe("");
	const stale = await smoke(`Bearer ${secret}`, "stale");
	expect(stale.status).toBe(412);
	expect(await stale.text()).toBe("");
	expect(extract).not.toHaveBeenCalled();
});

async function expectFailed() {
	const response = await smoke();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ release, checks: { documents: "failed" } });
}

it("fails closed when the DOCX parser throws", async () => {
	vi.spyOn(docx, "extractDocx").mockRejectedValue(new Error("Private error detail"));
	await expectFailed();
});

it("fails closed when XLSX preparation exposes an omitted value", async () => {
	const extract = xlsx.extractXlsx;
	vi.spyOn(xlsx, "extractXlsx").mockImplementation(async (...args) => {
		return (await extract(...args)) + "\nHidden or cached value";
	});
	await expectFailed();
});

it("fails closed when corrupt DOCX is accepted", async () => {
	const extract = docx.extractDocx;
	vi.spyOn(docx, "extractDocx").mockImplementation(async (...args) => {
		return extract(...args).catch(() => "Corrupt DOCX accepted");
	});
	await expectFailed();
});

it("fails closed when corrupt XLSX is accepted", async () => {
	const extract = xlsx.extractXlsx;
	vi.spyOn(xlsx, "extractXlsx").mockImplementation(async (...args) => {
		return extract(...args).catch(() => "Corrupt XLSX accepted");
	});
	await expectFailed();
});
