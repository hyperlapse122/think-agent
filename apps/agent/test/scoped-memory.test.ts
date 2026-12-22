import "../src/index.ts";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, fakeTelegram, model, resetFakes } from "./harness.ts";
import { readSecondBrain } from "../src/second-brain.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("injects only bounded recall and canonical preference requests for the configured workspace", async () => {
	const brain = env.SECOND_BRAIN;
	if (!brain) {
		throw new Error("Missing fake Second Brain");
	}
	const sent = fakeTelegram();
	const query = "budget".repeat(100);
	await brain.call("remember", { content: `${query} scoped-hit ${"x".repeat(2000)} clipped` });
	await brain.call("remember", { content: `${query} foreign-hit`, workspace: "work" });
	await brain.call("remember", {
		content: "owner-preference",
		kind: "preference",
		status: "canonical",
	});
	await brain.call("remember", {
		content: "foreign-preference",
		status: "canonical",
		kind: "preference",
		workspace: "work",
	});
	await brain.call("remember", {
		content: "draft-preference",
		kind: "preference",
		status: "draft",
	});
	await brain.call("test_requests", {});

	await ask(210, `${query} omitted-query-tail`, sent);

	expect(model.prompts[0]).toContain("scoped-hit");
	expect(model.prompts[0]).toContain("owner-preference");
	expect(model.prompts[0]).not.toMatch(/foreign-hit|foreign-preference|draft-preference|clipped/);
	const requests = JSON.parse((await brain.call("test_requests", {})).text);
	expect(requests).toHaveLength(2);
	expect(requests).toEqual(
		expect.arrayContaining([
			{
				name: "recall",
				input: {
					query,
					workspace: "personal",
					limit: 4,
					trashed: false,
					include_deprecated: false,
				},
			},
			{
				name: "list_recent",
				input: {
					workspace: "personal",
					limit: 4,
					kind: "preference",
					status: "canonical",
					trashed: false,
				},
			},
		]),
	);
	await ask(212, "A different topic", sent);
	expect(model.prompts.at(-1)).not.toContain("scoped-hit");
	expect(model.prompts.at(-1)).toContain("owner-preference");
});

it("retries a marked transient read once", async () => {
	const failure = Object.assign(new Error("interrupted"), { retryable: true });
	const read = vi
		.fn<() => Promise<string>>()
		.mockRejectedValueOnce(failure)
		.mockResolvedValue("ok");
	expect(await readSecondBrain(read)).toBe("ok");
	expect(read).toHaveBeenCalledTimes(2);
});

it("does not replay a write when the binding fails after saving", async () => {
	const brain = env.SECOND_BRAIN;
	if (!brain) {
		throw new Error("Missing fake Second Brain");
	}
	const sent = fakeTelegram();
	await brain.call("test_requests", {});
	model.toolCalls.push({
		toolName: "second_brain__remember",
		input: { content: "ambiguous write" },
	});
	await ask(211, "Save this", sent);

	const requests: Array<{ name: string }> = JSON.parse(
		(await brain.call("test_requests", {})).text,
	);
	expect(requests.filter(({ name }) => name === "remember")).toHaveLength(1);
	expect((await brain.call("recall", { query: "ambiguous write" })).text).toContain(
		"ambiguous write",
	);
});
