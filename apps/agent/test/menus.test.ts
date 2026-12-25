import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { createModel } from "../src/model.ts";
import type { ModelSelection } from "../src/model-settings.ts";
import type { Meter } from "../src/runs.ts";
import type { Reply } from "../src/telegram.ts";
import {
	ask,
	askAfterRestart,
	deliver,
	fakeTelegram,
	model,
	resetFakes,
	spyOnGateway,
	update,
} from "./harness.ts";
const usedModels = vi.hoisted(() => new Array<{ turn?: string; id?: string; effort: unknown }>());
vi.mock("../src/model.ts", async () => {
	const { createModel } = await import("./harness.ts");
	return {
		createModel: (env: Env, meter: Meter, selection?: ModelSelection) => {
			const fake = createModel(env, meter);
			return {
				...fake,
				doStream(options: Parameters<typeof fake.doStream>[0]) {
					const user = options.prompt.findLast((message) => message.role === "user");
					usedModels.push({
						turn: user?.content.find((part) => part.type === "text")?.text,
						id: selection?.primary,
						effort: options.providerOptions?.anthropic?.effort,
					});
					return fake.doStream(options);
				},
			};
		},
	};
});
resetFakes();
const main = () => getAgentByName(exports.Assistant, "main");
let id = 1;
async function input(text: string, message = String(id++)) {
	return (await main()).ownerInput(text, "https://agent.test", message);
}
function button(reply: Reply | undefined, label: string) {
	const found =
		typeof reply === "object" && reply.buttons.flat().find((b) => b.text.includes(label));
	if (!found) {
		throw new Error("No button " + label);
	}
	expect(new TextEncoder().encode(found.callback_data).length).toBeLessThanOrEqual(64);
	return found.callback_data;
}
async function press(data: string) {
	return (await main()).menuPress(data, "https://agent.test");
}

it("separates creation and selection, remembers titles and consumes each menu once", async () => {
	fakeTelegram();
	expect(await input("/new", "same")).toContain("which is new");
	expect(await input("/new", "same")).toContain("Already started");
	await input("The first message");
	await input("Later");
	expect(await input("/new")).toContain("which is new");
	const select = button(await input("/resume missing"), "The first message");
	await abortAllDurableObjects();
	expect(await press(select)).toContain("You are in chat-");
	expect(await press(select)).toBeUndefined();
	expect(await input("/new main")).toContain("already exists");
	expect(await input("/chat typo")).toContain("/resume");
	expect(await input("/chats")).toContain("/new");
	expect(JSON.stringify(await input("/resume"))).not.toContain("typo");
});
it("pages the list and refuses to create beyond the limit", async () => {
	for (let i = 0; i < 50; i++) {
		await input("/new test" + i);
	}
	expect(await input("/new")).toContain("50");
	const next = button(await input("/resume"), "Next");
	expect(button(await press(next), "Previous")).toBeTruthy();
});
it("offers commands, cancels prompts and ignores a non-owner", async () => {
	const sent = fakeTelegram();
	const skills = await input("/skills");
	const add = button(skills, "Add skill");
	await deliver({
		callback_query: { id: "x", from: { id: 43 }, message: update(9, "x", 43).message, data: add },
	});
	expect(sent).toHaveLength(0);
	expect(button(await press(add), "Cancel")).toBeTruthy();
	expect(await input("/cancel")).toBe("Cancelled.");
	expect(await input("normal message")).toBeUndefined();
	const help = await input("/help");
	expect(help).toMatchObject({ text: expect.stringContaining("/monitors") });
	expect(button(help, "/resume")).toBeTruthy();
	expect(button(await input("/mcp"), "Add server")).toBeTruthy();
});

it("archives and restores from the skills menu after a restart", async () => {
	const sent = fakeTelegram(
		() =>
			new Response(
				"---\nname: dispatch-menu\ndescription: Prepare parcels\n---\nSort the parcels.",
			),
	);
	const review = await input("/skills add https://skills.example.com/SKILL.md");
	const text = typeof review === "string" ? review : review?.text;
	const proposal = text?.match(/\/skills approve ([a-f\d-]{36})/u)?.[1];
	expect(proposal).toBeDefined();
	await input(`/skills approve ${proposal}`);
	const archive = button(await input("/skills"), "Archive dispatch-menu");
	expect(await press(archive)).toMatchObject({
		text: expect.stringContaining("Archived dispatch-menu."),
	});
	const menu = await input("/skills");
	expect(JSON.stringify(menu)).not.toContain("Archive dispatch-menu");
	const archived = await press(button(menu, "Archived skills"));
	const restore = button(archived, "Restore dispatch-menu");
	await abortAllDurableObjects();
	expect(await press(restore)).toMatchObject({
		text: expect.stringContaining("Restored dispatch-menu as revision"),
	});
	expect(await press(restore)).toBeUndefined();
	expect(await press(button(await input("/skills"), "Archived skills"))).toMatchObject({
		text: "No archived skills.",
	});
	expect(model.prompts).toHaveLength(0);
	expect(sent).toHaveLength(0);
});

it("offers owner pin and unpin controls in the skill usage menu", async () => {
	const sent = fakeTelegram(
		() => new Response("---\nname: packing-menu\ndescription: Pack orders\n---\nCount parcels."),
	);
	const review = await input("/skills add https://skills.example.com/SKILL.md");
	const proposal = (typeof review === "string" ? review : review?.text)?.match(
		/\/skills approve ([a-f\d-]{36})/u,
	)?.[1];
	expect(proposal).toBeDefined();
	await input(`/skills approve ${proposal}`);
	const usage = await press(button(await input("/skills"), "Skill usage"));
	expect(usage).toMatchObject({ text: expect.stringContaining("No recorded use") });
	const pin = button(usage, "Pin packing-menu");
	await deliver({
		callback_query: { id: "pin", from: { id: 43 }, message: update(9, "x", 43).message, data: pin },
	});
	expect(sent).toHaveLength(0);
	expect(await press(pin)).toMatchObject({ text: "Pinned packing-menu." });
	const unpin = button(await input("/skills usage"), "Unpin packing-menu");
	await abortAllDurableObjects();
	expect(await press(unpin)).toMatchObject({ text: "Unpinned packing-menu." });
	expect(button(await input("/skills usage"), "Pin packing-menu")).toBeTruthy();
	expect(model.prompts).toHaveLength(0);
});

it("offers a choice before a reset and expires unanswered prompts", async () => {
	fakeTelegram();
	await input("/resume main");
	const select = await input("/reset");
	const warning = await press(button(select, "main, used"));
	expect(button(warning, "Reset main")).toMatch(/^reset:/u);
	const add = button(await input("/mcp"), "Add server");
	await press(add);
	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now + 600_001);
	try {
		expect(await input("ordinary")).toBeUndefined();
	} finally {
		clock.mockRestore();
	}
});

function claude(id: string, display_name: string, effort: object) {
	return { id, display_name, capabilities: { effort } };
}

it("changes runtime models and effort for the owner, survives a restart and restores defaults", async () => {
	const sent = fakeTelegram();
	const defaultModel = env.ASSISTANT_MODEL;
	const choiceId = "claude-test-new";
	const fallbackId = "@cf/openai/test-model";
	const ai = spyOnGateway().mockImplementation((input, init) => {
		const url = new URL(String(input));
		expect(url.pathname).toContain("/anthropic/v1/models");
		expect(init?.method).toBe("GET");
		return Promise.resolve(
			Response.json(
				url.searchParams.has("after_id")
					? {
							data: [
								claude(choiceId, "Claude Test", {
									supported: true,
									high: { supported: true },
									max: { supported: false },
								}),
							],
							has_more: false,
						}
					: {
							data: [claude(defaultModel, "Deployment Claude", { supported: false })],
							has_more: true,
							last_id: defaultModel,
						},
			),
		);
	});
	vi.spyOn(env.AI, "models").mockResolvedValue([
		{
			name: fallbackId,
			id: "test",
			source: 1,
			description: "",
			task: { id: "text", name: "Text Generation", description: "" },
			tags: [],
			properties: [{ property_id: "function_calling", value: "true" }],
		},
	]);
	const openModel = () => input("/model");
	const root = await openModel();
	const select = button(await press(button(root, "Choose model")), "Claude Test");
	const event = (sender: number) => ({
		callback_query: {
			id: "model-select",
			from: { id: sender },
			message: update(123, "models", sender).message,
			data: select,
		},
	});
	await deliver(event(43));
	expect(sent).toHaveLength(0);
	expect((await (await main()).resolveModels()).primary).toBe(defaultModel);
	await deliver(event(42));
	expect((await (await main()).resolveModels()).primary).toBe(choiceId);
	expect(await press(select)).toBeUndefined();

	const effort = await press(button(await openModel(), "Choose effort"));
	expect(JSON.stringify(effort)).not.toContain('"text":"max"');
	await press(button(effort, "high"));
	await press(button(await press(button(await openModel(), "Choose fallback")), fallbackId));
	expect(await (await main()).resolveModels()).toMatchObject({
		primary: choiceId,
		fallback: { id: fallbackId, tools: true },
		effort: "high",
	});
	expect(model.prompts).toHaveLength(0);
	expect(model.background).toHaveLength(0);

	await abortAllDurableObjects();
	expect(await (await main()).resolveModels()).toMatchObject({
		primary: choiceId,
		fallback: { id: fallbackId, tools: true },
		effort: "high",
	});
	expect(await input("/status")).toContain(choiceId + " (price unavailable)");

	ai.mockImplementation(() => Promise.resolve(Response.json({ data: [], has_more: false })));
	await abortAllDurableObjects();
	expect(await (await main()).resolveModels()).toMatchObject({
		primary: defaultModel,
		warnings: [expect.stringContaining("no longer available")],
	});
	await askAfterRestart(1234, "reply with the deployment model", sent);
	await vi.waitFor(() => expect(sent.join()).toContain("no longer available"));
	ai.mockRejectedValue(new Error("catalog outage"));
	await abortAllDurableObjects();
	expect(await (await main()).resolveModels()).toMatchObject({
		primary: defaultModel,
		warnings: [expect.stringContaining("Can't reach the Anthropic model list")],
	});
	await press(button(await openModel(), "Restore deployment defaults"));
	expect(await (await main()).resolveModels()).toMatchObject({
		primary: defaultModel,
		fallback: undefined,
		effort: env.ASSISTANT_EFFORT,
		warnings: [],
	});
});

it("keeps the model and effort across tool steps and picks up changes on the next turn", async () => {
	await abortAllDurableObjects();
	const sent = fakeTelegram();
	usedModels.length = 0;
	const chosen = "claude-snapshot";
	const pending = Promise.withResolvers<void>();
	const selected = Promise.withResolvers<void>();
	spyOnGateway().mockImplementation(() =>
		Promise.resolve(
			Response.json({
				data: [
					{ id: chosen, display_name: chosen, capabilities: { effort: { supported: false } } },
				],
				has_more: false,
			}),
		),
	);
	vi.spyOn(env.AI, "models").mockResolvedValue([]);
	await input("/resume main");
	const toolTurn = "list the workspace for the menu test";
	const nextTurn = "try the next turn";
	model.respond = (prompt) => {
		if (prompt.includes(nextTurn)) {
			return "next reply";
		}
		if (!prompt.includes(toolTurn)) {
			return "pong";
		}
		return prompt.slice(prompt.lastIndexOf(toolTurn)).includes('"toolName":"ls"')
			? "workspace reply"
			: { toolName: "ls", input: { path: "/workspace" } };
	};
	model.hold = (prompt) => {
		if (prompt.includes(toolTurn)) {
			selected.resolve();
			return pending.promise;
		}
	};
	const turn = ask(456, toolTurn, sent, "workspace reply");
	await selected.promise;
	try {
		const recovered = await createModel(env, { admit: vi.fn(), settle: vi.fn() }).doStream({
			prompt: [{ role: "user", content: [{ type: "text", text: "an interrupted turn" }] }],
		});
		await recovered.stream.cancel();
		// An interrupted reply from the previous turn arrives while the model is waiting.
		sent.push(JSON.stringify({ rich_message: { markdown: "pong" } }));
		await press(button(await input("/model primary"), chosen));
	} finally {
		pending.resolve();
	}
	await turn;
	expect(usedModels.filter((call) => call.turn === toolTurn)).toEqual([
		{ turn: toolTurn, id: env.ASSISTANT_MODEL, effort: env.ASSISTANT_EFFORT },
		{ turn: toolTurn, id: env.ASSISTANT_MODEL, effort: env.ASSISTANT_EFFORT },
	]);
	await input("/new named");
	await ask(457, nextTurn, sent, "next reply");
	expect(usedModels.filter((call) => call.turn === nextTurn)).toEqual([
		{ turn: nextTurn, id: chosen, effort: undefined },
	]);
});
