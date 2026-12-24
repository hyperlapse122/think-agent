import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Assistant } from "../src/assistant.ts";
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
