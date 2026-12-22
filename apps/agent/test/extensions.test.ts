import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { Skills } from "../src/skills.ts";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();
const zResponse = z.object({ text: z.string() });

it("discovers only granted actions and applies the web URL gate", async () => {
	const sent = fakeTelegram();
	const search = vi.spyOn(env.AI, "websearch").mockImplementation(async ({ query }) =>
		Response.json({
			items: [
				{
					url: "https://example.org/result",
					title: "Plugin result",
					description: "Search returned through the plugin",
				},
			],
			metadata: { query, requestId: "test-plugin", latencyMs: 1 },
		}),
	);
	model.toolCalls.push(
		{ toolName: "extensions", input: { request: { operation: "discover" } } },
		{
			toolName: "extensions",
			input: {
				request: {
					operation: "invoke",
					action: "research.search",
					input: { query: "public source" },
				},
			},
		},
		{
			toolName: "extensions",
			input: {
				request: {
					operation: "invoke",
					action: "research.read",
					input: { url: "https://example.org/private" },
				},
			},
		},
		{
			toolName: "extensions",
			input: { request: { operation: "invoke", action: "second_brain.remember", input: {} } },
		},
	);
	await ask(400, "Find a source", sent);
	const prompt = model.prompts.at(-1);
	expect(search).toHaveBeenCalledOnce();
	expect(prompt).toContain("Plugin result");
	expect(prompt).toContain("research.search");
	expect(prompt).toContain("inputSchema");
	expect(prompt).toContain("Only exact URLs");
	expect(prompt).toContain("Unknown or unavailable plugin action");
});

it("requires owner review, prevents stale approval, and restores a previous revision", async () => {
	const sent = fakeTelegram();
	let messageId = 500;
	const command = async (text: string) => {
		const response = await deliver(update(messageId++, text));
		expect(response.status).toBe(200);
		return zResponse.parse(await response.json()).text;
	};
	const propose = async (body: string) => {
		model.toolCalls.push({
			toolName: "skills",
			input: {
				request: {
					operation: "propose",
					name: "briefing",
					description: "Prepare a daily briefing",
					reason: "Improve the format",
					body,
				},
			},
		});
		await ask(messageId++, "Propose a change", sent);
		const pending = await command("/skills pending");
		const id = pending.split("\n").at(-1)?.split(" ").at(-1);
		expect(id).toMatch(/^[a-f\d-]{36}$/);
		return id;
	};

	const first = await propose("Lead with calendar items.");
	const read = { toolName: "skills", input: { request: { operation: "read", name: "briefing" } } };
	model.toolCalls.push(read);
	await ask(messageId++, "Read the procedure", sent);
	expect(model.prompts.at(-1)).toContain("No active skill");

	expect(await command(`/skills review ${first}`)).toContain("Lead with calendar items.");
	expect(await (await deliver(update(messageId++, `/skills approve ${first}`, 99))).text()).toBe(
		"",
	);
	expect(await command("/skills pending")).toContain(first);
	expect(await command(`/skills approve ${first}`)).toContain("Activated briefing");

	const second = await propose("Lead with weather.");
	const stale = await propose("Lead with tasks.");
	expect(await command(`/skills approve ${second}`)).toContain("Activated briefing");
	expect(await command(`/skills approve ${stale}`)).toContain("skill changed");
	expect(await command(`/skills reject ${stale}`)).toBe("Rejected proposal.");
	expect(await command(`/skills undo ${second}`)).toContain("Restored briefing");
	expect(await command(`/skills undo ${second}`)).toContain("active revision");

	model.toolCalls.push(read);
	await ask(messageId++, "Use the approved procedure", sent);
	expect(model.prompts.at(-1)).toContain('"procedure":"Lead with calendar items."');
});

it("rejects duplicate approvals and frees pending capacity after owner decisions", async () => {
	const assistant = await getAgentByName(exports.Assistant, "skill-capacity");
	await runInDurableObject(assistant, async (_, state) => {
		const skills = new Skills(state.storage.kv);
		const execute = skills.tool().execute;
		if (!execute) {
			throw new Error("Missing skills tool");
		}
		const propose = async (name: string) =>
			execute(
				{
					request: {
						operation: "propose",
						name,
						description: "Daily plan",
						body: "List meetings",
						reason: "New format",
					},
				},
				{ toolCallId: crypto.randomUUID(), messages: [], context: {} },
			);
		const first = z.object({ pending: z.string() }).parse(await propose("first")).pending;
		for (let i = 1; i < 10; i++) {
			expect(await propose("draft-" + i)).toHaveProperty("pending");
		}
		expect(await propose("overflow")).toHaveProperty("error");
		expect(skills.ownerCommand("/skills approve " + first)).toContain("Activated first");
		expect(skills.ownerCommand("/skills approve " + first)).toContain("no longer pending");
		expect(skills.ownerCommand("/skills undo " + first)).toBe("Deactivated first.");
		expect(
			await execute(
				{ request: { operation: "list" } },
				{ toolCallId: crypto.randomUUID(), messages: [], context: {} },
			),
		).toEqual([]);
		expect(await propose("overflow")).toHaveProperty("pending");
	});
});
