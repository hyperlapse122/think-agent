import { routeModel } from "@h82/models";
import { generateText, stepCountIs, tool } from "ai";
import type { LanguageModel } from "ai";
import { Lifecycle } from "agents/lifecycle";
import { Sessions } from "agents/sessions";
import { z } from "zod";
import { Approvals } from "./approvals.ts";
import { SKILL_REVIEW_MAX_BYTES } from "./learn.ts";
import { meterCalls, Runs } from "./runs.ts";
import { completedSkillReviewReply, SkillReview } from "./skill-review.ts";
import type { SkillSmoke } from "./skill-smoke.ts";
import { Skills } from "./skills.ts";
import { Transcript } from "./transcript.ts";

const conversation = "completed-task-review";
const approved = {
	name: "review-crate-audit",
	description: "Verify staging crates with a dock tally.",
	body: "Count sealed crates. Compare the tally with the dock ledger and note the variance.",
};
const rejected = {
	name: "review-scale-calibration",
	description: "Calibrate a bench scale with its reference mass.",
	body: "Zero the scale. Place the brass reference mass at the center and record the reading.",
};
const usage = {
	inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 8, text: 8, reasoning: 0 },
};
type LocalModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Generation = Awaited<ReturnType<LocalModel["doGenerate"]>>;

function check(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Background skill review smoke assertion failed");
	}
}

function unexpected(): never {
	throw new Error("Unexpected boundary in the background review fixture");
}

function localModel(doGenerate: LocalModel["doGenerate"]): LocalModel {
	return {
		specificationVersion: "v4",
		provider: "local",
		modelId: "synthetic-skill-review",
		supportedUrls: {},
		doGenerate,
		doStream: unexpected,
	};
}

function generated(content: Generation["content"], reason: "stop" | "tool-calls"): Generation {
	return { content, finishReason: { unified: reason, raw: undefined }, usage, warnings: [] };
}

function call(name: string, input: unknown) {
	return generated(
		[
			{
				type: "tool-call",
				toolCallId: crypto.randomUUID(),
				toolName: name,
				input: JSON.stringify(input),
			},
		],
		"tool-calls",
	);
}

function reply(text: string) {
	return generated([{ type: "text", text }], "stop");
}

export async function exerciseCompletedTaskReview(host: SkillSmoke, storage: DurableObjectStorage) {
	const skills = new Skills(storage.kv);
	const runs = new Runs(storage, { run: 40_000, day: 100_000 }, {}, "UTC");
	runs.setUp();
	const approvals = new Approvals(storage, "", unexpected, unexpected, unexpected);
	approvals.setUp();
	const sessions = new Sessions();
	await new Lifecycle(host).use(sessions).start();
	const session = sessions.session(conversation);
	const transcript = new Transcript(storage.sql);
	const selection = { primary: "synthetic-skill-review", warnings: [] };

	let budget = 1;
	let expectedSource = "";
	let modelCalls = 0;
	const reviewCount = () => modelCalls;
	let draft = rejected;
	let resetDuringReview = false;
	const reviewModel = localModel(async ({ prompt, tools }) => {
		modelCalls += 1;
		const user = prompt.at(-1);
		check(!tools?.length && user?.role === "user");
		check(user.content[0]?.type === "text" && user.content[0].text === expectedSource);
		if (resetDuringReview) {
			approvals.beginMcpReset(conversation);
			await session.clearMessages();
			approvals.endMcpReset(conversation);
		}
		return reply(
			`---\nname: ${draft.name}\ndescription: ${draft.description}\n---\n${draft.body}\n`,
		);
	});
	const review = new SkillReview({
		budget: () => budget,
		approvals,
		runs,
		skills,
		secrets: {},
		hasConversation: (name) => name === conversation,
		readRequest: async (_, id) =>
			transcript.reviewRequest(session.sessionId, id, SKILL_REVIEW_MAX_BYTES),
		resolveModel: async () => selection,
		createModel: (meter) => routeModel(reviewModel, { meter: meterCalls(meter, "skill review") }),
	});

	const work = async (id: number, heading: string, procedure: string) => {
		const requestId = `client:review-smoke:${id}`;
		const request = `${heading} for sample ${id}.`;
		runs.start(requestId, "client");
		const result = await generateText({
			model: routeModel(
				localModel(async ({ prompt }) => {
					const prior = prompt.filter(({ role }) => role === "tool").length;
					if (prior === 0) {
						return call("measure", { step: "observe" });
					}
					if (prior === 1) {
						return call("measure", { step: "compare" });
					}
					return reply(procedure);
				}),
				{ meter: meterCalls(runs.meter(requestId)) },
			),
			prompt: request,
			tools: {
				measure: tool({
					inputSchema: z.object({ step: z.enum(["observe", "compare"]) }),
					execute: ({ step }) => (step === "observe" ? { observed: 4 } : { difference: 0 }),
				}),
			},
			stopWhen: stepCountIs(3),
			maxRetries: 0,
		});
		const toolResults = result.steps.flatMap((step) => step.toolResults);
		check(
			result.text === procedure &&
				JSON.stringify(toolResults.map(({ output }) => output)) ===
					JSON.stringify([{ observed: 4 }, { difference: 0 }]),
		);
		const message = {
			id: `fixture-reply-${id}`,
			role: "assistant" as const,
			parts: [
				...toolResults.map(({ toolName, toolCallId, input, output }) => ({
					type: "dynamic-tool" as const,
					state: "output-available" as const,
					toolName,
					toolCallId,
					input,
					output,
				})),
				{ type: "text" as const, text: result.text },
			],
		};
		check(
			(
				await session.appendMessage({
					id: requestId,
					role: "user",
					parts: [{ type: "text", text: request }],
				})
			).inserted,
		);
		check((await session.appendMessage(message, { parentId: requestId })).inserted);
		runs.finish(requestId, "completed");
		const reviewReply = completedSkillReviewReply(
			{ message, status: "completed", continuation: false },
			result.text,
		);
		check(reviewReply === message.id);
		expectedSource = JSON.stringify({ source: { request, answer: result.text } });
		return { conversation, requestId, reviewReply, text: result.text, waiting: [] };
	};

	const command = (input: string) => skills.ownerCommand(`/skills ${input}`);
	const pending = () => skills.menu().pending.filter(({ name }) => name.startsWith("review-"));
	const nextTask = async (skill: typeof approved, revision?: string) => {
		// Reopen the persisted skill store before the next AI SDK tool loop.
		const current = new Skills(storage.kv);
		const result = await generateText({
			model: localModel(async ({ prompt, tools }) => {
				const step = prompt.at(-1);
				if (step?.role === "user") {
					check(tools?.length === 1 && tools[0]?.name === "skills");
					const system = prompt.find(({ role }) => role === "system");
					const catalog = system?.role === "system" ? system.content : "";
					check(catalog.includes(skill.name) === Boolean(revision));
					check(catalog.includes(skill.description) === Boolean(revision));
					check(!catalog.includes(skill.body));
					return call("skills", { request: { operation: "read", name: skill.name } });
				}
				const part = step?.role === "tool" ? step.content[0] : undefined;
				const output = part?.type === "tool-result" ? part.output : undefined;
				check(output?.type === "json");
				const value = output.value;
				check(value && typeof value === "object");
				if (revision === undefined) {
					check("error" in value && value.error === "No active skill by that name.");
					return reply("No approved procedure.");
				}
				check("revision" in value && value.revision === revision);
				check("procedure" in value && value.procedure === skill.body);
				return reply(value.procedure);
			}),
			system: current.catalog(),
			prompt: "Read the approved procedure for this task.",
			tools: { skills: current.tool() },
			stopWhen: stepCountIs(2),
			maxRetries: 0,
		});
		check(result.text === (revision ? skill.body : "No approved procedure."));
	};

	const calibration = (id: number) => work(id, "Calibrate the scale", rejected.body);
	const audit = (id: number) => work(id, "Audit the dock tally", approved.body);
	const denied = await calibration(1);
	await review.consider(denied);
	check(runs.get(denied.requestId)?.status === "completed");
	check(runs.get(`review:${denied.requestId}`)?.status === "budget");
	check(reviewCount() === 0 && pending().length === 0);

	budget = 20_000;
	const completed = await calibration(2);
	await review.consider(completed);
	const [first, extra] = pending();
	check(first?.name === rejected.name && !extra);
	await nextTask(rejected);
	await review.consider(completed);
	check(reviewCount() === 1 && pending()[0]?.id === first.id);
	await review.consider(await calibration(3));
	check(reviewCount() === 2 && command("pending") === `${rejected.name} ${first.id}`);
	check(command(`reject ${first.id}`) === "Rejected proposal.");
	check(command(`approve ${first.id}`) === "That proposal is no longer pending.");
	await nextTask(rejected);
	await review.consider(await calibration(4));
	check(reviewCount() === 3 && pending().length === 0);

	draft = approved;
	const successful = await audit(5);
	await review.consider(successful);
	const [proposal, extraProposal] = pending();
	check(reviewCount() === 4 && proposal?.name === approved.name && !extraProposal);
	const usageRow = runs.get(`review:${successful.requestId}`);
	check(usageRow?.status === "completed" && usageRow.model === selection.primary);
	check(usageRow.input === usage.inputTokens.total && usageRow.output === usage.outputTokens.total);
	check(command(`review ${proposal.id}`).includes(approved.body));
	await nextTask(approved);
	await review.consider(await audit(6));
	check(reviewCount() === 5 && command("pending") === `${approved.name} ${proposal.id}`);
	check(
		command(`approve ${proposal.id}`) === `Activated ${approved.name} as revision ${proposal.id}.`,
	);
	await nextTask(approved, proposal.id);
	check(skills.usageMenu().find(({ name }) => name === approved.name)?.useCount === 1);
	check(command(`archive ${proposal.id}`).startsWith(`Archived ${approved.name}. `));
	await nextTask(approved);

	// A reset during generation must discard even a valid, otherwise eligible draft.
	draft = {
		name: "review-lens-storage",
		description: "Prepare an inspection lens for storage.",
		body: "Brush dust off the lens. Fit both caps and put it in a padded drawer.",
	};
	resetDuringReview = true;
	await review.consider(await work(7, "Store the inspection lens", draft.body));
	check(reviewCount() === 6 && pending().length === 0);
	await nextTask(draft);
}
