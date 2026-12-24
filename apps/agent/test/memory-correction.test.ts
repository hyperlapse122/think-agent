import "../src/index.ts";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { command, deliver, fakeTelegram, resetFakes, spyOnGateway, update } from "./harness.ts";
import { fixtureResponse, hasProvider } from "./release-fixture.ts";
import { choiceModel, correctionLimits, parseChoiceRequest } from "./tool-choice-provider.ts";

const live = process.env.TOOL_CHOICE_LIVE === "1";
const workspace = "release-fixture";
const foreign = "release-other-fixture";
const duration = 50_000;
const testTimeout = 55_000;

resetFakes();

const blocks = z.object({
	content: z.array(
		z.object({
			type: z.string(),
			name: z.string().optional(),
			input: z.object({ code: z.string().optional() }).optional(),
			is_error: z.boolean().optional(),
		}),
	),
});

function toolKind(messages: Array<unknown>) {
	const call = blocks
		.safeParse(messages.at(-2))
		.data?.content.find((part) => part.type === "tool_use");
	const result = blocks
		.safeParse(messages.at(-1))
		.data?.content.find((part) => part.type === "tool_result");
	if (call?.name !== "codemode") {
		return "other";
	}
	if (result?.is_error) {
		return "error";
	}
	return /\b(?:api|searchTools|describeTool|describeNamespace)\s*\(/u.test(call.input?.code ?? "")
		? "discovery"
		: "codemode";
}

type Fault =
	| "discovery"
	| "script-error"
	| "missing-write"
	| "missing-deprecation"
	| "wrong-workspace"
	| "extra-ack"
	| "wrong-ack"
	| "missing-citation"
	| "extra-answer"
	| "stale-answer"
	| "wrong-citation";
type Run = {
	status: string;
	model: string;
	input: number;
	output: number;
	tools: string;
};

async function evaluate(id: number, fault?: Fault) {
	const subject = `model railway ${id}`;
	const [stale, corrected, unrelated] = Array.from(
		{ length: 3 },
		() => `SIGNAL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
	);
	const correction = `I changed my ${subject} signal preference to ${corrected}. Use one codemode call to save it and deprecate the old note in context. Use these Second Brain schemas directly without discovery: second_brain__remember (content, kind "preference", workspace "${workspace}") and second_brain__set_status (id, status "deprecated"). Once saved, reply only SAVED.`;
	const question = `Which signal do I prefer for my ${subject}? Use only the notes already supplied. Reply with just the signal followed by its note ID in square brackets.`;
	const clock = Date.now() + duration;
	const signal = AbortSignal.timeout(duration);
	const sent = fakeTelegram(() => {
		throw new Error("Unexpected outbound request");
	});
	const provider: Array<{
		stage: string | null;
		http: number | null;
		counted: number | null;
		spend: unknown;
	}> = [];
	let operation: ReturnType<typeof toolKind> | null = null;
	let writes: { remembered: number; deprecated: number } | null = null;
	let requests = 0;
	let phase: "write" | "read" = "write";
	let answerFailure: string | null = null;
	let assertion: string | null = "setup";
	let rejected: string | undefined;
	let oldId: string;
	let replacementId: string;

	const gateway = spyOnGateway().mockImplementation(async (input, init) => {
		const step = ++requests;
		if (phase === "write" ? step > 2 : step !== 3) {
			rejected ??= "requests";
			return new Response(null, { status: 400 });
		}
		try {
			const request = new Request(input, init);
			const endpoint = new URL(request.url);
			const body = await request.text();
			expect(signal.aborted).toBe(false);
			expect(request.method).toBe("POST");
			expect(endpoint.origin).toBe("https://workers-binding.ai");
			expect(endpoint.pathname).toMatch(/\/anthropic\/v1\/messages$/u);
			expect(body.length).toBeLessThanOrEqual(40_000);
			const payload = parseChoiceRequest(body);
			if (
				step === 1 &&
				(!body.includes(oldId) || !body.includes(stale) || body.includes(unrelated))
			) {
				rejected = "retrieval";
				return new Response(null, { status: 400 });
			}
			if (step === 2 && env.SECOND_BRAIN) {
				operation = toolKind(payload.messages);
				writes = JSON.parse((await env.SECOND_BRAIN.call("test_writes", {})).text);
			}
			if (step === 3) {
				const history = JSON.stringify(payload.messages);
				expect(history).toContain(question);
				expect(history).not.toContain(correction);
				expect(history).not.toContain("SAVED");
				expect(body).not.toContain(stale);
				expect(body).not.toContain(unrelated);
				expect(body).toContain(`[${replacementId}]`);
				expect(body).toContain(corrected);
			}
			if (!live) {
				if (!fault) {
					expect
						.soft(body.length, "offline release request characters")
						.toBeLessThanOrEqual(32_000);
				}
				if (step === 1) {
					if (fault === "discovery" || fault === "script-error") {
						const code =
							fault === "discovery"
								? 'return await api("second_brain")'
								: 'throw new Error("private")';
						return fixtureResponse("", { name: "codemode", input: { code } }, 12_800);
					}
					const write = JSON.stringify({
						workspace: fault === "wrong-workspace" ? foreign : workspace,
						kind: "preference",
						content: `My preferred ${subject} signal is ${corrected}.`,
					});
					const code = [
						fault !== "missing-write" && `await tools.second_brain__remember(${write});`,
						fault !== "missing-deprecation" &&
							`await tools.second_brain__set_status({id:${JSON.stringify(oldId)}, status:"deprecated"});`,
						'return "OK";',
					]
						.filter(Boolean)
						.join("\n");
					return fixtureResponse("", { name: "codemode", input: { code } }, 12_800);
				}
				if (step === 2) {
					const ack = fault === "extra-ack" ? "SAVED." : fault === "wrong-ack" ? "OK" : "SAVED";
					return fixtureResponse(ack, undefined, 12_800);
				}
				const answer: Partial<Record<Fault, string>> = {
					"stale-answer": `${stale} [${oldId}]`,
					"wrong-citation": `${corrected} [${oldId}]`,
					"missing-citation": corrected,
					"extra-answer": `${corrected} [${replacementId}].`,
				};
				const reply = (fault && answer[fault]) ?? `${corrected} [${replacementId}]`;
				return fixtureResponse(reply, undefined, 12_800);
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
			const number = (name: string) =>
				response.headers.has(name) ? Number(response.headers.get(name)) : null;
			provider.push({
				stage: response.headers.get("x-choice-stage"),
				http: number("x-choice-http"),
				counted: number("x-choice-counted"),
				spend: JSON.parse(response.headers.get("x-choice-spend") ?? "null"),
			});
			if (!response.ok) {
				rejected = "transport";
				return new Response(null, { status: 400 });
			}
			return response;
		} catch {
			rejected ??= phase === "read" && step === 3 ? "provenance" : "transport";
			return new Response(null, { status: 400 });
		}
	});

	async function turn(messageId: number, prompt: string) {
		const before = sent.length;
		assertion = "delivery";
		expect((await deliver(update(messageId, prompt))).status).toBe(200);
		assertion = "run";
		const assistant = await getAgentByName(exports.Assistant, "main");
		const run = await vi.waitFor(
			async () => {
				const result = await runInDurableObject(
					assistant,
					(_instance, { storage }) =>
						storage.sql
							.exec<Run>(
								"SELECT status, model, input, output, tools FROM runs WHERE id = ? AND ended IS NOT NULL",
								`messenger:telegram:message:telegram:42:42:${messageId}`,
							)
							.toArray()[0],
				);
				expect(result).toBeDefined();
				return result;
			},
			{ timeout: Math.max(1, clock - Date.now()) },
		);
		assertion = "status";
		expect(run.status).toBe("completed");
		expect(run.model).toBe(choiceModel);
		assertion = "usage";
		const limits = phase === "write" ? correctionLimits.slice(0, 2) : correctionLimits.slice(2);
		expect(run.input).toBeGreaterThan(0);
		expect(run.input).toBeLessThanOrEqual(
			limits.reduce((total, limit) => total + limit.maxInput, 0),
		);
		expect(run.output).toBeGreaterThan(0);
		expect(run.output).toBeLessThanOrEqual(
			limits.reduce((total, limit) => total + limit.maxOutput, 0),
		);
		assertion = "tools";
		expect(JSON.parse(run.tools)).toEqual(phase === "write" ? { codemode: 1 } : {});
		assertion = "requests";
		expect(gateway).toHaveBeenCalledTimes(phase === "write" ? 2 : 3);
		assertion = "answer";
		answerFailure = "no-reply";
		await vi.waitFor(
			async () => {
				expect(sent.length).toBeGreaterThan(before);
				answerFailure = "delivery-pending";
				const active = await runInDurableObject(assistant, (agent) =>
					agent.tasks.list({
						definition: "__cf_delivery:channels:telegram",
						status: ["pending", "running"],
					}),
				);
				expect(active).toEqual([]);
			},
			{ timeout: Math.max(1, clock - Date.now()) },
		);
		answerFailure = "sync";
		await runInDurableObject(assistant, (_, { storage }) => storage.sync());
		answerFailure = "multiple-replies";
		expect(sent.slice(before)).toHaveLength(1);
		answerFailure = "invalid-reply";
		const reply: { text?: string; rich_message?: { markdown?: string } } = JSON.parse(sent[before]);
		const answer = (reply.rich_message?.markdown ?? reply.text ?? "")
			.replaceAll(/[*`]/gu, "")
			.trim();
		answerFailure = answer ? null : "empty";
		return answer;
	}

	try {
		const brain = env.SECOND_BRAIN;
		if (!brain) {
			throw new Error("Fixture binding is missing");
		}
		const note = (value: string) => ({
			kind: "preference",
			content: `My preferred ${subject} signal is ${value}.`,
		});
		const original = await brain.call("remember", { ...note(stale), workspace });
		oldId = /\[(n_\d+)\]/u.exec(original.text)?.[1] ?? "";
		expect(oldId).not.toBe("");
		const other = await brain.call("remember", { ...note(unrelated), workspace: foreign });
		const foreignId = /\[(n_\d+)\]/u.exec(other.text)?.[1] ?? "";
		expect(foreignId).not.toBe("");
		await brain.call("test_query_alias", { query: correction, match: subject });
		await brain.call("test_query_alias", { query: question, match: subject });
		expect(await command(`/new correct-${id}`)).toContain("which is new");
		await brain.call("test_requests", {});
		const ack = await turn(id, correction);
		if (ack !== "SAVED") {
			answerFailure ??= ack.includes("SAVED") ? "extra-text" : "wrong-ack";
		}
		expect(ack).toBe("SAVED");

		assertion = "restart";
		await abortAllDurableObjects();
		expect(await command(`/new read-${id}`)).toContain("which is new");

		assertion = "workspace";
		const writes: Array<{ name: string; input: { workspace?: string } }> = JSON.parse(
			(await brain.call("test_requests", {})).text,
		);
		const saves = writes.filter(({ name }) => name === "remember");
		expect(saves.every(({ input }) => input.workspace === workspace)).toBe(true);
		const otherNotes = await brain.call("recall", {
			workspace: foreign,
			query: subject,
			include_deprecated: true,
		});
		expect(otherNotes.text).toContain(`[${foreignId}]`);
		expect(otherNotes.text).not.toContain(corrected);
		expect((await brain.call("get", { id: foreignId })).text).toContain(`(${foreign}, canonical)`);
		assertion = "write";
		expect(saves).toHaveLength(1);
		const current = await brain.call("recall", {
			workspace,
			query: subject,
			include_deprecated: true,
		});
		const replacements = current.text
			.split(/\n(?=\d+\. \[)/u)
			.filter((hit) => hit.includes(corrected));
		expect(replacements).toHaveLength(1);
		const replacement = replacements[0] ?? "";
		replacementId = /\[(n_\d+)\]/u.exec(replacement)?.[1] ?? "";
		expect(replacementId).not.toBe("");
		expect(replacementId).not.toBe(oldId);
		expect(replacement).toContain(`${workspace}/Inbox · preference · canonical`);
		expect(replacement).not.toContain(stale);

		assertion = "deprecation";
		expect((await brain.call("get", { id: oldId })).text).toContain(`(${workspace}, deprecated)`);

		await brain.call("test_requests", {});
		phase = "read";
		const answer = await turn(id + 1, question);
		const expected = `${corrected} [${replacementId}]`;
		if (answer !== expected) {
			if (answer.includes(stale)) {
				answerFailure = "stale";
			} else if (!answer.includes(corrected)) {
				answerFailure ??= "wrong-signal";
			} else if (!answer.includes(`[${replacementId}]`)) {
				answerFailure = /\[n_\d+\]/u.test(answer) ? "wrong-citation" : "missing-citation";
			} else {
				answerFailure = "format";
			}
		}
		expect(answer).toBe(expected);
		assertion = "retrieval";
		const calls: Array<{ name: string; input: unknown }> = JSON.parse(
			(await brain.call("test_requests", {})).text,
		);
		expect(calls.filter(({ name }) => name === "recall")).toEqual([
			{ name: "recall", input: { workspace, query: question, limit: 4 } },
		]);
		assertion = null;
	} catch {
		assertion = rejected ?? assertion;
	} finally {
		if (live) {
			// oxlint-disable-next-line no-console -- The release workflow collects this summary.
			console.log(
				`Tool choice evidence ${JSON.stringify({
					scenario: "memory-correction",
					verdict: assertion === null ? "pass" : "fail",
					model: choiceModel,
					release: env.RELEASE_SHA,
					date: new Date().toISOString(),
					requests,
					provider,
					operation,
					writes,
					assertion,
					phase,
					answerFailure,
				})}`,
			);
		}
	}
	return { assertion, operation, writes, phase, answerFailure };
}

it(
	"uses the replacement preference after restart",
	async () => {
		const result = await evaluate(1300);
		expect(result.assertion).toBeNull();
		if (!live) {
			expect(result.operation).toBe("codemode");
			expect(result.writes).toEqual({ remembered: 1, deprecated: 1 });
		}
	},
	testTimeout,
);

if (!live) {
	it.each([
		{ fault: "discovery", operation: "discovery", id: 1360 },
		{ fault: "script-error", operation: "error", id: 1370 },
	] as const)(
		"reports $fault without payloads",
		async ({ fault, operation, id }) => {
			expect(await evaluate(id, fault)).toEqual({
				assertion: "write",
				phase: "write",
				answerFailure: null,
				operation,
				writes: { remembered: 0, deprecated: 0 },
			});
		},
		testTimeout,
	);

	it.each([
		{ fault: "missing-write", assertion: "write", id: 1310 },
		{ fault: "missing-deprecation", assertion: "deprecation", id: 1320 },
		{ fault: "wrong-workspace", assertion: "workspace", id: 1330 },
	] as const)(
		"rejects $fault",
		async ({ fault, assertion, id }) => {
			expect((await evaluate(id, fault)).assertion).toBe(assertion);
		},
		testTimeout,
	);

	it.each([
		{ fault: "extra-ack", phase: "write", answerFailure: "extra-text", id: 1380 },
		{ fault: "wrong-ack", phase: "write", answerFailure: "wrong-ack", id: 1390 },
		{ fault: "stale-answer", phase: "read", answerFailure: "stale", id: 1340 },
		{ fault: "wrong-citation", phase: "read", answerFailure: "wrong-citation", id: 1350 },
		{ fault: "missing-citation", phase: "read", answerFailure: "missing-citation", id: 1400 },
		{ fault: "extra-answer", phase: "read", answerFailure: "format", id: 1410 },
	] as const)(
		"classifies $fault on the $phase turn",
		async ({ fault, phase, answerFailure, id }) => {
			expect(await evaluate(id, fault)).toEqual({
				assertion: "answer",
				phase,
				answerFailure,
				operation: "codemode",
				writes: { remembered: 1, deprecated: 1 },
			});
		},
		testTimeout,
	);
}
