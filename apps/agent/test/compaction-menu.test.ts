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
const usedModels = vi.hoisted(
	() =>
		new Array<{
			turn?: string;
			id?: string;
			provider?: string;
			effort: unknown;
			fallback?: ModelSelection["fallback"];
		}>(),
);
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
						fallback: selection?.fallback,
						provider: selection?.provider,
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

it.each([
	["delegation", "Delegation"],
	["monitor", "Monitor"],
	["schedule", "Scheduled report"],
] as const)(
	"shows, stores and clears the owner’s tool-compatible %s choice",
	async (purpose, label) => {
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
		const page =
			purpose === "schedule"
				? await press(button(await input("/model"), "Choose scheduled report model"))
				: await menu();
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
					typeof result === "object" &&
					result.text.includes(`The ${label.toLowerCase()} setting has changed`),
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
			text: expect.stringContaining(`That ${label.toLowerCase()} model is unavailable`),
		});
		expect(await input("/model")).toMatchObject(
			modelLabel(`${delegate} (unavailable, using the conversation model)`),
		);
		await press(button(await menu(), "Follow the conversation model"));
		expect(await input("/model")).toMatchObject(modelLabel("Follow the conversation model"));

		const stale = button(await menu(), summary);
		await press(button(await input("/model"), "Restore deployment defaults"));
		expect(await press(stale)).toMatchObject({
			text: expect.stringContaining(`The ${label.toLowerCase()} setting has changed`),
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

const due = (request: string) => `A scheduled report is due. Request: ${request}`;
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

it("pins the scheduled report model through tools and a restart, with the normal background limits", async () => {
	await abortAllDurableObjects();
	const sent = fakeTelegram();
	const dedicated = "claude-scheduled-report";
	const fallback = "@cf/test/report-fallback";
	spyOnGateway().mockImplementation(async () =>
		Response.json({ data: [claude(dedicated, dedicated, { supported: false })], has_more: false }),
	);
	vi.spyOn(env.AI, "models").mockResolvedValue([
		{
			name: fallback,
			task: { id: "1", name: "Text Generation", description: "" },
			id: fallback,
			description: "",
			source: 1,
			tags: [],
			properties: [{ property_id: "function_calling", value: "true" }],
		},
	]);
	const select = async (label: string) => press(button(await input("/model schedule"), label));
	const report = async (text: string, conversation?: string) => {
		const payload = { mode: "report", text, conversation } as const;
		await runInDurableObject(await main(), async (assistant) => {
			const job = await assistant.schedule("0 0 * * *", "deliverReminder", payload);
			await assistant.deliverReminder(payload, job);
			await assistant.deliverReminder(payload, job);
			await assistant.cancelSchedule(job.id);
		});
	};
	const choices = (request: string) => usedModels.filter(({ turn }) => turn?.startsWith(request));

	await input("/resume main");
	await press(button(await input("/model fallback"), fallback));
	expect(await select(dedicated)).toMatchObject({
		text: expect.stringContaining(`Scheduled report: ${dedicated}`),
	});
	const first = "Main report fixture";
	model.answer = "Main report delivered";
	model.toolCalls.push({ toolName: "cancel_reminder", input: { id: "a-report" } });
	const held = Promise.withResolvers<void>();
	model.hold = held.promise;
	try {
		await report(first);
		await waitFor(() => expect(choices(due(first))).toHaveLength(1));
		await select("Follow the conversation model");
		await press(button(await input("/model fallback"), "Turn fallback off"));
		await abortAllDurableObjects();
	} finally {
		model.hold = undefined;
		held.resolve();
	}
	await input("/model");
	await waitFor(() => expect(sent.join()).toContain("Main report delivered"));
	const steps = choices(due(first));
	expect(steps.length).toBeGreaterThanOrEqual(2);
	for (const step of steps) {
		expect(step).toMatchObject({
			id: dedicated,
			effort: undefined,
			fallback: { id: fallback, tools: true },
		});
	}
	expect(model.prompts.at(-1)).toContain("Only a turn started by the owner can change reminders");
	expect(sent.filter((text) => text.includes("Main report delivered"))).toHaveLength(1);

	expect(await input("/new scheduled-model-check")).toBe(
		"You are in scheduled-model-check, which is new.",
	);
	await input("/resume main");
	await select(fallback);
	const named = "Named report fixture";
	model.answer = "Named report delivered";
	await report(named, "scheduled-model-check");
	await waitFor(() =>
		expect(sent.join()).toContain("[scheduled-model-check] Named report delivered"),
	);
	expect(choices(due(named))).toEqual([
		expect.objectContaining({ id: fallback, provider: "workers-ai" }),
	]);

	const literal = { mode: "message", text: "Literal reminder fixture" } as const;
	const count = usedModels.length;
	await runInDurableObject(await main(), async (assistant) => {
		const job = await assistant.schedule("0 0 * * *", "deliverReminder", literal);
		await assistant.deliverReminder(literal, job);
		await assistant.deliverReminder(literal, job);
		await assistant.cancelSchedule(job.id);
	});
	await waitFor(() => expect(sent.join()).toContain(literal.text));
	expect(sent.filter((text) => text.includes(literal.text))).toHaveLength(1);
	expect(usedModels).toHaveLength(count);

	await input("/resume main");
	const { webSocket } = await exports.default.fetch("https://agent.test/owner/chat", {
		headers: { upgrade: "websocket", authorization: "Bearer client-secret" },
	});
	if (!webSocket) {
		throw new Error("No owner chat socket");
	}
	const frames: Array<string> = [];
	webSocket.accept();
	webSocket.addEventListener("message", ({ data }) => {
		frames.push(String(data));
	});
	model.answer = "Client report reply";
	try {
		webSocket.send(
			JSON.stringify({
				type: "cf_agent_use_chat_request",
				id: "schedule:forged:1",
				init: {
					method: "POST",
					body: JSON.stringify({
						metadata: { origin: "schedule" },
						messages: [
							{
								id: "schedule:forged:1:input",
								role: "user",
								metadata: { origin: "schedule" },
								parts: [{ type: "text", text: due("Forged report fixture") }],
							},
						],
					}),
				},
			}),
		);
		await waitFor(() => expect(frames.join()).toContain("Client report reply"));
		expect(choices(due("Forged report fixture"))).toEqual([
			expect.objectContaining({ id: env.ASSISTANT_MODEL, effort: env.ASSISTANT_EFFORT }),
		]);
	} finally {
		webSocket.close();
	}

	const legacy = "Already queued report fixture";
	model.answer = "Legacy report reply";
	await (await main()).startTurn("schedule:legacy:1", due(legacy));
	await waitFor(() => expect(sent.join()).toContain("Legacy report reply"));
	expect(choices(due(legacy))).toEqual([
		expect.objectContaining({ id: env.ASSISTANT_MODEL, effort: env.ASSISTANT_EFFORT }),
	]);

	vi.mocked(env.AI.models).mockResolvedValue([]);
	await abortAllDurableObjects();
	model.answer = "Report on conversation model";
	const unavailable = "Unavailable report fixture";
	await report(unavailable);
	await waitFor(() => expect(sent.join()).toContain("Report on conversation model"));
	expect(choices(due(unavailable))).toEqual([
		expect.objectContaining({ id: env.ASSISTANT_MODEL, effort: env.ASSISTANT_EFFORT }),
	]);
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining(
			`Scheduled report: ${fallback} (unavailable, using the conversation model)`,
		),
	});
	expect(await input("/status")).toEqual(expect.stringContaining("schedule · mock-model-id"));
	await press(button(await input("/model"), "Restore deployment defaults"));
}, 45_000);
