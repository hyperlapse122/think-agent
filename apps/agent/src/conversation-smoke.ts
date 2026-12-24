import { Agent } from "agents";
import { Sessions } from "agents/sessions";
import { Conversations } from "./conversations.ts";
import { Transcript } from "./transcript.ts";

const NAMES = ["smoke-alpha", "smoke-beta"] as const;
const CLEANUP_DELAY_MS = 60_000;
type Message = { id: string; role: "user" | "assistant"; text: string };

export class ConversationSmokeFacet extends Agent<Env> {
	private readonly sessions = new Sessions();
	private readonly transcript = new Transcript(this.ctx.storage.sql);

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.lifecycle.use(this.sessions);
	}

	async append({ id, role, text }: Message) {
		const { inserted } = await this.sessions.session().appendMessage({
			id,
			role,
			parts: [{ type: "text", text }],
		});
		return inserted;
	}

	async matches(expected: ReadonlyArray<Message>, absent: ReadonlyArray<Message>) {
		const history = await this.sessions.session().getHistory();
		return (
			history.length === expected.length &&
			expected.every(({ id, role, text }, index) => {
				const entry = history[index];
				const part = entry?.parts[0];
				const [match, extra] = this.transcript.search(text, 2);
				return (
					entry?.id === id &&
					entry.role === role &&
					entry.parts.length === 1 &&
					part?.type === "text" &&
					part.text === text &&
					match?.role === role &&
					match.text === text &&
					extra === undefined
				);
			}) &&
			absent.every(({ text }) => this.transcript.search(text, 2).length === 0)
		);
	}
}

function unsupported(): never {
	throw new Error("Unsupported conversation command in smoke fixture");
}

export class ConversationSmoke extends Agent<Env> {
	private pending: Promise<unknown> = Promise.resolve();
	private readonly conversations = new Conversations(this.ctx.storage.sql, {
		open: unsupported,
		unfinished: unsupported,
		dropWork: unsupported,
		reset: unsupported,
		erase: unsupported,
		sendFile: unsupported,
	});

	async run(release: string): Promise<boolean> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.serialize(async () => {
			await this.ctx.storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
			try {
				await this.clearFixture();
				this.conversations.setUp();
				return await this.exercise();
			} finally {
				await this.clearFixture();
				await this.ctx.storage.deleteAlarm();
			}
		});
	}

	override async alarm() {
		await this.serialize(() => this.clearFixture());
	}

	private serialize<T>(work: () => Promise<T>) {
		const result = this.pending.then(work);
		this.pending = result.catch(() => {});
		return result;
	}

	private async clearFixture() {
		for (const name of NAMES) {
			if (this.dynamicAgents.has(ConversationSmokeFacet, name)) {
				await this.dynamicAgents.delete(ConversationSmokeFacet, name);
			}
		}
		this.ctx.storage.sql.exec(`
			DROP TABLE IF EXISTS conversations;
			DROP TABLE IF EXISTS conversation_starts;
			DROP TABLE IF EXISTS conversation_routes;
			DROP TABLE IF EXISTS conversation_resets;
		`);
	}

	private async facet(name: (typeof NAMES)[number], message?: string) {
		const target = this.conversations.replyTarget(message, ConversationSmokeFacet);
		if (target.target !== "subagent" || target.name !== name) {
			throw new Error("Unexpected conversation target");
		}
		return this.dynamicAgents.get(target.agentClass, target.name);
	}

	private async exercise() {
		const [alpha, beta] = NAMES;
		const nonce = crypto.randomUUID();
		const turn = (name: string) =>
			[
				{ id: name, role: "user", text: `${name}-prompt-${nonce}` },
				{ id: `${name}-reply`, role: "assistant", text: `${name}-reply-${nonce}` },
			] as const satisfies ReadonlyArray<Message>;
		const a = turn(alpha);
		const b = turn(beta);

		await this.conversations.ownerCommand(`/new ${alpha}`);
		this.conversations.route(a[0].id);
		if (!(await (await this.facet(alpha)).append(a[0]))) {
			return false;
		}

		await this.conversations.ownerCommand(`/new ${beta}`);
		this.conversations.route(b[0].id);
		const selectedBeta = await this.facet(beta);
		if (!(await selectedBeta.matches([], a)) || !(await selectedBeta.append(b[0]))) {
			return false;
		}
		// Resolve the delayed reply by the message ID, after opening another conversation.
		if (!(await (await this.facet(alpha, a[0].id)).append(a[1]))) {
			return false;
		}
		if (!(await (await this.facet(beta)).matches([b[0]], a))) {
			return false;
		}

		await this.conversations.ownerCommand(`/resume ${alpha}`);
		if (!(await (await this.facet(beta, b[0].id)).append(b[1]))) {
			return false;
		}
		if (!(await (await this.facet(alpha)).matches(a, b))) {
			return false;
		}

		await this.conversations.ownerCommand(`/resume ${beta}`);
		return (await this.facet(beta)).matches(b, a);
	}
}
