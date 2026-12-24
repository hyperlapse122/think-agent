import { Agent } from "agents";
import { Sessions } from "agents/sessions";
import { Approvals } from "./approvals.ts";
import { Conversations } from "./conversations.ts";
import { TaskList } from "./task-list.ts";
import { Transcript } from "./transcript.ts";

const NAMES = ["smoke-alpha", "smoke-beta"] as const;
const CLEANUP_DELAY_MS = 60_000;
const OWNER_RUN = "client:conversation-smoke";
const BACKGROUND_RUN = "event:conversation-smoke";
const EMPTY_TASKS = "No task list. Ask me to keep a checklist for your work.";
type Message = { id: string; role: "user" | "assistant"; text: string };
type TaskListInput = Parameters<ReturnType<TaskList["tool"]>["execute"]>[0];

export class ConversationSmokeFacet extends Agent<Env> {
	private readonly sessions = new Sessions();
	private readonly transcript = new Transcript(this.ctx.storage.sql);
	private readonly taskList = new TaskList(this.ctx.storage.kv);
	private readonly approvals = new Approvals(
		this.ctx.storage,
		"",
		unsupported,
		unsupported,
		unsupported,
	);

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

	async executeTaskList(run: typeof OWNER_RUN | typeof BACKGROUND_RUN, input: TaskListInput) {
		const result = await this.taskList
			.tool(async () => this.approvals.turnAccess(this.name, run) === "owner")
			.execute(input, { toolCallId: run, messages: [], context: {} });
		if ("revision" in result || "error" in result) {
			return result;
		}
		throw new Error("Unexpected task list tool result");
	}

	taskProgress() {
		return this.taskList.progress();
	}

	async clearMessages() {
		await this.sessions.session().clearMessages();
		this.taskList.clear();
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
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	private pending: Promise<unknown> = Promise.resolve();
	private readonly conversations = new Conversations(this.ctx.storage.sql, {
		open: async (name) => {
			const child = NAMES.find((candidate) => candidate === name);
			if (!child) {
				return unsupported();
			}
			const facet = await this.dynamicAgents.get(ConversationSmokeFacet, child);
			return {
				size: unsupported,
				exportText: unsupported,
				clearMessages: () => facet.clearMessages(),
			};
		},
		unfinished: unsupported,
		dropWork: async () => {},
		reset: (_name, clear) => clear(),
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
		if (!(await (await this.facet(beta)).matches(b, a))) {
			return false;
		}
		return this.exerciseTaskLists(a, b, nonce);
	}

	private async exerciseTaskLists(
		a: ReadonlyArray<Message>,
		b: ReadonlyArray<Message>,
		nonce: string,
	) {
		const [alpha, beta] = NAMES;
		const alphaTask = `Review alpha ${nonce}`;
		const betaTask = `Review beta ${nonce}`;
		await this.conversations.ownerCommand(`/resume ${alpha}`);
		const alphaFacet = await this.facet(alpha);
		const first = await alphaFacet.executeTaskList(OWNER_RUN, {});
		if (!first.revision || first.items?.length !== 0) {
			return false;
		}
		const written = await alphaFacet.executeTaskList(OWNER_RUN, {
			update: { revision: first.revision, items: [{ text: alphaTask, status: "done" }] },
		});
		if (!written.revision || written.revision === first.revision) {
			return false;
		}

		await this.conversations.ownerCommand(`/resume ${beta}`);
		const betaFacet = await this.facet(beta);
		const second = await betaFacet.executeTaskList(OWNER_RUN, {});
		if (!second.revision || second.items?.length !== 0) {
			return false;
		}
		const betaWrite = await betaFacet.executeTaskList(OWNER_RUN, {
			update: { revision: second.revision, items: [{ text: betaTask, status: "in_progress" }] },
		});
		if (!betaWrite.revision || betaWrite.revision === second.revision) {
			return false;
		}

		const betaProgress = `0 of 1 done\nIn progress · ${betaTask}`;
		if ((await betaFacet.taskProgress()) !== betaProgress) {
			return false;
		}
		await this.conversations.ownerCommand(`/resume ${alpha}`);
		const resumed = await this.facet(alpha);
		const backgroundRead = await resumed.executeTaskList(BACKGROUND_RUN, {});
		const backgroundWrite = await resumed.executeTaskList(BACKGROUND_RUN, {
			update: { revision: written.revision, items: [] },
		});
		const denied = "The task list is unavailable for this turn.";
		const staleWrite = await resumed.executeTaskList(OWNER_RUN, {
			update: { revision: first.revision, items: [] },
		});
		if (
			backgroundRead.error !== denied ||
			backgroundRead.revision !== undefined ||
			backgroundRead.items !== undefined ||
			backgroundWrite.error !== denied ||
			staleWrite.error !== "The task list changed. Read it before updating." ||
			(await resumed.taskProgress()) !== `1 of 1 done\nDone · ${alphaTask}`
		) {
			return false;
		}

		await this.conversations.ownerCommand(`/resume ${beta}`);
		await this.conversations.ownerCommand(`/reset ${alpha} confirm`);
		const untouched = await this.facet(beta);
		return (
			(await resumed.taskProgress()) === EMPTY_TASKS &&
			(await resumed.matches([], [...a, ...b])) &&
			(await untouched.taskProgress()) === betaProgress &&
			(await untouched.matches(b, a))
		);
	}
}
