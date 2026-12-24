import { Lifecycle } from "agents/lifecycle";
import { Sessions } from "agents/sessions";
import { DurableObject } from "cloudflare:workers";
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
	"cleanup",
] as const;
export type TranscriptResult = true | (typeof transcriptStages)[number];

async function exerciseTranscript(
	host: TranscriptSmoke,
	sql: SqlStorage,
): Promise<TranscriptResult> {
	let stage: Exclude<TranscriptResult, true> = "sessions";
	try {
		const sessions = new Sessions();
		await new Lifecycle(host).use(sessions).start();
		const session = sessions.session();
		const transcript = new Transcript(sql);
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
		return transcript.search(`absent-${nonce}`, 2).length === 0 ? true : stage;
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
					return await exerciseTranscript(this, storage.sql);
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
