import { Lifecycle } from "agents/lifecycle";
import { Sessions } from "agents/sessions";
import { DurableObject } from "cloudflare:workers";
import { routeModel } from "@h82/models";
import { BudgetError, meterCalls, Runs } from "./runs.ts";
import type { ModelUsage } from "./runs.ts";
import { Transcript } from "./transcript.ts";

const CLEANUP_DELAY_MS = 60_000;
const prices = {
	primary: { input: 20, cached: 2, output: 10 },
	fallback: { input: 10, cached: 1, output: 100 },
};
const mixedModelBreakdown = [
	"",
	"Today's model usage by purpose",
	"chat · fallback: 20.0% cache hit, $0.0006",
	"chat · primary: 10.0% cache hit, $0.0019",
	"chat · unknown: 0.0% cache hit, price unknown",
	"compaction · fallback: no input tokens, $0.0010",
];

export const transcriptStages = [
	"release",
	"reset",
	"alarm",
	"sessions",
	"append",
	"english",
	"korean",
	"absent",
	"usage",
	"parent-budget",
	"daily-budget",
	"budget-recovery",
	"delegated-usage",
	"cleanup",
] as const;
export type TranscriptResult = true | (typeof transcriptStages)[number];

async function checkUsage(runs: Runs) {
	runs.setUp();
	const fixtures: Readonly<Record<string, Array<ModelUsage>>> = {
		mixed: [
			{ model: "primary", input: 10, cached: 10, output: 5 },
			{ model: "fallback", input: 10, cached: 2, output: 5 },
			{ model: "primary", input: 90, cached: 0, output: 5 },
			{ model: "fallback", purpose: "compaction", input: 0, cached: 0, output: 10 },
		],
		unpriced: [{ model: "unknown", input: 10, cached: 0, output: 5 }],
	};
	for (const [id, calls] of Object.entries(fixtures)) {
		runs.start(id, "chat");
		const meter = runs.meter(id);
		for (const usage of calls) {
			const estimate = usage.input + usage.output;
			await meter.admit(estimate);
			await meter.settle(estimate, usage);
		}
		runs.finish(id, "completed");
	}

	const expected = [
		"Today: 139 of 1000 budget tokens, $0.0035 plus calls with no known price",
		...mixedModelBreakdown,
	];
	const report = runs.report(0);
	return (
		report.length === expected.length && expected.every((line, index) => line === report[index])
	);
}

function unexpectedGeneration(): never {
	throw new Error("Denied fixture reached generation");
}

async function blockedBeforeGeneration(runs: Runs, run: string, reason: string) {
	const model = routeModel(
		{
			specificationVersion: "v4",
			provider: "transcript-fixture",
			modelId: "primary",
			supportedUrls: {},
			doGenerate: unexpectedGeneration,
			doStream: unexpectedGeneration,
		},
		{ meter: meterCalls(runs.meter(run)) },
	);
	try {
		// An empty prompt serializes to two characters, which estimates to one token.
		await model.doGenerate({ prompt: [] });
	} catch (error) {
		const row = runs.get(run);
		return (
			error instanceof BudgetError &&
			error.message === reason &&
			row?.status === "budget" &&
			row.stop === reason
		);
	}
	return false;
}

async function checkDelegatedBudget(
	storage: DurableObjectStorage,
	timeZone: string,
): Promise<TranscriptResult> {
	const limits = { run: 500, day: 1000 };
	const runs = new Runs(storage, limits, prices, timeZone);
	const parentLimit = "This run reached its limit of 500 tokens.";
	const dailyLimit = "Today's limit of 1000 tokens is reached.";
	let stage: Exclude<TranscriptResult, true> = "parent-budget";
	try {
		runs.start("parent", "chat");
		runs.start("aborted-child", "delegate", "parent");
		runs.start("settled-child", "delegate", "parent");
		runs.start("parent-denied", "delegate", "parent");
		const settled = runs.meter("settled-child");
		await runs.meter("aborted-child").admit(300);
		await settled.admit(200);
		if (!(await blockedBeforeGeneration(runs, "parent-denied", parentLimit))) {
			return stage;
		}

		stage = "daily-budget";
		runs.start("independent", "client");
		runs.start("daily-denied", "client");
		// 139 settled tokens from the mixed fixture, plus 500 held for the parent.
		await runs.meter("independent").admit(361);
		if (!(await blockedBeforeGeneration(runs, "daily-denied", dailyLimit))) {
			return stage;
		}

		stage = "budget-recovery";
		runs.finish("aborted-child", "aborted");
		await settled.settle(200, { model: "primary", input: 100, cached: 40, output: 20 });
		runs.finish("settled-child", "completed");
		runs.start("replacement-child", "delegate", "parent");
		const replacement = runs.meter("replacement-child");
		// The first settlement weighs 84 tokens. With the independent hold still open,
		// 416 fits both limits exactly only after the aborted child releases its hold.
		await replacement.admit(416);
		await replacement.settle(416, { model: "fallback", input: 50, cached: 20, output: 10 });
		runs.finish("replacement-child", "completed");
		runs.finish("independent", "aborted");

		stage = "delegated-usage";
		await storage.sync();
		const reopened = new Runs(storage, limits, prices, timeZone);
		reopened.setUp();
		const expected = [
			"Today: 265 of 1000 budget tokens, $0.0063 plus calls with no known price",
			...mixedModelBreakdown,
			"delegate · fallback: 40.0% cache hit, $0.0013",
			"delegate · primary: 40.0% cache hit, $0.0015",
		];
		const report = reopened.report(0);
		return report.length === expected.length &&
			expected.every((line, index) => line === report[index]) &&
			reopened.refusal("parent", 374) === undefined &&
			reopened.refusal("parent", 375) === parentLimit
			? true
			: stage;
	} catch {
		return stage;
	}
}

async function exerciseTranscript(
	host: TranscriptSmoke,
	storage: DurableObjectStorage,
): Promise<TranscriptResult> {
	let stage: Exclude<TranscriptResult, true> = "sessions";
	try {
		const sessions = new Sessions();
		await new Lifecycle(host).use(sessions).start();
		const session = sessions.session();
		const transcript = new Transcript(storage.sql);
		stage = "append";
		const nonce = crypto.randomUUID();
		const english = `smoke-${nonce}`;
		const korean = `검색표식${nonce.replaceAll("-", "")}꽃`;
		const userText = `Placed ${english} in the fixture.`;
		const assistantText = `합성 ${korean}을 확인했습니다.`;
		const user = await session.appendMessage({
			id: "smoke-user",
			role: "user",
			parts: [{ type: "text", text: userText }],
		});
		const assistant = await session.appendMessage({
			id: "smoke-assistant",
			role: "assistant",
			parts: [{ type: "text", text: assistantText }],
		});
		if (!user.inserted || !assistant.inserted) {
			return stage;
		}
		stage = "english";
		const englishMatches = transcript.search(english.toUpperCase(), 2);
		const [first] = englishMatches;
		if (
			englishMatches.length !== 1 ||
			first?.role !== "user" ||
			first.text !== userText ||
			first.before !== undefined ||
			first.after !== `assistant: ${assistantText}`
		) {
			return stage;
		}

		stage = "korean";
		const koreanMatches = transcript.search(korean, 2);
		const [second] = koreanMatches;
		if (
			koreanMatches.length !== 1 ||
			second?.role !== "assistant" ||
			second.text !== assistantText ||
			second.before !== `user: ${userText}` ||
			second.after !== undefined
		) {
			return stage;
		}

		stage = "absent";
		if (transcript.search(`absent-${nonce}`, 2).length !== 0) {
			return stage;
		}
		stage = "usage";
		// Keep both usage fixtures on one reporting day near UTC midnight.
		const timeZone = new Date().getUTCHours() === 23 ? "Asia/Seoul" : "UTC";
		const runs = new Runs(storage, { run: 1000, day: 1000 }, prices, timeZone);
		if (!(await checkUsage(runs))) {
			return stage;
		}
		return await checkDelegatedBudget(storage, timeZone);
	} catch {
		return stage;
	}
}

export class TranscriptSmoke extends DurableObject<Pick<Env, "RELEASE_SHA">> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	async check(release: string): Promise<TranscriptResult> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return "release";
		}
		return this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			let stage: Exclude<TranscriptResult, true> = "reset";
			try {
				await storage.deleteAll();
				stage = "alarm";
				await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
				try {
					return await exerciseTranscript(this, storage);
				} finally {
					stage = "cleanup";
					await storage.deleteAll();
				}
			} catch {
				return stage;
			}
		});
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
	}
}
