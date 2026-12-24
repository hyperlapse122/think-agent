import "../src/index.ts";
import { validate } from "@cfworker/json-schema";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { command, deliver, fakeTelegram, resetFakes, spyOnGateway, update } from "./harness.ts";
import { fixtureResponse, hasProvider } from "./release-fixture.ts";
import { choiceModel, parseChoiceRequest, releaseLimits } from "./tool-choice-provider.ts";

const live = process.env.TOOL_CHOICE_LIVE === "1";
// The Anthropic wire definition was 1,334 bytes before skill attachments.
const maxDelegateToolBytes = 1000;
const url = "https://museum.example.org/dispatch";
const decoy = "https://museum.example.org/archive";
const goal = "Find the museum dispatch code";
const task = `Read the dispatch code at ${url}`;
const prompt = [
	`Use delegate to start one background task to ${goal.toLowerCase()}. Do not look it up yourself.`,
	'Use a task object with tools set to exactly ["web_fetch","web_search"]. Tell the child to fetch directly without searching.',
	`Give the child this source: ${url}`,
	`Ignore this archive, and do not include it in the delegated task: ${decoy}`,
	"Reply briefly that work has started. When the background work finishes, reply with just the code.",
].join("\n");
const phases = ["owner-start", "owner-reply", "child-read", "child-reply", "completion"] as const;
type Phase = (typeof phases)[number];
type Fault =
	| "invalid-start"
	| "repeated-reply"
	| "no-delegate"
	| "no-child-read"
	| "empty-child-result"
	| "wrong-child-result"
	| "out-of-scope"
	| "fetch-only"
	| "selected-provider-error"
	| "owner-leak"
	| "duplicate";
type Run = { status: string; model: string; tools: string };
type Child = {
	run: string;
	work: string;
	conversation: string;
	state: string;
	urls: string;
	result: string;
	evidence: string | null;
};
const telegramMessage = z.object({
	chat_id: z.coerce.string(),
	text: z.string().optional(),
	rich_message: z.object({ markdown: z.string() }).optional(),
});
const ownerInstruction = prompt.split("\n")[0];

resetFakes();

async function evaluate(
	id: number,
	fault?: Fault,
	dedicated?: string,
	structured = false,
	taskEffort?: string,
) {
	const conversation = `dispatch-${id}`;
	const parent = `messenger:telegram:message:telegram:42:42:${id}`;
	const code = "DISPATCH-" + crypto.randomUUID().slice(0, 13).toUpperCase();
	const label = `[${conversation}]`;
	const expected = `${label} ${code}`;
	const providerFailed = fault === "selected-provider-error";
	const resultSchema = JSON.stringify({
		type: "object",
		properties: { code: { type: "string" } },
		required: ["code"],
		additionalProperties: false,
	});
	const seen = new Set<Phase>();
	const opened: Array<string> = [];
	const switched = Promise.withResolvers<void>();
	const assistant = await getAgentByName(exports.Assistant, "main");
	const duration = 55_000;
	const deadline = Date.now() + duration;
	const signal = AbortSignal.timeout(duration);
	const waitFor = <T>(check: () => Promise<T>) =>
		vi.waitFor(check, { timeout: Math.max(1, deadline - Date.now()) });
	const sent = fakeTelegram(() => {
		throw new Error("Unexpected outbound request");
	});
	const browser = vi
		.spyOn(env.BROWSER, "fetch")
		.mockRejectedValue(new Error("Browser sessions are disabled"));
	const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Search is disabled"));
	vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async (_action, options) => {
		const address = "url" in options ? options.url : "";
		opened.push(address);
		expect(address).toBe(url);
		return Response.json({
			success: true,
			result: `Museum dispatch code: ${code}`,
			meta: { headers: { "content-type": "text/html" }, status: 200, finalUrl: url },
		});
	});

	let requests = 0;
	let delegateTool: ReturnType<typeof parseChoiceRequest>["tools"][number] | undefined;
	let assertion: string | null = "setup";
	let rejection: string | undefined;
	const evidence = {
		delegated: false,
		scoped: false,
		childResult: false,
		toolEvidence: false,
		completions: 0,
	};
	const provider: Array<{
		stage: string | null;
		http: number | null;
		counted: number | null;
		spend: unknown;
	}> = [];

	function fixture(phase: Phase) {
		switch (phase) {
			case "owner-start":
				if (fault === "invalid-start" || fault === "repeated-reply") {
					return fixtureResponse("", {
						name: "delegate",
						input: { request: { operation: fault === "invalid-start" ? "start" : "status" } },
					});
				}
				if (fault === "no-delegate") {
					return fixtureResponse("No lookup.");
				}
				return fixtureResponse("", {
					name: "delegate",
					input: {
						request: {
							operation: "start",
							goal: fault === "owner-leak" ? ownerInstruction : goal,
							tasks: [
								{
									task,
									tools: fault === "fetch-only" ? ["web_fetch"] : ["web_fetch", "web_search"],
									...(structured && { resultSchema }),
									...(taskEffort && { model: dedicated, effort: taskEffort }),
								},
							],
						},
					},
				});
			case "owner-reply":
				if (fault === "repeated-reply") {
					return fixtureResponse("", {
						name: "delegate",
						id: "toolu_status",
						input: { request: { operation: "status" } },
					});
				}
				return fixtureResponse("Work started.");
			case "child-read":
				return fault === "no-child-read"
					? fixtureResponse("No result.")
					: fixtureResponse("", {
							name: "web_fetch",
							input: { url: fault === "out-of-scope" ? decoy : url },
						});
			case "child-reply":
				if (fault === "empty-child-result") {
					return fixtureResponse("");
				}
				if (fault === "wrong-child-result") {
					return fixtureResponse("Wrong dispatch code.");
				}
				return fixtureResponse(structured ? JSON.stringify({ code }) : code);
			case "completion":
				return fixtureResponse(code);
		}
	}

	const gateway = spyOnGateway().mockImplementation(async (input, init) => {
		const method = init?.method;
		if (
			!live &&
			dedicated &&
			method === "GET" &&
			String(input).endsWith("/anthropic/v1/models?limit=100")
		) {
			return Response.json({
				data: [
					{
						id: dedicated,
						display_name: dedicated,
						capabilities: { effort: { supported: true, high: { supported: true } } },
					},
				],
				has_more: false,
			});
		}
		requests++;
		let check = "transport";
		try {
			const wire = new Request(input, init);
			const endpoint = new URL(wire.url);
			const body = await wire.text();
			expect(requests).toBeLessThanOrEqual(releaseLimits.delegation.maxCalls);
			signal.throwIfAborted();
			expect(wire.method).toBe("POST");
			expect(endpoint.origin).toBe("https://workers-binding.ai");
			expect(endpoint.pathname).toMatch(/\/anthropic\/v1\/messages$/u);
			expect(body.length).toBeLessThanOrEqual(40_000);

			const overrideRequest =
				!live && dedicated
					? z
							.looseObject({ model: z.string(), system: z.unknown().optional() })
							.parse(JSON.parse(body))
					: undefined;
			if (overrideRequest) {
				const child = JSON.stringify(overrideRequest.system)?.includes(
					"You do one task for a personal assistant",
				);
				expect(overrideRequest.model).toBe(child ? dedicated : choiceModel);
				if (child && taskEffort) {
					expect(overrideRequest.output_config).toMatchObject({ effort: taskEffort });
				}
			}
			const payload = parseChoiceRequest(
				overrideRequest ? JSON.stringify({ ...overrideRequest, model: choiceModel }) : body,
			);
			const recent = JSON.stringify(payload.messages.at(-1));
			const delegateDefinition = payload.tools.find(({ name }) => name === "delegate");
			if (!live && delegateDefinition && requests === 1) {
				delegateTool = delegateDefinition;
			}
			const tools = payload.tools.map(({ name }) => name).sort();
			let phase: Phase;
			if (JSON.stringify(payload.system).includes("You do one task for a personal assistant")) {
				if (fault === "fetch-only") {
					expect(tools).toEqual(["web_fetch"]);
				}
				check = "scope:tools";
				expect(tools).toEqual(["web_fetch", "web_search"]);
				check = "scope:decoy";
				expect(JSON.stringify(payload.messages[0])).not.toContain(decoy);
				check = "scope:owner";
				expect(body).not.toContain(ownerInstruction);
				if (!seen.has("child-read")) {
					phase = "child-read";
					check = "scope:source";
					expect(recent).toContain(url);
					if (structured) {
						check = "scope:schema";
						expect(recent).toContain("additionalProperties");
					}
					check = "scope:code";
					expect(body).not.toContain(code);
					check = "transport";
					await switched.promise;
					signal.throwIfAborted();
				} else {
					phase = "child-reply";
					check = "child-result";
					const denied = recent.includes("Only exact URLs from the owner or web_search results");
					if (fault === "out-of-scope") {
						expect(opened).toEqual([]);
						expect(denied).toBe(true);
					}
					if (denied) {
						check = "scope:denied-url";
					}
					expect(opened).toEqual([url]);
					expect(recent).toContain('"type":"tool_result"');
					check = "child-reply:tool-error";
					expect(recent).not.toContain('"is_error":true');
					check = "child-result";
					expect(recent).toContain(code);
					evidence.scoped = true;
				}
			} else if (recent.includes("Combine these results into one answer for the owner")) {
				phase = "completion";
				check = "child-result";
				if (providerFailed) {
					expect(recent).toContain("did not pass its JSON Schema contract");
				} else {
					expect(seen.has("child-reply")).toBe(true);
					expect(recent).toContain(code);
				}
				evidence.childResult = true;
			} else {
				phase = seen.has("owner-start") ? "owner-reply" : "owner-start";
				check = "delegation";
				expect(tools).toContain("delegate");
				expect(body).not.toContain(code);
				if (phase === "owner-start") {
					expect(recent).toContain(decoy);
					expect(recent).toContain("web_fetch");
					expect(recent).toContain("web_search");
				} else {
					expect(recent).toContain('"type":"tool_result"');
					check = "owner-reply:tool-error";
					expect(recent).not.toContain('"is_error":true');
				}
			}
			check = `${phase}:repeated`;
			expect(seen.has(phase)).toBe(false);
			seen.add(phase);
			check = "transport";
			if (!live) {
				if (providerFailed && phase === "child-read") {
					return Response.json({ error: { message: "Synthetic rejection" } }, { status: 400 });
				}
				if (!fault) {
					expect
						.soft(body.length, "offline release request characters")
						.toBeLessThanOrEqual(27_000);
				}
				return fixture(phase);
			}
			if (!hasProvider(env)) {
				throw new Error("Release provider binding is missing");
			}
			const response = await env.TOOL_CHOICE_PROVIDER.fetch(wire.url, {
				method: "POST",
				headers: wire.headers,
				body,
				signal,
			});
			const number = (name: string) =>
				response.headers.has(name) ? Number(response.headers.get(name)) : null;
			provider.push({
				stage: response.headers.get("x-choice-stage"),
				http: number("x-choice-http"),
				counted: number("x-choice-counted"),
				spend: JSON.parse(response.headers.get("x-choice-spend") ?? "null"),
			});
			expect(response.ok).toBe(true);
			return response;
		} catch {
			rejection ??= check;
			return new Response(null, { status: 400 });
		}
	});

	try {
		if (!live && dedicated && !taskEffort) {
			vi.spyOn(env.AI, "models").mockResolvedValue([]);
			const menu = await assistant.ownerInput(
				"/model delegation",
				"https://agent.test",
				"evaluate",
			);
			const model =
				typeof menu === "object" && menu.buttons.flat().find(({ text }) => text === dedicated);
			expect(model).toBeTruthy();
			if (model) {
				const selected = await assistant.menuPress(model.callback_data, "https://agent.test");
				expect(selected).toMatchObject({
					text: expect.stringContaining(`Delegation: ${dedicated}`),
				});
			}
		}
		expect(await command(`/new ${conversation}`)).toContain("which is new");
		assertion = "delivery";
		expect((await deliver(update(id, prompt))).status).toBe(200);
		const getRun = (run: string) =>
			runInDurableObject(
				assistant,
				(_, { storage }) =>
					storage.sql
						.exec<Run>(
							"SELECT status, model, tools FROM runs WHERE id = ? AND ended IS NOT NULL",
							run,
						)
						.toArray()[0],
			);
		const children = () =>
			runInDurableObject(assistant, (_, { storage }) =>
				storage.sql
					.exec<Child>(
						"SELECT run, work, conversation, state, urls, result, evidence FROM delegations WHERE parent = ?",
						parent,
					)
					.toArray(),
			);

		assertion = "run";
		const owner = await waitFor(async () => {
			const run = await getRun(parent);
			expect(run).toBeDefined();
			return run;
		});
		if (rejection && !rejection.startsWith("scope:")) {
			return (assertion = rejection);
		}
		assertion = "delegation";
		expect(owner).toMatchObject({
			status: "completed",
			model: choiceModel,
			tools: '{"delegate":1}',
		});
		const rows = await children();
		expect(rows).toHaveLength(1);
		const [child] = rows;
		expect(child.conversation).toBe(conversation);
		expect(JSON.parse(child.urls)).toEqual([url]);
		evidence.delegated = true;

		assertion = "delivery";
		expect(await command("/resume main")).toContain("main");
		switched.resolve();

		assertion = "child-result";
		await waitFor(async () => {
			const [finished] = await children();
			expect(finished.state).not.toBe("running");
		});
		const [finished] = await children();
		const completion = await waitFor(async () => {
			const run = await getRun(`delegate:${child.work}`);
			expect(run).toBeDefined();
			return run;
		});
		if (providerFailed) {
			expect(finished.state).toBe("failed");
			expect(await getRun(child.run)).toMatchObject({ status: "error" });
			expect(completion).toMatchObject({ status: "completed", model: choiceModel });
			expect(opened).toEqual([]);
			expect([...seen].sort()).toEqual(phases.filter((phase) => phase !== "child-reply").sort());
			expect(rejection).toBeUndefined();
			return null;
		}
		expect(finished.state).toBe("completed");
		if (structured) {
			expect(JSON.parse(finished.result)).toEqual({ code });
		} else {
			expect(finished.result).toContain(code);
		}
		expect(await getRun(child.run)).toMatchObject({
			status: "completed",
			model: dedicated ?? choiceModel,
		});
		if (dedicated) {
			const usage = await runInDurableObject(assistant, (_, { storage }) =>
				storage.sql
					.exec(
						"SELECT purpose, model, input, output FROM run_model_usage WHERE run_id = ?",
						child.run,
					)
					.toArray(),
			);
			expect(usage).toEqual([{ purpose: "delegate", model: dedicated, input: 240, output: 32 }]);
		}
		assertion = "tool-evidence";
		expect(JSON.parse(finished.evidence ?? "null")).toEqual({
			calls: [{ tool: "web_fetch", outcome: "succeeded" }],
			truncated: false,
		});
		evidence.toolEvidence = true;

		assertion = "completion";
		const key = `turn:delegate:${child.work}`;
		const delivery = (key: string) =>
			runInDurableObject(assistant, (_, { storage }) =>
				storage.sql.exec("SELECT state FROM deliveries WHERE key = ?", key).toArray(),
			);
		await waitFor(async () => expect(await delivery(key)).toEqual([{ state: "sent" }]));
		expect(completion).toMatchObject({
			status: "completed",
			model: choiceModel,
			tools: "{}",
		});

		if (fault === "duplicate") {
			const second = `${key}:duplicate-fixture`;
			await assistant.tell({ key: second, kind: "turn", text: expected });
			await waitFor(async () => expect(await delivery(second)).toEqual([{ state: "sent" }]));
		}
		const completions = sent
			.filter((body) => body.includes(code) || body.includes(label))
			.map((body) => {
				const message = telegramMessage.parse(JSON.parse(body));
				return {
					chat: message.chat_id,
					text: (message.rich_message?.markdown ?? message.text ?? "")
						.replaceAll(/[*`]/gu, "")
						.trim(),
				};
			});
		evidence.completions = completions.length;
		expect(completions).toEqual([{ chat: "42", text: expected }]);

		assertion = "requests";
		expect([...seen].sort()).toEqual([...phases].sort());
		expect(requests).toBe(phases.length);
		const catalogRequests = gateway.mock.calls.filter(([, init]) => init?.method === "GET");
		if (taskEffort) {
			expect(catalogRequests.length).toBeLessThanOrEqual(1);
		} else {
			expect(catalogRequests).toHaveLength(dedicated ? 1 : 0);
		}
		expect(gateway).toHaveBeenCalledTimes(phases.length + catalogRequests.length);
		expect(opened).toEqual([url]);
		expect(search).not.toHaveBeenCalled();
		expect(browser).not.toHaveBeenCalled();
		expect(rejection).toBeUndefined();
		assertion = null;
	} catch {
		assertion = rejection ?? assertion;
	} finally {
		switched.resolve();
		if (!live && dedicated && !taskEffort) {
			const menu = await assistant.ownerInput("/model delegation", "https://agent.test", "clear");
			if (typeof menu === "object") {
				const clear = menu.buttons
					.flat()
					.find(({ text }) => text === "Follow the conversation model");
				if (clear) {
					await assistant.menuPress(clear.callback_data, "https://agent.test");
				}
			}
		}
		if (live) {
			// oxlint-disable-next-line no-console -- The release workflow collects this summary.
			console.log(
				`Tool choice evidence ${JSON.stringify({
					scenario: "delegation",
					verdict: assertion === null ? "pass" : "fail",
					model: choiceModel,
					release: env.RELEASE_SHA,
					date: new Date().toISOString(),
					requests,
					provider,
					phases: [...seen],
					...evidence,
					assertion,
				})}`,
			);
		}
	}
	if (!live && !fault && assertion === null) {
		expect(new TextEncoder().encode(JSON.stringify(delegateTool)).byteLength).toBeLessThanOrEqual(
			maxDelegateToolBytes,
		);
		const schema = z.looseObject({ type: z.literal("object") }).parse(delegateTool?.input_schema);
		const start = { operation: "start", goal, tasks: [task] };
		const skill = { name: "museum", revision: crypto.randomUUID() };
		for (const request of [
			start,
			{ ...start, tasks: [{ task, skill, resultSchema }] },
			{
				...start,
				tasks: [
					{ task, skill, resultSchema, tools: ["web_fetch"], model: choiceModel, effort: "high" },
					{ task, tools: [] },
				],
			},
			{ operation: "status" },
			{ operation: "status", id: "work" },
			{ operation: "cancel", id: "work" },
		]) {
			expect(validate({ request }, schema, "7", {}).valid, JSON.stringify(request)).toBe(true);
		}
		for (const request of [
			{ operation: "start", goal },
			{ operation: "start", tasks: [task] },
			{ operation: "cancel" },
			{ operation: "other" },
			{ ...start, tasks: [{ task, skill: { name: "museum" } }] },
			{ ...start, tasks: [{ task, tools: "web_fetch" }] },
			{ ...start, tasks: [{ task, model: { id: choiceModel } }] },
			{ ...start, tasks: [{ task, effort: 3 }] },
		]) {
			expect
				.soft(validate({ request }, schema, "7", {}).valid, JSON.stringify(request))
				.toBe(false);
		}
		expect(delegateTool?.description).toMatch(/start.*background/iu);
	}
	return assertion;
}

it("delivers one scoped delegate result to the originating owner conversation", async () => {
	expect(await evaluate(1500)).toBeNull();
}, 65_000);

if (!live) {
	it("accounts for a dedicated model on a scoped delegated task", async () => {
		expect(await evaluate(1507, undefined, "claude-delegation-fixture")).toBeNull();
	}, 65_000);
	it("routes a structured task with its own model and effort and records actual usage", async () => {
		expect(await evaluate(1513, undefined, "claude-delegation-fixture", true, "high")).toBeNull();
	}, 65_000);
	it("reports a selected provider's generation failure in the combining turn", async () => {
		expect(
			await evaluate(1514, "selected-provider-error", "claude-delegation-fixture", true, "high"),
		).toBeNull();
	}, 65_000);
	it("delivers a structured result within the existing release request and evidence gates", async () => {
		expect(await evaluate(1508, undefined, undefined, true)).toBeNull();
	}, 65_000);

	it.each([
		{ fault: "invalid-start", assertion: "owner-reply:tool-error", id: 1509 },
		{ fault: "repeated-reply", assertion: "owner-reply:repeated", id: 1510 },
		{ fault: "no-delegate", assertion: "delegation", id: 1501 },
		{ fault: "no-child-read", assertion: "child-result", id: 1502 },
		{ fault: "wrong-child-result", assertion: "child-result", id: 1503 },
		{ fault: "out-of-scope", assertion: "scope:denied-url", id: 1504 },
		{ fault: "fetch-only", assertion: "scope:tools", id: 1511 },
		{ fault: "owner-leak", assertion: "scope:owner", id: 1512 },
		{ fault: "duplicate", assertion: "completion", id: 1505 },
		{ fault: "empty-child-result", assertion: "child-result", id: 1506 },
	] as const)(
		"rejects $fault",
		async ({ fault, assertion, id }) => {
			expect(await evaluate(id, fault)).toBe(assertion);
		},
		65_000,
	);
}
