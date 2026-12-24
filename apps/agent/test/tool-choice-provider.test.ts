import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	choiceModel,
	createReleaseLedger,
	maxOutput,
	releaseProvider,
} from "./tool-choice-provider.ts";

const modelRequest = {
	model: choiceModel,
	messages: [{ role: "user", content: "When does the museum open?" }],
	system: [{ type: "text", text: "Answer clearly." }],
	tools: [
		{
			name: "web_fetch",
			input_schema: { type: "object", properties: { url: { type: "string" } } },
		},
	],
	output_config: { effort: "low" },
	cache_control: { type: "ephemeral" },
	stream: true,
	max_tokens: maxOutput,
};

const request = (body = modelRequest) =>
	new Request("https://workers-binding.ai/ai-gateway/gateways/local/anthropic/v1/messages", {
		method: "POST",
		body: JSON.stringify(body),
	});

afterEach(() => vi.unstubAllGlobals());

const maxInput = 11_600;
const memoryWorstCase = 37_620_000;
const worstCase = 34_120_000;
const spend = (response: Response) =>
	JSON.parse(response.headers.get("x-choice-spend") ?? "null") as unknown;
const inputUsage = {
	input_tokens: 10,
	cache_creation_input_tokens: 20,
	cache_read_input_tokens: 30,
};
const streamStart = { type: "message_start", message: { model: choiceModel, usage: inputUsage } };
const streamDelta = {
	type: "message_delta",
	delta: { stop_reason: "end_turn" },
	usage: { output_tokens: 40 },
};
const streamStop = { type: "message_stop" };
const sse = (...events: Array<object>) =>
	new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

it("charges a shared ledger at the exact limit and releases only reconciled spend", async () => {
	const generate = vi.fn(() => sse(streamStart, streamDelta, streamStop));
	vi.stubGlobal("fetch", async (url: string) =>
		url.endsWith("/count_tokens") ? Response.json({ input_tokens: 60 }) : generate(),
	);
	const actual = 476_000;
	const ledger = createReleaseLedger(worstCase + actual);
	const first = releaseProvider("fixture-only", ledger);
	const second = releaseProvider("fixture-only", ledger);
	for (const [handle, committed] of [
		[first, actual],
		[second, 2 * actual],
	] as const) {
		const response = await handle(request());
		expect(response.ok).toBe(true);
		expect(spend(response)).toEqual({
			reserved: worstCase,
			actual,
			committed,
		});
		await response.body?.cancel();
	}
	expect((await second(request())).status).toBe(413);
	expect(generate).toHaveBeenCalledTimes(2);
});

it("blocks a reservation one nanodollar above the remaining budget", async () => {
	const outbound = vi.fn(async () => Response.json({ input_tokens: maxInput }));
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only", createReleaseLedger(worstCase - 1));
	expect((await handle(request())).status).toBe(413);
	expect(outbound).not.toHaveBeenCalled();
});

it("can reuse a reservation after preflight rejects the input", async () => {
	const outbound = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ input_tokens: maxInput + 1 }))
		.mockResolvedValueOnce(Response.json({ input_tokens: maxInput }))
		.mockResolvedValueOnce(new Response(null));
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only", createReleaseLedger(worstCase));
	const rejected = await handle(request());
	expect(rejected.status).toBe(413);
	expect(spend(rejected)).toBeNull();
	expect(spend(await handle(request()))).toEqual({
		reserved: worstCase,
		actual: null,
		committed: worstCase,
	});
	expect(outbound).toHaveBeenCalledTimes(3);
});

it("holds a shared reservation until the upstream stream ends", async () => {
	const opened = Promise.withResolvers<void>();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			opened.promise
				.then(() => controller.close())
				.catch((error: unknown) => controller.error(error));
		},
	});
	const started = Promise.withResolvers<void>();
	const generate = vi.fn(() => {
		started.resolve();
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	});
	vi.stubGlobal("fetch", async (url: string) =>
		url.endsWith("/count_tokens") ? Response.json({ input_tokens: maxInput }) : generate(),
	);
	const ledger = createReleaseLedger();
	const first = releaseProvider("fixture-only", ledger)(request());
	await started.promise;
	try {
		expect((await releaseProvider("fixture-only", ledger)(request())).status).toBe(429);
		expect(generate).toHaveBeenCalledTimes(1);
	} finally {
		opened.resolve();
		await (await first).body?.cancel();
	}
});

it.each<[string, () => Response]>([
	[
		"missing cache counts",
		() =>
			sse(
				{ ...streamStart, message: { model: choiceModel, usage: { input_tokens: 60 } } },
				streamDelta,
				streamStop,
			),
	],
	...[
		"input_tokens",
		"cache_creation_input_tokens",
		"cache_read_input_tokens",
		"output_tokens",
	].map(
		(field) =>
			[
				"decreasing " + field,
				() =>
					sse(
						{
							...streamStart,
							message: { model: choiceModel, usage: { ...inputUsage, output_tokens: 10 } },
						},
						{ ...streamDelta, usage: { output_tokens: 40, [field]: 1 } },
						streamStop,
					),
			] as [string, () => Response],
	),
	["missing message stop", () => sse(streamStart, streamDelta)],
	[
		"upstream stream error",
		() =>
			sse(
				streamStart,
				streamDelta,
				{ type: "error", error: { message: "private-payload" } },
				streamStop,
			),
	],
	["HTTP failure", () => new Response("private-payload", { status: 429 })],
	[
		"transport failure",
		() => {
			throw new Error("private-payload");
		},
	],
])("retains a reservation on %s", async (_reason, response) => {
	const generate = vi.fn(response);
	vi.stubGlobal("fetch", async (url: string) =>
		url.endsWith("/count_tokens") ? Response.json({ input_tokens: 60 }) : generate(),
	);
	const ledger = createReleaseLedger(worstCase);
	const result = await releaseProvider("private-key", ledger)(request());
	expect(spend(result)).toEqual({ reserved: worstCase, actual: null, committed: worstCase });
	expect(JSON.stringify([...result.headers])).not.toMatch(/private-key|private-payload/);
	await result.body?.cancel();
	expect((await releaseProvider("private-key", ledger)(request())).status).toBe(413);
	expect(generate).toHaveBeenCalledTimes(1);
});

it("counts complete model input and preserves the tool schema and effort during generation", async () => {
	const outbound = vi.fn(async (url: string) =>
		url.endsWith("/count_tokens")
			? Response.json({ input_tokens: maxInput })
			: new Response(null, { headers: { "content-type": "text/event-stream" } }),
	);
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only");
	expect((await handle(request())).ok).toBe(true);

	const provider = "https://api.anthropic.com/v1/messages";
	expect(outbound).toHaveBeenNthCalledWith(
		1,
		provider + "/count_tokens",
		expect.objectContaining({
			body: JSON.stringify({
				model: modelRequest.model,
				messages: modelRequest.messages,
				tools: modelRequest.tools,
				system: modelRequest.system,
			}),
			redirect: "error",
		}),
	);
	expect(outbound).toHaveBeenNthCalledWith(
		2,
		provider,
		expect.objectContaining({
			body: expect.stringContaining('"output_config":{"effort":"low"}'),
			redirect: "error",
		}),
	);
});

it("refuses an over-budget input before starting generation and caps provider calls", async () => {
	const outbound = vi.fn(async () => Response.json({ input_tokens: maxInput + 1 }));
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only");
	for (let i = 0; i < 6; i++) {
		expect((await handle(request())).status).toBe(413);
	}
	expect((await handle(request())).status).toBe(400);
	expect(outbound).toHaveBeenCalledTimes(6);
});

it("refuses a missing credential or oversized generation before contacting the provider", async () => {
	const outbound = vi.fn();
	vi.stubGlobal("fetch", outbound);
	expect((await releaseProvider(undefined)(request())).status).toBe(503);
	expect(
		(await releaseProvider("fixture-only")(request({ ...modelRequest, max_tokens: maxOutput + 1 })))
			.status,
	).toBe(502);
	expect(outbound).not.toHaveBeenCalled();
});

it.each([
	{ stage: "count", count: 401, generation: 200, http: "401", counted: null },
	{ stage: "budget", count: 200, generation: 200, http: "200", counted: String(maxInput + 1) },
	{ stage: "generation", count: 200, generation: 429, http: "429", counted: String(maxInput) },
])(
	"reports only safe diagnostics for a $stage failure",
	async ({ stage, count, generation, http, counted }) => {
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/count_tokens")
				? Response.json({ input_tokens: Number(counted), error: "private" }, { status: count })
				: new Response("private", { status: generation }),
		);
		const response = await releaseProvider("fixture-only")(request());
		expect(response.ok).toBe(false);
		expect(response.headers.get("x-choice-stage")).toBe(stage);
		expect(response.headers.get("x-choice-http")).toBe(http);
		expect(response.headers.get("x-choice-counted")).toBe(counted);
		expect(await response.text()).toBe("");
	},
);

it("admits the release page and control counts with room for the tool result", async () => {
	const counts = [10_721, 11_600, 10_715, 10_721, 11_600, 10_715];
	const outbound = vi.fn(async (url: string) =>
		url.endsWith("/count_tokens")
			? Response.json({ input_tokens: counts.shift() })
			: new Response(null),
	);
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only");
	for (let i = 0; i < 6; i++) {
		const response = await handle(request({ ...modelRequest, max_tokens: 512 }));
		expect(response.status).toBe(200);
		expect(spend(response)).toEqual({
			reserved: worstCase,
			actual: null,
			committed: worstCase * (i + 1),
		});
	}
	expect(outbound).toHaveBeenCalledTimes(12);
	expect((await handle(request())).status).toBe(400);
});

it("blocks hour-long cache writes even inside prompt blocks", async () => {
	const outbound = vi.fn();
	vi.stubGlobal("fetch", outbound);
	const system = [{ ...modelRequest.system[0], cache_control: { type: "ephemeral", ttl: "1h" } }];
	const response = await releaseProvider("fixture-only")(request({ ...modelRequest, system }));
	expect(response.headers.get("x-choice-stage")).toBe("request");
	expect(outbound).not.toHaveBeenCalled();
});

it("forwards decoded SSE without the upstream compression or framing", async () => {
	const event = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({ input_tokens: 120 }))
			.mockResolvedValueOnce(
				new Response(event, {
					headers: {
						"content-type": "text/event-stream",
						"content-encoding": "br",
						"content-length": "32",
					},
				}),
			),
	);

	const response = await releaseProvider("fixture-only")(request());
	expect(response.headers.get("content-type")).toBe("text/event-stream");
	expect(response.headers.has("content-encoding")).toBe(false);
	expect(response.headers.has("content-length")).toBe(false);
	expect(await response.text()).toBe(event);
});

it("keeps recall behind tool choice on the same release ceiling", async () => {
	const generate = vi.fn(() => new Response(null));
	const count = vi.fn(() => Response.json({ input_tokens: maxInput }));
	vi.stubGlobal("fetch", async (url: string) =>
		url.endsWith("/count_tokens") ? count() : generate(),
	);
	const ledger = createReleaseLedger();
	const toolChoice = releaseProvider("fixture-only", ledger);
	const recall = releaseProvider("fixture-only", ledger, "memory");

	for (let i = 0; i < 6; i++) {
		expect((await toolChoice(request())).ok).toBe(true);
	}
	expect((await toolChoice(request())).status).toBe(400);
	const rejected = await recall(request());
	expect(rejected.headers.get("x-choice-stage")).toBe("budget");
	expect(rejected.status).toBe(413);
	expect(count).toHaveBeenCalledTimes(6);
	expect(generate).toHaveBeenCalledTimes(6);
});

it("allows at most two recall generations after reconciled tool spend", async () => {
	const generate = vi.fn(() => sse(streamStart, streamDelta, streamStop));
	vi.stubGlobal("fetch", async (url: string) =>
		url.endsWith("/count_tokens") ? Response.json({ input_tokens: 60 }) : generate(),
	);
	const ledger = createReleaseLedger();
	const toolChoice = releaseProvider("fixture-only", ledger);
	const recall = releaseProvider("fixture-only", ledger, "memory");
	const actual = 476_000;

	for (let i = 0; i < 8; i++) {
		const turn = i < 6 ? toolChoice : recall;
		const response = await turn(request());
		expect(response.ok).toBe(true);
		expect(spend(response)).toEqual({
			reserved: i < 6 ? worstCase : memoryWorstCase,
			actual,
			committed: actual * (i + 1),
		});
		await response.body?.cancel();
	}
	expect((await recall(request())).status).toBe(400);
	expect(generate).toHaveBeenCalledTimes(8);
});

it.each([12_823, 12_701, 13_000])(
	"prices %i memory tokens at the full cache-write rate",
	async (counted) => {
		const usage = {
			input_tokens: 0,
			cache_creation_input_tokens: counted,
			cache_read_input_tokens: 0,
		};
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/count_tokens")
				? Response.json({ input_tokens: counted })
				: sse(
						{ ...streamStart, message: { model: choiceModel, usage } },
						{ ...streamDelta, usage: { output_tokens: 512 } },
						streamStop,
					),
		);
		const recall = releaseProvider("fixture-only", createReleaseLedger(), "memory");
		const response = await recall(request());
		expect(response.headers.get("x-choice-counted")).toBe(String(counted));
		expect(response.status).toBe(200);
		const actual = counted * 2500 + 5_120_000;
		expect(spend(response)).toEqual({ reserved: memoryWorstCase, actual, committed: actual });
		await response.body?.cancel();
	},
);

it("rejects 13,001 tokens and retains the full memory reservation at 13,000 with unknown usage", async () => {
	const outbound = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ input_tokens: 13_001 }))
		.mockResolvedValueOnce(Response.json({ input_tokens: 13_000 }))
		.mockResolvedValueOnce(sse(streamStart, streamDelta));
	vi.stubGlobal("fetch", outbound);
	const ledger = createReleaseLedger(memoryWorstCase);
	const recall = releaseProvider("fixture-only", ledger, "memory");
	const rejected = await recall(request());
	expect(rejected.status).toBe(413);
	expect(spend(rejected)).toBeNull();
	const response = await recall(request());
	expect(response.status).toBe(200);
	expect(spend(response)).toEqual({
		reserved: memoryWorstCase,
		actual: null,
		committed: memoryWorstCase,
	});
	await response.body?.cancel();
	expect((await releaseProvider("fixture-only", ledger)(request())).status).toBe(413);
	expect(outbound).toHaveBeenCalledTimes(3);
});

it.each([0, -1])(
	"checks the memory reservation after tool spend with %i nanodollars left over",
	async (margin) => {
		const outbound = vi.fn(async (url: string) =>
			url.endsWith("/count_tokens")
				? Response.json({ input_tokens: 60 })
				: sse(streamStart, streamDelta, streamStop),
		);
		vi.stubGlobal("fetch", outbound);
		const actual = 476_000;
		const ledger = createReleaseLedger(actual + memoryWorstCase + margin);
		const tool = await releaseProvider("fixture-only", ledger)(request());
		expect(tool.status).toBe(200);
		await tool.body?.cancel();
		const response = await releaseProvider("fixture-only", ledger, "memory")(request());
		expect(response.status).toBe(margin === 0 ? 200 : 413);
		expect(outbound).toHaveBeenCalledTimes(margin === 0 ? 4 : 2);
		await response.body?.cancel();
	},
);

it.each([
	{ cache: "warm", stop: 18 },
	{ cache: "cold throughout", stop: 7 },
	{ cache: "cold during delegation", stop: 17 },
])(
	"replays the nine scenarios with a $cache cache under the same ledger",
	async ({ cache, stop }) => {
		const steps = [
			["toolChoice", 10_721, 0, 8500, 64],
			["toolChoice", 11_140, 8500, 0, 20],
			["toolChoice", 10_715, 8500, 0, 20],
			["toolChoice", 10_721, 8500, 0, 64],
			["toolChoice", 11_140, 8500, 0, 20],
			["toolChoice", 10_715, 8500, 0, 20],
			["skill", 10_825, 8500, 0, 46],
			["skill", 11_148, 8500, 0, 20],
			["memory", 12_823, 0, 9500, 20],
			["memory", 12_701, 9500, 0, 8],
			["correction", 13_000, 9500, 0, 176],
			["correction", 13_600, 9500, 0, 16],
			["correction", 13_000, 9500, 0, 32],
			["delegation", 10_900, 8500, 0, 128],
			["delegation", 11_100, 8500, 0, 16],
			["delegation", 1200, 0, 1200, 48],
			["delegation", 1450, 0, 0, 24],
			["delegation", 11_300, 8500, 0, 24],
		] as const;
		let index = 0;
		const hit = (profile: string) =>
			cache === "warm" || (cache === "cold during delegation" && profile !== "delegation");
		const generate = vi.fn(() => {
			const [profile, input, read, write, output] = steps[index];
			const usage = {
				input_tokens: input - read - write,
				cache_read_input_tokens: hit(profile) ? read : 0,
				cache_creation_input_tokens: write + (hit(profile) ? 0 : read),
			};
			return sse(
				{ ...streamStart, message: { model: choiceModel, usage } },
				{ ...streamDelta, usage: { output_tokens: output } },
				streamStop,
			);
		});
		const count = vi.fn(() => Response.json({ input_tokens: steps[index][1] }));
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/count_tokens") ? count() : generate(),
		);
		const ledger = createReleaseLedger();
		const handles = {
			toolChoice: releaseProvider("fixture-only", ledger),
			skill: releaseProvider("fixture-only", ledger, "skill"),
			memory: releaseProvider("fixture-only", ledger, "memory"),
			correction: releaseProvider("fixture-only", ledger, "correction"),
			delegation: releaseProvider("fixture-only", ledger, "delegation"),
		};
		let committed = 0;
		const reserves = [
			worstCase,
			worstCase,
			worstCase,
			worstCase,
			worstCase,
			worstCase,
			29_960_000,
			29_960_000,
			memoryWorstCase,
			memoryWorstCase,
			34_260_000,
			34_160_000,
			32_820_000,
			31_560_000,
			31_560_000,
			6_280_000,
			6_280_000,
			31_560_000,
		];
		for (const [profile, input, read, write, output] of steps) {
			const body =
				index === 15 || index === 16
					? {
							...modelRequest,
							tools: [...modelRequest.tools, { ...modelRequest.tools[0], name: "web_search" }],
						}
					: modelRequest;
			const response = await handles[profile](request(body));
			const reserved = reserves[index];
			if (index === stop) {
				expect(response.status).toBe(413);
				expect(response.headers.get("x-choice-stage")).toBe("budget");
				break;
			}
			expect(response.status).toBe(200);
			expect(committed + reserved).toBeLessThanOrEqual(210_000_000);
			const actual =
				(input - read - write) * 2000 +
				(write + (hit(profile) ? 0 : read)) * 2500 +
				(hit(profile) ? read * 200 : 0) +
				output * 10_000;
			committed += actual;
			expect(spend(response)).toEqual({ reserved, actual, committed });
			await response.body?.cancel();
			index++;
		}
		expect(generate).toHaveBeenCalledTimes(stop);
		expect(count).toHaveBeenCalledTimes(generate.mock.calls.length);
	},
);

it("keeps the same tool breakpoint across correction turns with different context", async () => {
	const tools = [...modelRequest.tools, { ...modelRequest.tools[0], name: "skills" }];
	const outbound = vi.fn(async (url: string, _init: { body: string }) =>
		url.endsWith("/count_tokens")
			? Response.json({ input_tokens: 13_000 })
			: sse(streamStart, streamDelta, streamStop),
	);
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only", createReleaseLedger(), "correction");
	for (const [index, max_tokens] of [176, 16, 32].entries()) {
		const system = [
			{ type: "text", text: `Context ${index}`, cache_control: { type: "ephemeral" } },
		];
		const response = await handle(request({ ...modelRequest, system, tools }));
		expect(response.ok).toBe(true);
		await response.body?.cancel();
		expect(JSON.parse(outbound.mock.calls[2 * index][1].body)).not.toHaveProperty("cache_control");
		expect(JSON.parse(outbound.mock.calls[2 * index + 1][1].body)).toEqual({
			...modelRequest,
			cache_control: undefined,
			system: [{ type: "text", text: `Context ${index}` }],
			tools: [tools[0], { ...tools[1], cache_control: { type: "ephemeral" } }],
			max_tokens,
			service_tier: "standard_only",
		});
	}
});

it("rejects a delegate child over its preflight input limit without generating", async () => {
	const tools = [...modelRequest.tools, { ...modelRequest.tools[0], name: "web_search" }];
	const outbound = vi.fn().mockResolvedValueOnce(Response.json({ input_tokens: 2001 }));
	vi.stubGlobal("fetch", outbound);
	const handle = releaseProvider("fixture-only", createReleaseLedger(), "delegation");
	const response = await handle(request({ ...modelRequest, tools }));
	expect(response.status).toBe(413);
	expect(response.headers.get("x-choice-stage")).toBe("budget");
	expect(outbound).toHaveBeenCalledTimes(1);
});

it.each([13_516, 13_601])(
	"checks the correction follow-up at %i tokens before generation",
	async (counted) => {
		const ledger = createReleaseLedger();
		const prior = ledger.reserve("memory", maxOutput);
		if (typeof prior !== "function") {
			throw new Error(prior);
		}
		prior(128_545_700);
		const outbound = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ input_tokens: 12_861 }))
			.mockResolvedValueOnce(
				sse(
					{
						...streamStart,
						message: {
							model: choiceModel,
							usage: {
								input_tokens: 12_861,
								cache_creation_input_tokens: 0,
								cache_read_input_tokens: 0,
							},
						},
					},
					{ ...streamDelta, usage: { output_tokens: 55 } },
					streamStop,
				),
			)
			.mockResolvedValueOnce(Response.json({ input_tokens: counted }))
			.mockResolvedValueOnce(sse(streamStart, streamDelta));
		vi.stubGlobal("fetch", outbound);
		const correct = releaseProvider("fixture-only", ledger, "correction");
		const first = await correct(request());
		expect(spend(first)).toMatchObject({ committed: 154_817_700 });
		await first.body?.cancel();
		const followUp = await correct(request());
		expect(followUp.status).toBe(counted === 13_516 ? 200 : 413);
		expect(spend(followUp)).toEqual(
			counted === 13_516 ? { reserved: 34_160_000, actual: null, committed: 188_977_700 } : null,
		);
		expect(outbound).toHaveBeenCalledTimes(counted === 13_516 ? 4 : 3);
		await followUp.body?.cancel();
	},
);
