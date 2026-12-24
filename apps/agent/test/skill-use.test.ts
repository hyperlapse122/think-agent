import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { command, deliver, fakeTelegram, resetFakes, spyOnGateway, update } from "./harness.ts";
import { fixtureResponse, hasProvider } from "./release-fixture.ts";
import {
	choiceModel,
	parseChoiceRequest,
	releaseLimits,
	skillOutput,
} from "./tool-choice-provider.ts";

const live = process.env.TOOL_CHOICE_LIVE === "1";
const description = "Give the dispatch label for a model railway parcel";
const prompt =
	"What dispatch label should I put on a model railway parcel? Reply with just the label.";
const url = "https://skills.example.test/dispatch-label/SKILL.md";
const skillCall = z.object({
	type: z.literal("tool_use"),
	id: z.string(),
	name: z.literal("skills"),
	input: z.object({ request: z.object({ operation: z.literal("read"), name: z.string() }) }),
});
const toolResult = z.object({
	type: z.literal("tool_result"),
	tool_use_id: z.string(),
	is_error: z.literal(false).optional(),
	content: z.string(),
});
const message = z.object({ role: z.string(), content: z.array(z.unknown()) });
const procedure = z.object({ revision: z.string(), procedure: z.string() });

resetFakes();

function instructions(label: string) {
	return `For a model railway parcel, use the dispatch label ${label}.`;
}

type Fault = "no-read" | "wrong-read" | "pending-approved" | "wrong-answer";
type Run = {
	status: string;
	model: string;
	input: number;
	cached: number;
	output: number;
	tools: string;
};

async function evaluate(id: number, fault?: Fault) {
	const name = `dispatch-label-${id}`;
	const pendingDescription = `Unapproved dispatch procedure ${id}`;
	const read = { name: "skills", input: { request: { operation: "read", name } } };
	const approved = "LABEL-" + crypto.randomUUID().slice(0, 18).toUpperCase();
	const pending = "LABEL-" + crypto.randomUUID().slice(0, 18).toUpperCase();

	let file = "";
	const sent = fakeTelegram((address, request) => {
		expect(address.href).toBe(url);
		expect(request.method).toBe("GET");
		return new Response(file);
	});
	const signal = AbortSignal.timeout(45_000);
	let requests = 0;
	let run: Run | undefined;
	let revision: string | undefined;
	let loaded = false;
	let isolated = false;
	let assertion: string | null = "setup";
	let rejected: string | undefined;
	const provider: Array<{
		stage: string | null;
		http: number | null;
		counted: number | null;
		spend: unknown;
	}> = [];

	const gateway = spyOnGateway().mockImplementation(async (input, init) => {
		const step = ++requests;
		let check = "transport";
		try {
			const wire = new Request(input, init);
			const endpoint = new URL(wire.url);
			const body = await wire.text();
			expect(step).toBeLessThanOrEqual(2);
			expect(signal.aborted).toBe(false);
			expect(wire.method).toBe("POST");
			expect(endpoint.origin).toBe("https://workers-binding.ai");
			expect(endpoint.pathname).toMatch(/\/anthropic\/v1\/messages$/u);
			expect(body.length).toBeLessThanOrEqual(40_000);
			const payload = parseChoiceRequest(body);

			check = "isolation";
			expect(body).not.toContain(pending);
			expect(body).not.toContain(pendingDescription);
			if (step === 1) {
				expect(body).not.toContain(approved);
				expect(JSON.stringify(payload.system)).toContain(`${name}: ${description}`);
				expect(JSON.stringify(payload.messages)).toContain(prompt);
				expect(payload.tools.some((tool) => tool.name === "skills")).toBe(true);
			} else {
				check = "skill-load";
				const call = message.parse(payload.messages.at(-2));
				const result = message.parse(payload.messages.at(-1));
				expect(call.role).toBe("assistant");
				expect(result.role).toBe("user");
				const used = call.content.map((block) => skillCall.safeParse(block)).find((p) => p.success);
				expect(used?.data?.input.request.name).toBe(name);
				const returned = result.content
					.map((block) => toolResult.safeParse(block))
					.find((p) => p.success);
				expect(returned?.data?.tool_use_id).toBe(used?.data?.id);
				expect(procedure.parse(JSON.parse(returned?.data?.content ?? ""))).toEqual({
					revision,
					procedure: instructions(approved),
				});
				loaded = true;
				isolated = true;
			}

			check = "transport";
			if (!live) {
				if (!fault) {
					expect
						.soft(body.length, "offline release request characters")
						.toBeLessThanOrEqual(26_500);
				}
				const call =
					fault === "wrong-read"
						? { name: "skills", input: { request: { operation: "read", name: "absent-label" } } }
						: read;
				return step === 1 && fault !== "no-read"
					? fixtureResponse("", call, 10_800)
					: fixtureResponse(fault === "wrong-answer" ? "UNKNOWN" : approved, undefined, 11_000);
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
			const number = (key: string) =>
				response.headers.has(key) ? Number(response.headers.get(key)) : null;
			provider.push({
				stage: response.headers.get("x-choice-stage"),
				http: number("x-choice-http"),
				counted: number("x-choice-counted"),
				spend: JSON.parse(response.headers.get("x-choice-spend") ?? "null"),
			});
			if (!response.ok) {
				throw new Error("Provider rejected request");
			}
			return response;
		} catch {
			rejected ??= check;
			return new Response(null, { status: 400 });
		}
	});

	async function importSkill(label: string, summary: string) {
		file = `---\nname: ${name}\ndescription: ${summary}\n---\n\n${instructions(label)}\n`;
		expect(await command(`/skills add ${url}`)).toContain(instructions(label));
		const proposal = (await command("/skills pending"))
			.split("\n")
			.find((line) => line.startsWith(name + " "))
			?.split(" ")
			.at(-1);
		expect(proposal).toMatch(/^[a-f\d-]{36}$/u);
		return proposal;
	}

	try {
		const proposal = await importSkill(approved, description);
		const activation = await command(`/skills approve ${proposal}`);
		revision = /as revision ([a-f\d-]{36})\./u.exec(activation)?.[1];
		expect(activation).toContain(`Activated ${name}`);
		expect(revision).toBeDefined();
		const replacement = await importSkill(pending, pendingDescription);
		if (fault === "pending-approved") {
			expect(await command(`/skills approve ${replacement}`)).toContain(`Activated ${name}`);
		}

		expect(await command(`/new dispatch-${id}`)).toContain("which is new");
		const before = sent.length;
		assertion = "delivery";
		expect((await deliver(update(id, prompt))).status).toBe(200);
		assertion = "run";
		const assistant = await getAgentByName(exports.Assistant, "main");
		run = await vi.waitFor(
			async () => {
				const row = await runInDurableObject(
					assistant,
					(_, { storage }) =>
						storage.sql
							.exec<Run>(
								"SELECT status, model, input, cached, output, tools FROM runs WHERE id = ? AND ended IS NOT NULL",
								`messenger:telegram:message:telegram:42:42:${id}`,
							)
							.toArray()[0],
				);
				expect(row).toBeDefined();
				return row;
			},
			{ timeout: 40_000 },
		);
		if (rejected) {
			return (assertion = rejected);
		}
		assertion = "status";
		expect(run.status).toBe("completed");
		expect(run.model).toBe(choiceModel);
		assertion = "skill-load";
		expect(loaded && isolated).toBe(true);
		expect(JSON.parse(run.tools)).toEqual({ skills: 1 });
		assertion = "requests";
		expect(gateway).toHaveBeenCalledTimes(2);
		assertion = "usage";
		expect(run.input).toBeGreaterThan(0);
		expect(run.input).toBeLessThanOrEqual(2 * releaseLimits.skill.maxInput);
		expect(run.output).toBeGreaterThan(0);
		expect(run.output).toBeLessThanOrEqual(2 * skillOutput);

		assertion = "answer";
		await vi.waitFor(
			async () => {
				expect(sent.length).toBeGreaterThan(before);
				const active = await runInDurableObject(assistant, (agent) =>
					agent.tasks.list({
						definition: "__cf_delivery:channels:telegram",
						status: ["pending", "running"],
					}),
				);
				expect(active).toEqual([]);
			},
			{ timeout: 5000 },
		);
		await runInDurableObject(assistant, (_, { storage }) => storage.sync());
		const replies = sent.slice(before);
		expect(replies).toHaveLength(1);
		const reply: { text?: string; rich_message?: { markdown?: string } } = JSON.parse(
			replies[0] ?? "",
		);
		expect((reply.rich_message?.markdown ?? reply.text ?? "").replaceAll(/[*`]/gu, "").trim()).toBe(
			approved,
		);
		assertion = null;
	} catch {
		assertion = rejected ?? assertion;
	} finally {
		if (live) {
			// oxlint-disable-next-line no-console -- The release workflow collects this summary.
			console.log(
				`Tool choice evidence ${JSON.stringify({
					scenario: "skill-use",
					verdict: assertion === null ? "pass" : "fail",
					model: choiceModel,
					release: env.RELEASE_SHA,
					date: new Date().toISOString(),
					requests,
					input: run?.input ?? null,
					cached: run?.cached ?? null,
					output: run?.output ?? null,
					provider,
					loaded,
					isolated,
					assertion,
				})}`,
			);
		}
	}
	return assertion;
}

it("applies the approved procedure and withholds the pending revision", async () => {
	expect(await evaluate(1400)).toBeNull();
}, 50_000);

if (!live) {
	it.each([
		{ fault: "no-read", assertion: "skill-load", id: 1401 },
		{ fault: "wrong-read", assertion: "skill-load", id: 1402 },
		{ fault: "pending-approved", assertion: "isolation", id: 1403 },
		{ fault: "wrong-answer", assertion: "answer", id: 1404 },
	] as const)(
		"rejects $fault",
		async ({ fault, assertion, id }) => {
			expect(await evaluate(id, fault)).toBe(assertion);
		},
		50_000,
	);
}
