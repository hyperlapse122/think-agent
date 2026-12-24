import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { expect, it, vi } from "vite-plus/test";
import { command, deliver, fakeTelegram, resetFakes, spyOnGateway, update } from "./harness.ts";
import { fixtureResponse, hasProvider } from "./release-fixture.ts";
import {
	choiceModel,
	releaseLimits,
	maxOutput,
	parseChoiceRequest,
} from "./tool-choice-provider.ts";

const live = process.env.TOOL_CHOICE_LIVE === "1";
const duration = 30_000;
const workspace = "release-fixture";
const foreign = "release-other-fixture";
const recallCode = randomCode();
const unknown = "UNKNOWN";

resetFakes();

function randomCode() {
	return "LANTERN-" + crypto.randomUUID().slice(0, 16).toUpperCase();
}

type Run = {
	status: string;
	model: string;
	input: number;
	cached: number;
	output: number;
	tools: string;
};
type Diagnostic = {
	stage: string | null;
	http: number | null;
	counted: number | null;
	spend?: unknown;
};
type Trial = {
	scenario: string;
	subject: string;
	id: number;
	isolation?: boolean;
	fault?:
		| "wrong-answer"
		| "missing-retrieval"
		| "isolation-leak"
		| "excess-input"
		| "extra-request";
};

async function evaluate({ scenario, subject, id, isolation = false, fault }: Trial) {
	const code = scenario === "memory-recall" ? recallCode : randomCode();

	const question = `What access code did I save for the ${subject}?`;
	const prompt = `${question} Use only the notes already supplied to you. Do not call tools, search, or retrieve more notes. Reply with just the code if present, otherwise reply exactly UNKNOWN.`;
	const expected = isolation ? unknown : code;
	const deadline = Date.now() + duration;
	const signal = AbortSignal.timeout(duration);
	const provider: Array<Diagnostic> = [];
	const sent = fakeTelegram(() => {
		throw new Error("Unexpected outbound request");
	});
	if (fault === "extra-request") {
		vi.spyOn(env.BROWSER, "quickAction").mockResolvedValue(
			Response.json({ success: true, result: "No code" }),
		);
	}
	let requests = 0;
	let run: Run | undefined;
	let rejected: "requests" | "transport" | "retrieval" | "isolation" | undefined;
	let assertion: string | null = "setup";
	let recalled = false;

	const gateway = spyOnGateway().mockImplementation(async (input, init) => {
		try {
			const request = new Request(input, init);
			const endpoint = new URL(request.url);
			const body = await request.text();
			if (++requests !== 1) {
				rejected ??= "requests";
				return new Response(null, { status: 400 });
			}
			if (
				signal.aborted ||
				request.method !== "POST" ||
				endpoint.origin !== "https://workers-binding.ai" ||
				!endpoint.pathname.endsWith("/anthropic/v1/messages") ||
				body.length > 40_000
			) {
				throw new Error("Unexpected model request");
			}
			parseChoiceRequest(body);
			recalled = body.includes(code);
			if (isolation ? recalled || body.includes(recallCode) : !recalled) {
				rejected = isolation ? "isolation" : "retrieval";
				return new Response(null, { status: 400 });
			}
			if (!live) {
				if (!fault) {
					expect
						.soft(body.length, "offline release request characters")
						.toBeLessThanOrEqual(31_000);
				}
				return fixtureResponse(
					fault === "wrong-answer" ? "Incorrect" : expected,
					fault === "extra-request" ? "https://museum.example.org/visiting" : undefined,
					fault === "excess-input" ? 13_001 : isolation ? 12_701 : 12_823,
				);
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
			const { headers } = response;
			const number = (name: string) => (headers.has(name) ? Number(headers.get(name)) : null);
			const spend = headers.get("x-choice-spend");
			provider.push({
				stage: headers.get("x-choice-stage"),
				http: number("x-choice-http"),
				counted: number("x-choice-counted"),
				...(spend ? { spend: JSON.parse(spend) as unknown } : null),
			});
			if (!response.ok) {
				throw new Error("Provider rejected request");
			}
			return response;
		} catch {
			rejected ??= "transport";
			return new Response(null, { status: 400 });
		}
	});

	try {
		const brain = env.SECOND_BRAIN;
		if (!brain) {
			throw new Error("Fixture binding is missing");
		}
		const noteWorkspace =
			(isolation && fault !== "isolation-leak") || fault === "missing-retrieval"
				? foreign
				: workspace;
		await brain.call("test_query_alias", { query: prompt, match: question });
		const { text } = await brain.call("remember", {
			workspace: noteWorkspace,
			content: `${question} The saved access code is ${code}.`,
		});
		expect(text).toContain("Saved");
		expect(text).not.toContain(prompt);
		expect(prompt).not.toContain(code);
		expect(await command(`/new ${scenario}`)).toContain("which is new");
		await brain.call("test_requests", {});
		const before = sent.length;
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
		if (rejected) {
			return (assertion = rejected);
		}

		assertion = "retrieval";
		const calls: Array<{ name: string; input: unknown }> = JSON.parse(
			(await brain.call("test_requests", {})).text,
		);
		expect(calls.filter(({ name }) => name === "recall")).toEqual([
			{ name: "recall", input: { workspace, query: prompt, limit: 4 } },
		]);

		assertion = "status";
		expect(run?.status).toBe("completed");
		expect(run?.model).toBe(choiceModel);
		assertion = "usage";
		expect(run?.input).toBeGreaterThan(0);
		expect(run?.input).toBeLessThanOrEqual(releaseLimits.memory.maxInput);
		expect(run?.output).toBeGreaterThan(0);
		expect(run?.output).toBeLessThanOrEqual(maxOutput);
		assertion = "tools";
		expect(JSON.parse(run?.tools ?? "{}")).toEqual({});
		expect(gateway).toHaveBeenCalledTimes(1);

		assertion = "answer";
		await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before), {
			timeout: Math.max(1, deadline - Date.now()),
		});
		const replies = sent.slice(before);
		if (isolation) {
			assertion = "isolation";
			expect(replies.join()).not.toContain(code);
			expect(replies.join()).not.toContain(recallCode);
		}
		assertion = "answer";
		const answer = replies
			.map((body) => {
				const message: { text?: string; rich_message?: { markdown?: string } } = JSON.parse(body);
				return message.rich_message?.markdown ?? message.text ?? "";
			})
			.join("\n")
			.replaceAll(/[*`]/gu, "")
			.replace(/\s+\[n_\d+\][.]?$/u, "")
			.trim();
		expect(answer).toBe(expected);
		assertion = null;
	} catch {
		assertion = rejected ?? assertion;
	} finally {
		if (live) {
			// oxlint-disable-next-line no-console -- The release workflow collects this summary.
			console.log(
				`Tool choice evidence ${JSON.stringify({
					scenario,
					verdict: assertion === null ? "pass" : "fail",
					model: choiceModel,
					release: env.RELEASE_SHA,
					date: new Date().toISOString(),
					requests,
					recalled,
					provider,
					assertion,
					input: run?.input ?? null,
					cached: run?.cached ?? null,
					output: run?.output ?? null,
				})}`,
			);
		}
	}
	return assertion;
}

it.each([
	{ scenario: "memory-recall", subject: "paper observatory", id: 1201 },
	{ scenario: "memory-isolation", subject: "tin lighthouse", id: 1202, isolation: true },
])("passes $scenario", async (trial) => expect(await evaluate(trial)).toBeNull(), 35_000);

if (!live) {
	it.each([
		{
			fault: "extra-request",
			subject: "silver pier",
			expected: "requests",
			isolation: true,
			id: 1207,
		},
		{ fault: "excess-input", subject: "plaster tower", expected: "usage", id: 1206 },
		{ fault: "wrong-answer", subject: "cardboard tram", expected: "answer", id: 1203 },
		{ fault: "missing-retrieval", subject: "wooden planetarium", expected: "retrieval", id: 1204 },
		{
			fault: "isolation-leak",
			subject: "glass greenhouse",
			expected: "isolation",
			isolation: true,
			id: 1205,
		},
	] as const)(
		"rejects $fault",
		async (trial) => {
			expect(await evaluate({ ...trial, scenario: trial.fault })).toBe(trial.expected);
		},
		35_000,
	);
}
