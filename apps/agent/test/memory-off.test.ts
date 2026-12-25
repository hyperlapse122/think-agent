import "../src/index.ts";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, command, fakeTelegram, model, resetFakes, spyOnGateway } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("answers without memory tools or instructions when memory is off", async () => {
	const sent = fakeTelegram();

	await ask(200, "Hello", sent);

	expect(env.SECOND_BRAIN).toBeUndefined();
	expect(model.tools[0]).toEqual([
		"browser",
		"browser_open",
		"cancel_reminder",
		"checkpoint",
		"delegate",
		"delete",
		"edit",
		"exec",
		"find",
		"grep",
		"list_reminders",
		"ls",
		"mcp",
		"mcp_ask",
		"monitor",
		"propose_report",
		"read",
		"schedule_reminder",
		"search_conversation",
		"set_context",
		"skills",
		"web_fetch",
		"web_search",
		"write",
	]);
	expect(model.prompts[0]).toContain("Today is ");
	expect(model.prompts[0]).not.toContain("second_brain");
	expect(model.prompts[0]).not.toContain("codemode");
	expect(model.prompts[0]).not.toContain("MEMORY (");
	expect(model.prompts[0]).toContain("SOUL (");
});

it("reports disabled memory, an absent optional secret and a configured Workers AI fallback", async () => {
	fakeTelegram();
	spyOnGateway().mockImplementation(() =>
		Promise.resolve(Response.json({ id: "claude-test", display_name: "Test" })),
	);
	const models = vi.spyOn(env.AI, "models").mockResolvedValue([]);
	const report = await command("/doctor");
	expect(report).toContain("Second Brain: disabled");
	expect(report).toContain("OWNER_CLIENT_SECRET: disabled");
	expect(report).toContain("Anthropic model: reachable");
	expect(report).toContain("Workers AI fallback (@cf/test/fallback): unavailable");
	expect(models).toHaveBeenCalledExactlyOnceWith({
		search: env.ASSISTANT_FALLBACK_MODEL,
		task: "Text Generation",
	});
	expect(model.prompts).toHaveLength(0);
	expect(model.background).toHaveLength(0);
});
