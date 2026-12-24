import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Runs } from "../src/runs.ts";
import { resetFakes, spyOnGateway } from "./harness.ts";

resetFakes();
const main = () => getAgentByName(exports.Assistant, "main");
const origin = "https://agent.test";
const claude = "claude-test-summary";
const workers = "@cf/zai-org/glm-5.3";

async function choose(id: string) {
	const agent = await main();
	const reply = await agent.ownerInput("/model compaction", origin, crypto.randomUUID());
	const button = typeof reply === "object" && reply.buttons.flat().find(({ text }) => text === id);
	if (!button) {
		throw new Error(`Missing compaction choice ${id}`);
	}
	expect(await agent.menuPress(button.callback_data, origin)).toMatchObject({
		text: expect.stringContaining(`Compaction: ${id}`),
	});
}

const cases = [
	{ id: claude, mode: "automatic", message: 0 },
	{ id: workers, mode: "automatic", message: 0 },
	{ id: claude, mode: "manual", message: 700 },
	{ id: workers, mode: "manual", message: 702 },
];

it.each(cases)(
	"meters $mode compaction using $id and enforces the shared budget",
	async ({ id, message }) => {
		await abortAllDurableObjects();
		const anthropic = vi.fn(async () =>
			Response.json({ error: { message: "overloaded" } }, { status: 503 }),
		);
		spyOnGateway().mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			if (request.method === "GET" && new URL(request.url).pathname.endsWith("/v1/models")) {
				return Response.json({ data: [{ id: claude, display_name: claude }], has_more: false });
			}
			expect((await request.json<{ model: string }>()).model).toBe(claude);
			return anthropic();
		});
		vi.spyOn(env.AI, "models").mockResolvedValue([
			{
				name: workers,
				id: "text",
				description: "",
				source: 1,
				tags: [],
				properties: [],
				task: { id: "text", name: "Text Generation", description: "" },
			},
		]);
		const binding: { run(...args: Parameters<Ai["run"]>): Promise<object> } = env.AI;
		const generate = vi.spyOn(binding, "run").mockImplementation(async () =>
			Response.json({
				model: workers,
				choices: [{ message: { content: "The shipments arrived." }, finish_reason: "stop" }],
				usage: { prompt_tokens: 30, completion_tokens: 100, total_tokens: 130 },
			}),
		);
		await choose(id);
		expect(anthropic).not.toHaveBeenCalled();
		expect(generate).not.toHaveBeenCalled();

		const agent = await main();
		await runInDurableObject(agent, async (instance, { storage }) => {
			const { session, harness } = instance;
			storage.sql.exec("DELETE FROM runs");
			await harness.session().reset();
			async function seed() {
				for (let index = 0; index < 8; index++) {
					await session.appendMessage({
						id: crypto.randomUUID(),
						role: index % 2 ? "assistant" : "user",
						parts: [
							{
								type: "text",
								text: index === 7 ? "Recent messages. ".repeat(6000) : "Shipments arrived.",
							},
						],
					});
				}
			}
			await seed();
			if (message) {
				expect(await instance.ownerInput("/compact", origin, `42:${message}`)).toContain(
					"Compacted main",
				);
				expect(await session.getCompactions()).toMatchObject([
					{ summary: "The shipments arrived." },
				]);
				expect(await session.search("Shipments")).not.toHaveLength(0);
			} else {
				expect(await session.compact()).toMatchObject({ summary: "The shipments arrived." });
			}
			expect(generate).toHaveBeenCalledExactlyOnceWith(
				workers,
				expect.objectContaining({
					messages: [
						expect.objectContaining({ content: expect.stringContaining("Shipments arrived.") }),
					],
				}),
				expect.objectContaining({ returnRawResponse: true }),
			);
			expect(anthropic).toHaveBeenCalledTimes(id === claude ? 1 : 0);
			expect(
				storage.sql.exec("SELECT purpose, model, input, output FROM run_model_usage").toArray(),
			).toEqual([{ purpose: "compaction", model: workers, input: 30, output: 100 }]);

			const runs = new Runs(storage, { run: 0, day: 0 }, env.MODEL_PRICES, env.OWNER_TIME_ZONE);
			const denial = "compaction-budget-control";
			runs.start(denial, "other");
			await runs
				.meter(denial)
				.settle(0, { model: workers, input: Number(env.DAILY_TOKEN_BUDGET), cached: 0, output: 0 });
			await harness.session().reset();
			await seed();
			try {
				if (message) {
					expect(await instance.ownerInput("/compact", origin, `42:${message + 1}`)).toContain(
						"token budget",
					);
					expect(await session.getCompactions()).toEqual([]);
				} else {
					expect(await session.compact()).toBeNull();
				}
				expect(generate).toHaveBeenCalledTimes(1);
				expect(anthropic).toHaveBeenCalledTimes(id === claude ? 1 : 0);
			} finally {
				storage.sql.exec("DELETE FROM runs WHERE id = ?", denial);
			}
		});
		const status = await agent.ownerInput("/status", origin, crypto.randomUUID());
		expect(status).toContain("Today's limit");
		expect(status).toContain(`compaction · ${workers}: 0.0% cache hit, $0.0013`);
	},
);
