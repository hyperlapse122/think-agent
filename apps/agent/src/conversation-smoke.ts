import type { TurnContext } from "@cloudflare/think";
import { Agent } from "agents";
import type { LanguageModel } from "ai";
import { Approvals } from "./approvals.ts";
import { Chat } from "./chat.ts";
import type { EndedTurn } from "./chat.ts";
import { Conversations } from "./conversations.ts";
import { containsCredential, CREDENTIAL_BLOCKED } from "./credential-filter.ts";
import {
	clearCommandRoutingFixture,
	COMMAND_ROUTING_SMOKE,
	exerciseCommandRouting,
} from "./command-routing-smoke.ts";
import { clearDeliverySafetyFixture, exerciseDeliverySafety } from "./delivery-safety-smoke.ts";
import { waitFor } from "./delegated-edit-smoke.ts";
import type { Outgoing } from "./deliveries.ts";
import { exerciseGoalRuns } from "./goal-run-smoke.ts";
import { clearGoalFixture, exerciseGoals } from "./goal-smoke.ts";
import { clearMonitorHistoryFixture, exerciseMonitorHistory } from "./monitor-history-smoke.ts";
import { OwnerSearch } from "./owner-search.ts";
import {
	exerciseReportProposal,
	REPORT_PROPOSAL_SMOKE,
	ReportProposalSmokeFacet,
} from "./report-proposal-smoke.ts";
import { Runs } from "./runs.ts";
import type { RunStatus } from "./runs.ts";
import type { TaskList } from "./task-list.ts";
import type { Reply } from "./telegram.ts";
import { originOf, settleTurnResponse } from "./turn-response.ts";
import { clearWebPolicyFixture, exerciseWebPolicy } from "./web-policy-smoke.ts";

const NAMES = ["smoke-alpha", "smoke-beta"] as const;
const CLEANUP_DELAY_SECONDS = 60;
const OWNER_RUN = "client:conversation-smoke";
const BACKGROUND_RUN = "event:conversation-smoke";
const ACTIVE_RUN = "event:reset-active";
const OTHER_RUN = "event:reset-other";
const COMPLETED_RUN = "client:reset-completed";
const RETRY_RUN = "event:reset-retry";
const TURN_TIMEOUT_MS = 5000;
const EMPTY_TASKS = "No task list. Ask me to keep a checklist for your work.";
const SEARCH_QUERY = "배포";
const SEARCH_UNAVAILABLE = "This result is no longer available. Send /search again.";
type Message = { id: string; role: "user" | "assistant"; text: string };
type TaskListInput = Parameters<ReturnType<TaskList["tool"]>["execute"]>[0];
type LocalModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type ModelChunk =
	Awaited<ReturnType<LocalModel["doStream"]>>["stream"] extends ReadableStream<infer Chunk>
		? Chunk
		: never;

function resetModel(hold?: (signal: AbortSignal) => void): LocalModel {
	return {
		specificationVersion: "v4",
		provider: "local",
		modelId: "conversation-reset-smoke",
		supportedUrls: {},
		doGenerate: unsupported,
		async doStream({ abortSignal }) {
			return {
				stream: new ReadableStream<ModelChunk>({
					start(controller) {
						controller.enqueue({ type: "stream-start", warnings: [] });
						if (hold) {
							if (!abortSignal) {
								throw new Error("Missing reset smoke abort signal");
							}
							hold(abortSignal);
							// Release the scheduler if an interrupted probe never reaches reset.
							const stop = AbortSignal.any([abortSignal, AbortSignal.timeout(10_000)]);
							if (stop.aborted) {
								controller.error(stop.reason);
							} else {
								stop.addEventListener("abort", () => controller.error(stop.reason), { once: true });
							}
							return;
						}
						controller.enqueue({ type: "text-start", id: "local" });
						controller.enqueue({ type: "text-delta", id: "local", delta: "Synthetic reply" });
						controller.enqueue({ type: "text-end", id: "local" });
						controller.enqueue({
							type: "finish",
							finishReason: { unified: "stop", raw: undefined },
							usage: {
								inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
								outputTokens: { total: 1, text: 1, reasoning: 0 },
							},
						});
						controller.close();
					},
				}),
			};
		},
	};
}

function searchHits(reply: Reply) {
	if (typeof reply === "string" || !reply.transcript) {
		return [];
	}
	const [heading, ...sections] = reply.text.split("\n\n");
	const footer = sections.pop();
	return heading === "Matches · newest first" &&
		footer === "Send a /search_view command above to read nearby messages. Results last 10 minutes."
		? sections
		: [];
}

function searchCommand(hit: string | undefined, name: string, text: string) {
	const [heading, command, excerpt, extra] = hit?.split("\n") ?? [];
	if (
		heading?.startsWith(`${name} · `) &&
		heading.endsWith(" UTC · You") &&
		excerpt === text &&
		extra === undefined &&
		command &&
		/^\/search_view [a-f\d]{12} [12]$/u.test(command)
	) {
		return command;
	}
}

export class ConversationSmokeFacet extends Chat {
	private held?: { run: string; signal: AbortSignal };
	private readonly approvals = new Approvals(
		this.ctx.storage,
		"",
		unsupported,
		unsupported,
		unsupported,
	);

	constructor(ctx: DurableObjectState) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Keep all live bindings out of the fixture.
		super(ctx, Object.freeze({}) as Env);
	}

	get conversation() {
		return this.name;
	}

	protected hub(): never {
		return unsupported();
	}

	protected block() {
		return "";
	}

	protected override async askAgain() {}

	override configureContext() {
		return [];
	}

	override getTools() {
		return {};
	}

	override getActions() {
		return {};
	}

	override getModel() {
		return resetModel();
	}

	override async beforeTurn({ requestId }: TurnContext) {
		if (!requestId) {
			return unsupported();
		}
		await (await this.parentAgent(ConversationSmoke)).startResetRun(requestId);
		const hold = (signal: AbortSignal) => {
			this.held = { run: requestId, signal };
		};
		return { model: resetModel(requestId === COMPLETED_RUN ? undefined : hold), maxSteps: 1 };
	}

	override async onChatResponse({ requestId, status }: Parameters<Chat["onChatResponse"]>[0]) {
		await (await this.parentAgent(ConversationSmoke)).finishResetRun(requestId, status);
	}

	protected override async finishClearedRun(run: string) {
		await (await this.parentAgent(ConversationSmoke)).finishResetRun(run, "aborted");
	}

	async resetSnapshot() {
		return {
			active: this.currentRun(),
			held: this.held?.run,
			aborted: this.held?.signal.aborted,
			pending: (await this.harness.session().pending()).length,
			history: (await this.session.getHistory()).length,
		};
	}

	async append({ id, role, text }: Message) {
		const { inserted } = await this.session.appendMessage({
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

	findOwnerMessages(query: string) {
		return this.transcript.ownerSearch(this.session.sessionId, query, containsCredential);
	}

	readOwnerMessages(id: string, seq: number, at: number, page: number) {
		return this.transcript.ownerWindow(
			this.session.sessionId,
			id,
			seq,
			at,
			page,
			containsCredential,
		);
	}

	async matches(expected: ReadonlyArray<Message>, absent: ReadonlyArray<Message>) {
		const history = await this.session.getHistory();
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
	private readonly runs = this.openResetLedger();
	private readonly approvals = new Approvals(
		this.ctx.storage,
		"",
		unsupported,
		unsupported,
		unsupported,
	);
	private readonly conversations = new Conversations(this.ctx.storage.sql, {
		open: async (name) => {
			const facet = await this.openFacet(name);
			return {
				size: unsupported,
				exportText: unsupported,
				clearMessages: () => facet.clearMessages(),
			};
		},
		unfinished: unsupported,
		dropWork: async () => {},
		reset: async (name, clear) => {
			this.approvals.beginMcpReset(name);
			try {
				await clear();
			} finally {
				this.approvals.endMcpReset(name);
			}
		},
		erase: unsupported,
		sendFile: unsupported,
	});
	private readonly ownerSearch = new OwnerSearch(this.ctx.storage.kv, "conversation-smoke", {
		names: () => this.conversations.names().filter((name) => this.hasFacet(name)),
		has: (name) => this.hasFacet(name),
		epoch: (name) => (this.hasFacet(name) ? this.approvals.mcpEpoch(name) : undefined),
		find: async (name, query) => (await this.openFacet(name)).findOwnerMessages(query),
		view: async (name, ...position) => (await this.openFacet(name)).readOwnerMessages(...position),
		displayName: (name) => name,
	});

	private hasFacet(name: string) {
		return this.conversations.has(name) && this.dynamicAgents.has(ConversationSmokeFacet, name);
	}

	private openFacet(name: string) {
		if (!NAMES.some((candidate) => candidate === name)) {
			return unsupported();
		}
		return this.dynamicAgents.get(ConversationSmokeFacet, name);
	}

	private openResetLedger() {
		return new Runs(this.ctx.storage, { run: 1000, day: 1000 }, {}, "UTC");
	}

	startResetRun(run: string) {
		this.runs.start(run, originOf(run));
	}

	finishResetRun(run: string, status: RunStatus) {
		this.runs.finish(run, status);
	}

	async run(release: string): Promise<boolean> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.serialize(async () => {
			const cleanup = await this.schedule(CLEANUP_DELAY_SECONDS, "clearInterruptedFixture", null);
			try {
				await this.clearFixture();
				this.conversations.setUp();
				this.approvals.setUp();
				this.runs.setUp();
				return (await this.exercise()) && (await this.exerciseActiveReset());
			} catch {
				return false;
			} finally {
				await this.clearFixture();
				await this.cancelSchedule(cleanup.id);
			}
		});
	}

	async runGoals(release: string) {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.serialize(async () => {
			const cleanup = await this.schedule(CLEANUP_DELAY_SECONDS, "clearInterruptedFixture", null);
			try {
				await this.clearFixture();
				return (
					(await exerciseGoals(this.ctx.storage, this.approvals)) &&
					(await exerciseGoalRuns(this.ctx.storage, this.env, this.approvals))
				);
			} catch {
				return false;
			} finally {
				await this.clearFixture();
				await this.cancelSchedule(cleanup.id);
			}
		});
	}

	async runWebPolicy(release: string) {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.serialize(async () => {
			const { storage } = this.ctx;
			const cleanup = await this.schedule(CLEANUP_DELAY_SECONDS, "clearInterruptedFixture", null);
			try {
				clearWebPolicyFixture(storage);
				return await exerciseWebPolicy(storage);
			} catch {
				return false;
			} finally {
				clearWebPolicyFixture(storage);
				await this.cancelSchedule(cleanup.id);
			}
		});
	}

	async runMonitorHistory(release: string) {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.serialize(async () => {
			const { storage } = this.ctx;
			const cleanup = await this.schedule(
				CLEANUP_DELAY_SECONDS,
				"clearInterruptedMonitorHistory",
				null,
			);
			try {
				clearMonitorHistoryFixture(storage);
				return await exerciseMonitorHistory(storage);
			} catch {
				return false;
			} finally {
				clearMonitorHistoryFixture(storage);
				await this.cancelSchedule(cleanup.id);
			}
		});
	}

	async runCommandRouting(release: string) {
		if (!release || release !== this.env.RELEASE_SHA || this.name !== COMMAND_ROUTING_SMOKE) {
			return false;
		}
		return this.serialize(async () => {
			const { storage } = this.ctx;
			const cleanup = await this.schedule(
				CLEANUP_DELAY_SECONDS,
				"clearInterruptedCommandRouting",
				null,
			);
			let passed: boolean;
			let cancelled: boolean;
			try {
				clearCommandRoutingFixture(storage);
				passed = await exerciseCommandRouting(storage);
			} catch {
				passed = false;
			} finally {
				clearCommandRoutingFixture(storage);
				cancelled = await this.cancelSchedule(cleanup.id);
			}
			return passed && cancelled;
		});
	}

	async clearInterruptedCommandRouting() {
		if (this.name === COMMAND_ROUTING_SMOKE) {
			await this.serialize(async () => clearCommandRoutingFixture(this.ctx.storage));
		}
	}

	async runReportProposal(release: string) {
		if (!release || release !== this.env.RELEASE_SHA || this.name !== REPORT_PROPOSAL_SMOKE) {
			return false;
		}
		return this.serialize(async () => {
			const cleanup = await this.schedule(
				CLEANUP_DELAY_SECONDS,
				"clearInterruptedReportProposal",
				null,
			);
			let passed = false;
			try {
				await this.clearReportProposal();
				passed = await exerciseReportProposal(
					() => this.dynamicAgents.get(ReportProposalSmokeFacet, REPORT_PROPOSAL_SMOKE),
					() => this.dynamicAgents.abort(ReportProposalSmokeFacet, REPORT_PROPOSAL_SMOKE),
				);
			} catch {
				passed = false;
			} finally {
				await this.clearReportProposal();
				passed = (await this.cancelSchedule(cleanup.id)) && passed;
			}
			return passed;
		});
	}

	async clearInterruptedReportProposal() {
		if (this.name === REPORT_PROPOSAL_SMOKE) {
			await this.serialize(() => this.clearReportProposal());
		}
	}

	private async clearReportProposal() {
		if (this.dynamicAgents.has(ReportProposalSmokeFacet, REPORT_PROPOSAL_SMOKE)) {
			await this.dynamicAgents.delete(ReportProposalSmokeFacet, REPORT_PROPOSAL_SMOKE);
		}
	}

	async runDeliverySafety(release: string) {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.serialize(async () => {
			const { storage } = this.ctx;
			const cleanup = await this.schedule(
				CLEANUP_DELAY_SECONDS,
				"clearInterruptedDeliverySafety",
				null,
			);
			try {
				clearDeliverySafetyFixture(storage);
				return await exerciseDeliverySafety(storage);
			} catch {
				return false;
			} finally {
				clearDeliverySafetyFixture(storage);
				await this.cancelSchedule(cleanup.id);
			}
		});
	}

	async clearInterruptedDeliverySafety() {
		await this.serialize(async () => clearDeliverySafetyFixture(this.ctx.storage));
	}

	async clearInterruptedMonitorHistory() {
		await this.serialize(async () => clearMonitorHistoryFixture(this.ctx.storage));
	}

	async clearInterruptedFixture() {
		await this.serialize(() => this.clearFixture());
	}

	private serialize<T>(work: () => Promise<T>) {
		const result = this.pending.then(work);
		this.pending = result.catch(() => {});
		return result;
	}

	private async clearFixture() {
		clearGoalFixture(this.ctx.storage);
		clearWebPolicyFixture(this.ctx.storage);
		const { kv } = this.ctx.storage;
		for (const prefix of ["owner-transcript-search:", "mcp:epoch:"]) {
			for (const [key] of Array.from(kv.list({ prefix }))) {
				kv.delete(key);
			}
		}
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
			DROP TABLE IF EXISTS approvals;
			DROP TABLE IF EXISTS mcp_approval_grants;
			DROP TABLE IF EXISTS goal_executions;
			DROP TABLE IF EXISTS deliveries;
			DROP TABLE IF EXISTS run_model_usage;
			DROP TABLE IF EXISTS report_run_budgets;
			DROP TABLE IF EXISTS runs;
		`);
	}

	private async exerciseActiveReset() {
		const [alpha, beta] = NAMES;
		const target = await this.openFacet(alpha);
		const other = await this.openFacet(beta);
		const deadline = Date.now() + TURN_TIMEOUT_MS;
		await target.startTurn(COMPLETED_RUN, "Complete a synthetic turn.");
		const completed = await waitFor(
			async () => this.runs.get(COMPLETED_RUN),
			(row) => row?.status === "completed" && row.ended !== null,
			deadline,
		);
		this.startResetRun(OTHER_RUN);
		const unrelated = this.runs.get(OTHER_RUN);
		const otherBefore = await other.resetSnapshot();
		await target.startTurn(ACTIVE_RUN, "Hold this synthetic turn until reset.");
		await waitFor(
			() => target.resetSnapshot(),
			({ active, held, aborted }) =>
				active === ACTIVE_RUN && held === ACTIVE_RUN && aborted === false,
			deadline,
		);
		const running = this.runs.get(ACTIVE_RUN);
		if (running?.status !== "running" || running.ended !== null) {
			return false;
		}
		const selection = this.conversations.selection();
		const before = Date.now();
		if (
			selection.name !== beta ||
			(await this.conversations.ownerCommand(`/reset ${alpha} confirm`)) !==
				`${alpha} is empty now.` ||
			!this.matchesSelection(selection)
		) {
			return false;
		}
		const aborted = this.runs.get(ACTIVE_RUN);
		if (aborted?.status !== "aborted" || aborted.ended === null || aborted.ended < before) {
			return false;
		}
		if (!(await target.resetSnapshot()).aborted) {
			return false;
		}

		await this.ctx.storage.sync();
		this.dynamicAgents.abort(ConversationSmokeFacet, alpha);
		await this.conversations.ownerCommand(`/resume ${alpha}`);
		const reopened = await (await this.facet(alpha)).resetSnapshot();
		const sibling = await other.resetSnapshot();
		const ledger = this.openResetLedger();
		const prior = ledger.get(COMPLETED_RUN);
		const untouched = ledger.get(OTHER_RUN);
		return (
			reopened.held === undefined &&
			reopened.active === "" &&
			reopened.pending === 0 &&
			reopened.history === 0 &&
			sibling.history === otherBefore.history &&
			prior?.status === "completed" &&
			prior.ended === completed?.ended &&
			untouched?.status === "running" &&
			untouched.started === unrelated?.started &&
			untouched.ended === null &&
			(await this.exerciseResetResponses(ledger, aborted.ended))
		);
	}

	private async exerciseResetResponses(runs: Runs, abortedAt: number) {
		const [alpha, beta] = NAMES;
		const late: EndedTurn = {
			conversation: alpha,
			requestId: ACTIVE_RUN,
			status: "completed",
			text: "Synthetic late reply",
			reviewReply: "Synthetic late review",
			waiting: [
				{
					run: ACTIVE_RUN,
					action: "memory_admin",
					executionId: "smoke-late-approval",
					summary: "Synthetic late approval",
					input: "{}",
				},
			],
		};
		const silent = {
			runs,
			review: unsupported,
			askForApprovals: unsupported,
			isFileEditContinuation: (conversation: string, run: string) =>
				this.approvals.isFileEditContinuation(conversation, run),
			say: unsupported,
			monitorNotBefore: unsupported,
		};
		// Think drops the response hook during reset. Inject its input after reopening the facet.
		await settleTurnResponse(late, undefined, silent);
		const noAnswer = { ...late, text: "", waiting: [], reviewReply: undefined };
		await settleTurnResponse(noAnswer, undefined, silent);
		await settleTurnResponse({ ...noAnswer, status: "error" }, "Synthetic late error", silent);
		const aborted = runs.get(ACTIVE_RUN);
		if (aborted?.status !== "aborted" || aborted.ended !== abortedAt) {
			return false;
		}

		const sibling = {
			...late,
			conversation: beta,
			requestId: OTHER_RUN,
			text: "Synthetic sibling reply",
			reviewReply: "Synthetic sibling review",
			waiting: late.waiting.map((entry) => ({ ...entry, run: OTHER_RUN })),
		};
		const calls: Array<string> = [];
		await settleTurnResponse(sibling, undefined, {
			...silent,
			review: ({ conversation, requestId, reviewReply }) => {
				calls.push(`review:${conversation}:${requestId}:${reviewReply}`);
			},
			askForApprovals: async (conversation, waiting) => {
				calls.push(`approvals:${conversation}:${waiting.map(({ run }) => run).join(",")}`);
			},
			say: async (conversation, { kind, key, text }) => {
				calls.push(`delivery:${conversation}:${kind}:${key}:${text}`);
			},
		});
		return (
			calls.join("\n") ===
				[
					`review:${beta}:${OTHER_RUN}:${sibling.reviewReply}`,
					`approvals:${beta}:${OTHER_RUN}`,
					`delivery:${beta}:turn:turn:${OTHER_RUN}:${sibling.text}`,
				].join("\n") &&
			runs.get(OTHER_RUN)?.status === "completed" &&
			(await this.exerciseDeliveryRetry(runs))
		);
	}

	private async exerciseDeliveryRetry(runs: Runs) {
		const [conversation] = NAMES;
		const turn: EndedTurn = {
			conversation,
			requestId: RETRY_RUN,
			status: "completed",
			text: "Synthetic retried reply",
			waiting: [],
		};
		const interrupted = new Error("Synthetic delivery interrupted");
		let attempts = 0;
		const effects = {
			runs,
			review: unsupported,
			askForApprovals: async () => {},
			isFileEditContinuation: unsupported,
			monitorNotBefore: unsupported,
			say: async (target: string, message: Outgoing) => {
				if (
					target !== conversation ||
					message.key !== `turn:${RETRY_RUN}` ||
					message.kind !== "turn" ||
					message.text !== turn.text
				) {
					return unsupported();
				}
				if (++attempts === 1) {
					throw interrupted;
				}
			},
		};
		runs.start(RETRY_RUN, "event");
		try {
			await settleTurnResponse(turn, undefined, effects);
			return false;
		} catch (error) {
			if (error !== interrupted) {
				throw error;
			}
		}
		const completed = runs.get(RETRY_RUN);
		if (completed?.status !== "completed" || completed.ended === null) {
			return false;
		}
		await this.ctx.storage.sync();
		const reopened = this.openResetLedger();
		await settleTurnResponse(turn, undefined, { ...effects, runs: reopened });
		const retried = reopened.get(RETRY_RUN);
		return attempts === 2 && retried?.status === "completed" && retried.ended === completed.ended;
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
				{ id: name, role: "user", text: `${name}-prompt-${nonce} 배포를` },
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
		return this.exerciseTaskListsAndReset(a, b, nonce);
	}

	private async exerciseTaskListsAndReset(
		a: readonly [Message, Message],
		b: readonly [Message, Message],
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
		const selection = this.conversations.selection();
		const view = await this.exerciseOwnerSearch(resumed, a, b, nonce);
		if (!view || selection.name !== beta || !this.matchesSelection(selection)) {
			return false;
		}
		await this.conversations.ownerCommand(`/reset ${alpha} confirm`);
		const untouched = await this.facet(beta);
		if (
			(await resumed.taskProgress()) !== EMPTY_TASKS ||
			!(await resumed.matches([], [...a, ...b])) ||
			(await untouched.taskProgress()) !== betaProgress ||
			!(await untouched.matches(b, a))
		) {
			return false;
		}
		// Reuse the anchor ID at the same position in the cleared session.
		const replacement = { ...a[0], text: `replacement-${nonce} 배포를` };
		return (
			(await resumed.append(replacement)) &&
			(await this.ownerSearch.view(view)) === SEARCH_UNAVAILABLE &&
			this.matchesSelection(selection)
		);
	}

	private matchesSelection(expected: ReturnType<Conversations["selection"]>) {
		const current = this.conversations.selection();
		return current.name === expected.name && current.opened === expected.opened;
	}

	private async exerciseOwnerSearch(
		facet: Pick<ConversationSmokeFacet, "append">,
		a: readonly [Message, Message],
		b: readonly [Message, Message],
		nonce: string,
	) {
		const [alpha, beta] = NAMES;
		const credential = `credential-${nonce} 배포를 ${"x".repeat(400)} password=smoke-only-${nonce}`;
		const newer = `newer-${nonce}`;
		if (
			!(await facet.append({ id: "credential", role: "user", text: credential })) ||
			!(await facet.append({ id: "newer", role: "assistant", text: newer }))
		) {
			return;
		}
		const selection = this.conversations.selection();
		const hits = searchHits(await this.ownerSearch.find(SEARCH_QUERY, 1));
		if (
			hits.length !== 2 ||
			!hits.some((hit) => searchCommand(hit, alpha, a[0].text)) ||
			!hits.some((hit) => searchCommand(hit, beta, b[0].text)) ||
			!this.matchesSelection(selection)
		) {
			return;
		}

		const scoped = searchHits(await this.ownerSearch.find(`--in ${alpha} ${SEARCH_QUERY}`, 2));
		const command = searchCommand(scoped[0], alpha, a[0].text);
		if (scoped.length !== 1 || !command?.endsWith(" 1") || !this.matchesSelection(selection)) {
			return;
		}
		const view = command.slice("/search_view ".length);
		const context = await this.ownerSearch.view(view);
		if (
			typeof context === "string" ||
			!context.transcript ||
			!this.matchesSelection(selection) ||
			context.text !==
				[
					`${alpha} · match 1`,
					`Match · You\n${a[0].text}`,
					`Assistant\n${a[1].text}`,
					`You\n${CREDENTIAL_BLOCKED}`,
					`Newer: ${command} 1`,
				].join("\n\n")
		) {
			return;
		}
		const page = await this.ownerSearch.view(`${view} 1`);
		if (
			typeof page !== "string" &&
			page.transcript &&
			this.matchesSelection(selection) &&
			page.text ===
				[
					`${alpha} · match 1 · newer messages`,
					`Assistant\n${newer}`,
					`Back to match: ${command}`,
				].join("\n\n")
		) {
			return view;
		}
	}
}
