import { Lifecycle } from "agents/lifecycle";
import { Sessions } from "agents/sessions";
import { DurableObject } from "cloudflare:workers";
import { Runs } from "./runs.ts";
import type { ModelUsage } from "./runs.ts";
import { Transcript } from "./transcript.ts";

const CLEANUP_DELAY_MS = 60_000;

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
	"cleanup",
] as const;
export type TranscriptResult = true | (typeof transcriptStages)[number];

async function checkUsage(storage: DurableObjectStorage) {
	const prices = {
		primary: { input: 20, cached: 2, output: 10 },
		fallback: { input: 10, cached: 1, output: 100 },
	};
	// Keep the fixture on one reporting day even if Deploy runs near UTC midnight.
	const timeZone = new Date().getUTCHours() === 23 ? "Asia/Seoul" : "UTC";
	const runs = new Runs(storage, { run: 1000, day: 1000 }, prices, timeZone);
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
		"",
		"Today's model usage by purpose",
		"chat · fallback: 20.0% cache hit, $0.0006",
		"chat · primary: 10.0% cache hit, $0.0019",
		"chat · unknown: 0.0% cache hit, price unknown",
		"compaction · fallback: no input tokens, $0.0010",
	];
	const report = runs.report(0);
	return (
		report.length === expected.length && expected.every((line, index) => line === report[index])
	);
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
		return (await checkUsage(storage)) ? true : stage;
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
