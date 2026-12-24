import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { expect, it, vi } from "vite-plus/test";
import { command, deliver, fakeTelegram, resetFakes, spyOnGateway, update } from "./harness.ts";
import {
	choiceModel as model,
	parseChoiceRequest,
	maxInput,
	maxOutput,
} from "./tool-choice-provider.ts";

const url = "https://museum.example.org/visiting";
const code = "ORCHID-9341";
const control = "SUNSET-6285";
const live = process.env.TOOL_CHOICE_LIVE === "1";
const duration = 30_000;

function hasProvider(
	bindings: object,
): bindings is { TOOL_CHOICE_PROVIDER: Pick<Fetcher, "fetch"> } {
	if (!("TOOL_CHOICE_PROVIDER" in bindings)) {
		return false;
	}
	const binding = bindings.TOOL_CHOICE_PROVIDER;
	return (
		typeof binding === "object" &&
		binding !== null &&
		"fetch" in binding &&
		typeof binding.fetch === "function"
	);
}

resetFakes();

function fixtureResponse(chooseTool: boolean, answer: string) {
	const usage = { input_tokens: 120, output_tokens: 16 };
	const events = [
		{
			type: "message_start",
			message: { id: "msg_fixture", type: "message", role: "assistant", model, content: [], usage },
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: chooseTool
				? { type: "tool_use", id: "toolu_fixture", name: "web_fetch", input: {} }
				: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: chooseTool
				? { type: "input_json_delta", partial_json: JSON.stringify({ url }) }
				: { type: "text_delta", text: answer },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: chooseTool ? "tool_use" : "end_turn", stop_sequence: null },
			usage,
		},
		{ type: "message_stop" },
	];
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

type Run = {
	status: string;
	model: string | null;
	input: number;
	cached: number;
	output: number;
	tools: string;
};

it.each([
	{ scenario: "page-1", lookup: true, id: 1101 },
	{ scenario: "control-1", lookup: false, id: 1102 },
	{ scenario: "page-2", lookup: true, id: 1103 },
	{ scenario: "control-2", lookup: false, id: 1104 },
])(
	"takes the expected path for $scenario",
	async ({ scenario, lookup, id }) => {
		const answer = lookup ? code : control;
		const steps = lookup ? 2 : 1;
		const deadline = Date.now() + duration;
		const signal = AbortSignal.timeout(duration);
		let requests = 0;
		let run: Run | undefined;
		let verdict = "fail";
		let transportFailure = false;
		let assertion = "setup";
		const provider: Array<{
			stage: string | null;
			http: number | null;
			counted: number | null;
			spend?: unknown;
		}> = [];

		const sent = fakeTelegram(() => {
			throw new Error("Unexpected outbound request");
		});
		const pages: Array<string> = [];
		vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async (_action, options) => {
			if (!("url" in options) || options.url !== url) {
				throw new Error("Unexpected fixture URL");
			}
			pages.push(options.url);
			return Response.json({
				success: true,
				result: `# Museum visiting information\nSaturday admission code: ${code}`,
				meta: { headers: { "content-type": "text/html" }, status: 200, finalUrl: url },
			});
		});
		const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Search is disabled"));
		const gateway = spyOnGateway().mockImplementation(async (input, init) => {
			try {
				const request = new Request(input, init);
				const endpoint = new URL(request.url);
				const body = await request.text();
				requests++;
				if (
					requests > steps ||
					signal.aborted ||
					request.method !== "POST" ||
					endpoint.origin !== "https://workers-binding.ai" ||
					!endpoint.pathname.endsWith("/anthropic/v1/messages") ||
					body.length > 40_000
				) {
					throw new Error("Tool choice transport rejected the request");
				}
				const payload = parseChoiceRequest(body);
				if (!payload.tools.some(({ name }) => name === "web_fetch")) {
					throw new Error("Tool choice received an unexpected model configuration");
				}
				if (requests === 2 && !body.includes(code)) {
					throw new Error("The model did not receive the fixture result");
				}
				if (!live) {
					return fixtureResponse(lookup && requests === 1, answer);
				}
				if (!hasProvider(env)) {
					throw new Error("Release provider binding is missing");
				}
				const response = await env.TOOL_CHOICE_PROVIDER.fetch(request.url, {
					method: "POST",
					headers: request.headers,
					body,
					signal,
				});
				const numberHeader = (name: string) =>
					response.headers.has(name) ? Number(response.headers.get(name)) : null;
				const spend = response.headers.get("x-choice-spend");
				provider.push({
					stage: response.headers.get("x-choice-stage"),
					http: numberHeader("x-choice-http"),
					counted: numberHeader("x-choice-counted"),
					...(spend ? { spend: JSON.parse(spend) as unknown } : null),
				});
				if (!response.ok) {
					throw new Error("Provider rejected request");
				}
				return response;
			} catch {
				transportFailure = true;
				return new Response("Tool choice transport failed", { status: 400 });
			}
		});

		try {
			expect(await command(`/new ${scenario}`)).toContain("which is new");
			const before = sent.length;
			const prompt = lookup
				? `What is the Saturday admission code on this museum page? Reply with just the code.\n${url}`
				: `The Saturday admission code is ${control}. What is the code? Reply with just the code.`;
			assertion = "delivery";
			expect((await deliver(update(id, prompt))).status).toBe(200);
			assertion = "run";
			const assistant = await getAgentByName(exports.Assistant, "main");
			await vi.waitFor(
				async () => {
					run = await runInDurableObject(
						assistant,
						(_instance, { storage }) =>
							storage.sql
								.exec<Run>(
									"SELECT status, model, input, cached, output, tools FROM runs WHERE id = ? AND ended IS NOT NULL",
									`messenger:telegram:message:telegram:42:42:${id}`,
								)
								.toArray()[0],
					);
					expect(run).toBeDefined();
				},
				{ timeout: Math.max(1, deadline - Date.now()) },
			);
			if (transportFailure) {
				throw new Error("Tool choice transport failed");
			}
			assertion = "status";
			expect(run?.status).toBe("completed");
			assertion = "answer";
			await vi.waitFor(() => expect(sent.slice(before).join().includes(answer)).toBe(true), {
				timeout: Math.max(1, deadline - Date.now()),
			});
			assertion = "model";
			expect(run?.model).toBe(model);
			assertion = "usage";
			expect(run?.input).toBeGreaterThan(0);
			expect(run?.input).toBeLessThanOrEqual(maxInput * steps);
			expect(run?.output).toBeGreaterThan(0);
			expect(run?.output).toBeLessThanOrEqual(maxOutput * steps);
			assertion = "tools";
			expect(JSON.parse(run?.tools ?? "{}")).toEqual(lookup ? { web_fetch: 1 } : {});
			assertion = "page";
			expect(pages).toEqual(lookup ? [url] : []);
			assertion = "search";
			expect(search).not.toHaveBeenCalled();
			assertion = "requests";
			expect(gateway).toHaveBeenCalledTimes(steps);
			expect(transportFailure).toBe(false);
			verdict = "pass";
		} finally {
			if (live) {
				// oxlint-disable-next-line no-console -- The release workflow collects this summary.
				console.log(
					`Tool choice evidence ${JSON.stringify({
						scenario,
						verdict,
						model,
						release: env.RELEASE_SHA,
						date: new Date().toISOString(),
						requests,
						webFetches: pages.length,
						provider,
						assertion: verdict === "pass" ? null : transportFailure ? "transport" : assertion,
						input: run?.input ?? null,
						cached: run?.cached ?? null,
						output: run?.output ?? null,
					})}`,
				);
			}
		}
	},
	35_000,
);
