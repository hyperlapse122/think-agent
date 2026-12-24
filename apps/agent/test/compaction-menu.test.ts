import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Assistant } from "../src/assistant.ts";
import { Delegate } from "../src/delegate.ts";
import type { ModelSelection } from "../src/model-settings.ts";
import type { AuxiliaryPurpose, Meter } from "../src/runs.ts";
import type { Reply } from "../src/telegram.ts";
import { ask, deliver, fakeTelegram, model, resetFakes, spyOnGateway, update } from "./harness.ts";
const usedModels = vi.hoisted(() => new Array<{ turn?: string; id?: string; effort: unknown }>());
const generated = vi.hoisted(() => new Array<{ purpose?: string; id?: string; effort: unknown }>());
vi.mock("../src/model.ts", async () => {
	const { createModel } = await import("./harness.ts");
	return {
		createModel: (
			env: Env,
			meter: Meter,
			selection?: ModelSelection,
			purpose?: AuxiliaryPurpose,
		) => {
			const fake = createModel(env, meter, selection, purpose);
			return {
				...fake,
				doGenerate(options: Parameters<typeof fake.doGenerate>[0]) {
					generated.push({
						purpose,
						id: selection?.primary,
						effort: options.providerOptions?.anthropic?.effort,
					});
					return fake.doGenerate(options);
				},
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

function claude(id: string, display_name: string, effort: object) {
	return { id, display_name, capabilities: { effort } };
}

it("saves a compaction override for the owner and rejects stale or forged changes", async () => {
	const sent = fakeTelegram();
	const summaryId = "claude-compaction-test";
	const gateway = spyOnGateway().mockImplementation(async (url, options) => {
		expect(String(url)).toContain("/anthropic/v1/models");
		expect(options?.method).toBe("GET");
		return Response.json({
			data: [claude(summaryId, "Summary Claude", { supported: false })],
			has_more: false,
		});
	});
	vi.spyOn(env.AI, "models").mockResolvedValue([]);
	const open = () => input("/model compaction");
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining("Compaction: Follow the conversation model"),
	});
	const first = button(await open(), "Summary Claude");
	const stale = button(await open(), "Summary Claude");
	await deliver({
		callback_query: {
			id: "compaction-select",
			from: { id: 43 },
			message: update(9, "x", 43).message,
			data: first,
		},
	});
	expect(sent).toHaveLength(0);
	await input(`/model set compaction ${summaryId} primary`);
	const [saved, rejected] = await Promise.all([press(first), press(stale)]);
	expect([saved, rejected]).toContainEqual(
		expect.objectContaining({
			text: expect.stringContaining(`Compaction: ${summaryId}`),
		}),
	);
	expect([saved, rejected]).toContainEqual(
		expect.objectContaining({
			text: expect.stringContaining("The compaction setting has changed"),
		}),
	);
	expect((await (await main()).resolveModels()).primary).toBe(env.ASSISTANT_MODEL);

	await abortAllDurableObjects();
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining(`Compaction: ${summaryId}`),
	});
	const removed = button(await open(), "Summary Claude");
	gateway.mockRejectedValue(new Error("Catalog unavailable"));
	await abortAllDurableObjects();
	expect(await press(removed)).toMatchObject({
		text: expect.stringContaining("That compaction model is unavailable"),
	});
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining(`Compaction: ${summaryId} (unavailable`),
	});
	expect(await press(button(await open(), "Follow the conversation model"))).toMatchObject({
		text: expect.stringContaining("Compaction: Follow the conversation model"),
	});
	expect(model.prompts).toHaveLength(0);
	expect(model.background).toHaveLength(0);
	await abortAllDurableObjects();
});

it("keeps the active turn's compaction model and applies the new choice in a named conversation", async () => {
	await abortAllDurableObjects();
	const sent = fakeTelegram();
	const first = "claude-summary-first";
	const next = "@cf/test/text-summarizer";
	generated.length = 0;
	usedModels.length = 0;
	spyOnGateway().mockImplementation(async () =>
		Response.json({
			data: [claude(first, first, { supported: true, high: { supported: true } })],
			has_more: false,
		}),
	);
	vi.spyOn(env.AI, "models").mockResolvedValue([
		{
			name: next,
			task: { id: "1", name: "Text Generation", description: "" },
			id: "1",
			description: "",
			source: 1,
			tags: [],
			properties: [],
		},
	]);
	await input("/resume main");
	const mainStub = await main();
	await runInDurableObject(mainStub, async ({ session, harness }) => {
		await harness.session().reset();
		for (let index = 0; index < 7; index++) {
			await session.appendMessage({
				id: `summary-history-${index}`,
				role: index % 2 ? "assistant" : "user",
				parts: [
					{ type: "text", text: index === 6 ? "Recent details. ".repeat(6000) : "Past details." },
				],
			});
		}
	});
	await press(button(await input("/model compaction"), first));
	const replacement = button(await input("/model compaction"), next);
	const question = "Keep using the model selected when this turn started";
	const beforeStep = Assistant.prototype.beforeStep;
	const compact = vi.spyOn(Assistant.prototype, "beforeStep").mockImplementation(async function (
		this: Assistant,
		step,
	) {
		if (JSON.stringify(step.messages).includes(question)) {
			expect(await this.menuPress(replacement, "https://agent.test")).toMatchObject({
				text: expect.stringContaining(`Compaction: ${next}`),
			});
			expect(await this.session.compact()).not.toBeNull();
		}
		return beforeStep.call(this, step);
	});
	model.answer = "active reply";
	try {
		await ask(460, question, sent, model.answer);
	} finally {
		compact.mockRestore();
	}
	expect(generated).toEqual([{ purpose: "compaction", id: first, effort: undefined }]);
	expect(usedModels.find(({ turn }) => turn === question)).toMatchObject({
		id: env.ASSISTANT_MODEL,
		effort: env.ASSISTANT_EFFORT,
	});

	await input("/new compaction-test");
	for (let index = 0; index < 4; index++) {
		model.answer = `named reply ${index}`;
		await ask(
			461 + index,
			index === 3 ? "Named history. ".repeat(20_000) : `Named question ${index}`,
			sent,
			model.answer,
		);
	}
	await vi.waitFor(() =>
		expect(generated).toContainEqual({ purpose: "compaction", id: next, effort: undefined }),
	);
	const reset = button(await input("/model"), "Restore deployment defaults");
	const obsolete = button(await input("/model compaction"), first);
	await press(reset);
	expect(await press(obsolete)).toMatchObject({
		text: expect.stringContaining("The compaction setting has changed"),
	});
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining("Compaction: Follow the conversation model"),
	});
});

const start = (task: string) => ({
	toolName: "delegate",
	input: { request: { operation: "start", goal: "Research the fixture", tasks: [task] } },
});
const combines = (task: string) => `Combined ${task}`;

it.each(["delegation", "monitor"] as const)(
	"shows, stores and clears the owner’s tool-compatible %s choice",
	async (purpose) => {
		const label = purpose === "monitor" ? "Monitor" : "Delegation";
		const modelLabel = (value: string) => ({ text: expect.stringContaining(`${label}: ${value}`) });
		await abortAllDurableObjects();
		const sent = fakeTelegram();
		const delegate = "@cf/test/delegation-tool-model";
		const text = "@cf/test/delegation-text-only";
		const summary = "claude-separate-summary";
		spyOnGateway().mockImplementation(async () =>
			Response.json({ data: [claude(summary, summary, { supported: false })], has_more: false }),
		);
		const workers = vi.spyOn(env.AI, "models").mockResolvedValue(
			[delegate, text].map((name) => ({
				name,
				task: { id: "1", name: "Text Generation", description: "" },
				id: name,
				description: "",
				source: 1,
				tags: [],
				properties: [{ property_id: "function_calling", value: String(name === delegate) }],
			})),
		);
		const menu = () => input(`/model ${purpose}`);
		expect(await input("/model")).toMatchObject(modelLabel("Follow the conversation model"));
		await press(button(await input("/model compaction"), summary));
		const page = await menu();
		expect(page).toMatchObject({ text: expect.stringContaining("tool calling") });
		expect(JSON.stringify(page)).not.toContain(text);
		const first = button(page, delegate);
		const second = button(await menu(), summary);
		await deliver({
			callback_query: {
				id: `${purpose}-select`,
				from: { id: 43 },
				message: update(10, "x", 43).message,
				data: first,
			},
		});
		expect(sent).toHaveLength(0);
		expect(await input(`/model set ${purpose} ${delegate} fallback`)).toMatchObject(
			modelLabel("Follow the conversation model"),
		);
		const results = await Promise.all([press(first), press(second)]);
		expect(
			results.filter(
				(result) =>
					typeof result === "object" && result.text.includes(`The ${purpose} setting has changed`),
			),
		).toHaveLength(1);
		await press(button(await menu(), delegate));
		await abortAllDurableObjects();
		expect(await input("/model")).toMatchObject(modelLabel(delegate));
		expect(await input("/model")).toMatchObject({
			text: expect.stringContaining(`Compaction: ${summary}`),
		});
		expect((await (await main()).resolveModels()).primary).toBe(env.ASSISTANT_MODEL);

		const obsolete = button(await menu(), delegate);
		workers.mockRejectedValue(new Error("Workers catalog unavailable"));
		await abortAllDurableObjects();
		expect(await press(obsolete)).toMatchObject({
			text: expect.stringContaining(`That ${purpose} model is unavailable`),
		});
		expect(await input("/model")).toMatchObject(
			modelLabel(`${delegate} (unavailable, using the conversation model)`),
		);
		await press(button(await menu(), "Follow the conversation model"));
		expect(await input("/model")).toMatchObject(modelLabel("Follow the conversation model"));

		const stale = button(await menu(), summary);
		await press(button(await input("/model"), "Restore deployment defaults"));
		expect(await press(stale)).toMatchObject({
			text: expect.stringContaining(`The ${purpose} setting has changed`),
		});
		expect(await input("/model")).toMatchObject(modelLabel("Follow the conversation model"));
	},
);

it("uses the saved task model after settings change and a restart, then follows the conversation for new work", async () => {
	await abortAllDurableObjects();
	const sent = fakeTelegram();
	usedModels.length = 0;
	const dedicated = "claude-delegation-test";
	spyOnGateway().mockImplementation(async () =>
		Response.json({ data: [claude(dedicated, dedicated, { supported: false })], has_more: false }),
	);
	vi.spyOn(env.AI, "models").mockResolvedValue([]);
	const beforeTurn = Delegate.prototype.beforeTurn;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const paused = vi.spyOn(Delegate.prototype, "beforeTurn").mockImplementation(async function (
		this: Delegate,
	) {
		entered.resolve();
		await release.promise;
		return beforeTurn.call(this);
	});
	const mainTask = "Task with dedicated model";
	const namedTask = "Task with conversation model";
	model.respond = (prompt) => {
		if (prompt.includes("You do one task")) {
			return "Child result.";
		}
		if (prompt.includes("The delegated work")) {
			const latest = prompt.split("The delegated work").at(-1);
			return combines(latest?.includes(namedTask) ? namedTask : mainTask);
		}
		return undefined;
	};
	try {
		await input("/resume main");
		await press(button(await input("/model delegation"), dedicated));
		model.toolCalls.push(start(mainTask));
		await ask(470, "Start work from main", sent);
		await vi.waitFor(() => expect(paused).toHaveBeenCalled());
		await entered.promise;
		await press(button(await input("/model delegation"), "Follow the conversation model"));
		await abortAllDurableObjects();
		paused.mockRestore();
		await runInDurableObject(await main(), () => {});
		await vi.waitFor(() => expect(sent.join()).toContain(combines(mainTask)), { timeout: 20_000 });
		expect(usedModels.find(({ turn }) => turn?.endsWith(mainTask))).toMatchObject({
			id: dedicated,
			effort: undefined,
		});
		await input("/new delegation-override-test");
		model.toolCalls.push(start(namedTask));
		await ask(471, "Start work from a named conversation", sent);
		await vi.waitFor(() => expect(sent.join()).toContain(combines(namedTask)), { timeout: 10_000 });
		expect(usedModels.find(({ turn }) => turn?.endsWith(namedTask))).toMatchObject({
			id: env.ASSISTANT_MODEL,
			effort: env.ASSISTANT_EFFORT,
		});
	} finally {
		release.resolve();
		paused.mockRestore();
	}
}, 45_000);
