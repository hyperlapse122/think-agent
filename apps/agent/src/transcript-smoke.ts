import { Lifecycle } from "agents/lifecycle";
import { Sessions } from "agents/sessions";
import type { Session } from "agents/sessions";
import { DurableObject } from "cloudflare:workers";
import { Transcript } from "./transcript.ts";

const CLEANUP_DELAY_MS = 60_000;

async function exerciseTranscript(session: Session, transcript: Transcript) {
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
		return false;
	}

	const englishMatches = transcript.search(english.toUpperCase(), 2);
	const koreanMatches = transcript.search(korean, 2);
	const [first] = englishMatches;
	const [second] = koreanMatches;
	return (
		englishMatches.length === 1 &&
		first?.role === "user" &&
		first.text === userText &&
		first.before === undefined &&
		first.after === `assistant: ${assistantText}` &&
		koreanMatches.length === 1 &&
		second?.role === "assistant" &&
		second.text === assistantText &&
		second.before === `user: ${userText}` &&
		second.after === undefined &&
		transcript.search(`absent-${nonce}`, 2).length === 0
	);
}

export class TranscriptSmoke extends DurableObject<Pick<Env, "RELEASE_SHA">> {
	async run(release: string): Promise<boolean> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			try {
				await storage.deleteAll();
				// Arm cleanup before Sessions initializes SQLite.
				await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
				try {
					const sessions = new Sessions();
					await new Lifecycle(this).use(sessions).start();
					return await exerciseTranscript(sessions.session(), new Transcript(storage.sql));
				} finally {
					await storage.deleteAll();
				}
			} catch {
				return false;
			}
		});
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
	}
}
