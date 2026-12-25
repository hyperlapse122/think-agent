import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import type { ThinkScheduledTasks, TurnContext } from "@cloudflare/think";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import type { Schedule } from "agents";
import type { TaskStep } from "agents/tasks";
import { asSchema } from "ai";
import type { ToolSet } from "ai";
import { approvalChoice, Approvals } from "./approvals.ts";
import type { ApprovalDecision } from "./approvals.ts";
import { BrowserSessions } from "./browser.ts";
import type { BrowserRequest } from "./browser.ts";
import { classifyCapabilityGap } from "./capability-gap.ts";
import { fileCapabilityIssue } from "./capability-issues.ts";
import { Chat, COMPACT_AFTER_TOKENS, MAIN } from "./chat.ts";
import type {
	BackgroundTurn,
	Blocks,
	CompactionTarget,
	EndedTurn,
	Hub,
	SharedCall,
	SharedTools,
} from "./chat.ts";
import { bindDelegateTools, bindSharedTools } from "./capabilities.ts";
import { isWebTool, WEB_TOOLS_DISABLED, WebToolPolicy, webToolVisible } from "./web-tool-policy.ts";
import type { ChatWebContext } from "./web-tool-policy.ts";
import { namespaceSection } from "./codemode.ts";
import type { Namespace } from "./codemode.ts";
import commands from "./commands.json";
import { commandParts, postCommandParts } from "./command-replies.ts";
import { Conversation } from "./conversation.ts";
import { Conversations } from "./conversations.ts";
import {
	containsOwnerCredential,
	CREDENTIAL_BLOCKED,
	filterCredentialText,
} from "./credential-filter.ts";
import { workspaceCheckOutcome } from "./delegate-check.ts";
import type { WorkspaceCheckOutcome } from "./delegate-check.ts";
import {
	applyApprovedEdit,
	applyEditDecision,
	delegatedEditOffer,
} from "./delegate-edit-approval.ts";
import {
	FILE_EDIT_ACTION,
	FILE_EDIT_REFUSED,
	FILE_EDIT_TURN,
	readWorkspaceFile,
	workspaceEditWrites,
} from "./delegate-files.ts";
import { Delegate, Delegations, SKILL_REJECTED } from "./delegate.ts";
import type { Caller } from "./delegate.ts";
import { Deliveries } from "./deliveries.ts";
import type { Outgoing } from "./deliveries.ts";
import { ownerRefusal } from "./dispatch-policy.ts";
import type { TurnAccess } from "./dispatch-policy.ts";
import { doctorReport } from "./doctor.ts";
import { EventLog } from "./events.ts";
import { GOAL_INTERVAL_SECONDS, GoalRuns } from "./goal-runs.ts";
import type { GoalWake } from "./goal-runs.ts";
import type { OwnerEvent } from "./events.ts";
import { JobHistory } from "./job-history.ts";
import type { Timing } from "./job-history.ts";
import {
	draftLearnedSkill,
	importLearningProposal,
	learnSource,
	readLearningSource,
	repositorySkillUrl,
} from "./learn.ts";
import { Menus } from "./menus.ts";
import { OwnerSearch } from "./owner-search.ts";
import { GOAL_COMMAND, GOAL_HELP, LAST_OWNER_MESSAGE, OwnerGoals } from "./owner-goals.ts";
import { migrate } from "./migrate.ts";
import { OAuthError } from "@modelcontextprotocol/client";
import { MCP_CALLBACK_PATH, McpOAuthProvider, refreshKey } from "./mcp-oauth.ts";
import type { RefreshState } from "./mcp-oauth.ts";
import { SignInResults, SIGN_IN_FAILURE, SIGN_IN_SUCCESS } from "./mcp-result.ts";
import { McpApprovals } from "./mcp-approvals.ts";
import { mcpReportToolName, McpServers, signInMessage } from "./mcp.ts";
import type { McpApprovalBinding, McpCall } from "./mcp.ts";
import { createModel } from "./model.ts";
import { allowsReportTool, parseReportTools, REPORT_TOOL_DENIED } from "./report-tools.ts";
import { deploymentModels, eligibleModels, ModelSettings } from "./model-settings.ts";
import type { BackgroundModelRun, ModelPick } from "./model-settings.ts";
import { MONITOR_COMMAND, Monitors, quietUntil } from "./monitors.ts";
import { MEDIA_DAILY_LIMIT, mediaNotice, prepareMedia } from "./owner-media.ts";
import type { MediaUpdate } from "./owner-media.ts";
import {
	cancelReminder,
	editReminderText,
	listReminders,
	manualReminderOccurrence,
	ReminderState,
	REMINDER_ID,
	reminderTools,
	scheduleReminder,
	parseLocalSchedule,
} from "./reminders.ts";
import {
	REPORT_APPROVAL_STALE,
	REPORT_PROPOSAL_REFUSED,
	reportProposalKey,
} from "./report-proposal.ts";
import type { ReportProposalInput, ReportProposalTerms } from "./report-proposal.ts";
import { SCHEDULE_REMINDER, exactScheduleRequest, scheduleApprovalKey } from "./schedule-action.ts";
import type { ScheduleTerms } from "./schedule-action.ts";
import { statusRelease } from "./release.ts";
import type {
	Reminder,
	ReminderInput,
	ReminderSchedule,
	ReminderScheduler,
	ScheduledReport,
} from "./reminders.ts";
import { BudgetError, Runs } from "./runs.ts";
import type { ModelUsage } from "./runs.ts";
import { readSecondBrain, secondBrainNamespace } from "./second-brain.ts";
import { SkillReview } from "./skill-review.ts";
import { Skills } from "./skills.ts";
import type { SkillRevision } from "./skills.ts";
import { Soul } from "./soul.ts";
import {
	messageParts,
	sendDocument,
	TELEGRAM_MESSAGE_LIMIT,
	TELEGRAM_PROVIDER,
	telegramCommandPost,
	withSafeMarkdown,
	withTelegramCommandPost,
} from "./telegram.ts";
import type { Reply, TelegramCommandAdapter } from "./telegram.ts";
import { originOf, settleTurnResponse } from "./turn-response.ts";
import { linksIn, readPage, UrlGrants } from "./web.ts";

const MAX_CAPABILITY_MESSAGES = 100;
const CAPABILITY_MESSAGE_MS = 10 * 60 * 1000;
const DELEGATE_BUDGET_MS = 15 * 60 * 1000;
const KEEP_DELEGATES_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REPLY_CHARS = TELEGRAM_MESSAGE_LIMIT;
const REMINDER_RETRY = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000 };
const REPORT_BUDGET_USAGE =
	"Use /reminders budget ID to view a report's cap, add TOKENS to set it, or add clear to remove it.";

const REPORT_TOOLS_USAGE =
	"Use /reminders tools ID to view the list. Add set TOOL [TOOL ...] to choose tools, none to block all tools, or clear to use the default tools. Find the ID in /reminders.";
const REPORT_MODEL_USAGE =
	"Use /reminders model ID to view a report's model. Add choices to list models, set MODEL to choose one, or clear to use the scheduled report default. Find the ID in /reminders.";

// Both the main chat and the named chats use this Telegram operation ID.
function capabilityMessageId(run: string) {
	return /^messenger:telegram:message:telegram:(\d+):(\1:\d+)$/u.exec(run)?.[2];
}

/** Holds the main conversation, and everything that all conversations share. */
export class Assistant extends Chat implements Hub {
	readonly conversation = MAIN;

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname !== MCP_CALLBACK_PATH) {
			return super.fetch(request);
		}
		const state = url.searchParams.get("state");
		if (!state) {
			return new Response(null, { status: 404 });
		}
		const id = this.signIns.begin(state);
		const response = await super.fetch(request);
		const success = (await response.text()) === SIGN_IN_SUCCESS;
		if (success) {
			this.signIns.exchanged(state);
		}
		await this.signIns.finish(id, true);
		const result = success ? SIGN_IN_SUCCESS : SIGN_IN_FAILURE;
		return new Response(result, { status: response.status });
	}

	/** Lets a client chat, but not call methods. Think would also let it approve its own actions. */
	override shouldConnectionBeReadonly() {
		return true;
	}

	private readonly exactScheduleMessages = new Map<string, string>();

	private capabilityQueue = Promise.resolve();
	private readonly capabilityMessages = new Map<
		string,
		{ expires: number; input?: string; url?: string }
	>();
	private readonly webPolicy = new WebToolPolicy(this.ctx.storage.kv);
	private readonly models = new ModelSettings(this.ctx.storage.kv, this.env);
	private readonly grants = new UrlGrants(this.ctx.storage.sql);
	private readonly events = new EventLog(this.ctx.storage.sql);
	private readonly recurring = new ReminderState(this.ctx.storage, this.env.OWNER_TIME_ZONE);
	private readonly reminderScheduler: ReminderScheduler = {
		add: (when, reminder) =>
			this.schedule(when, "deliverReminder", reminder, {
				// Replay of the same creation uses the same tagged payload.
				idempotent: reminder.creationKey !== undefined && reminder.replacementFor === undefined,
				retry: REMINDER_RETRY,
			}),
		list: () => this.listSchedules(),
		get: (id) => this.getScheduleById(id),
		cancel: (id) => this.cancelSchedule(id),
		reschedule: () => this.internal_reconcileScheduledTasks(),
	};
	private readonly runs = new Runs(
		this.ctx.storage,
		{ run: Number(this.env.RUN_TOKEN_BUDGET), day: Number(this.env.DAILY_TOKEN_BUDGET) },
		this.env.MODEL_PRICES,
		this.env.OWNER_TIME_ZONE,
	);
	private readonly jobs = new JobHistory(this.ctx.storage.sql, this.runs);
	private readonly deliveries = new Deliveries(this.ctx.storage, this.env, (id, run) =>
		this.tasks.run(
			"deliver@v1",
			{ id },
			{ idempotencyKey: `delivery:${id}:${run}`, retain: false },
		),
	);
	private readonly browsers = new BrowserSessions(this.ctx.storage.kv, this.env);
	private readonly servers = new McpServers(this.ctx.storage.kv, this);
	private readonly signIns = new SignInResults(this.ctx.storage.sql, this.servers, (message) =>
		this.tell(message),
	);
	private readonly approvals = new Approvals(
		this.ctx.storage,
		this.env.TELEGRAM_OWNER_ID,
		(conversation, message) => this.say(conversation, message),
		// The scheduler retries after a restart and Telegram gets its answer at once.
		async (decision) => {
			await this.schedule(1, "applyDecision", decision, { idempotent: true });
		},
		(conversation) => this.open(conversation),
		() => this.conversations.active(),
		(key) => this.deliveries.sent(key),
		(conversation, run) => this.recurring.reportTools.parent(conversation, run),
	);
	private readonly mcpApprovals = new McpApprovals(this.approvals, this.servers);
	private readonly skills = new Skills(this.ctx.storage.kv);
	private readonly skillReview = new SkillReview({
		budget: () => Number(this.env.SKILL_REVIEW_TOKEN_BUDGET),
		approvals: this.approvals,
		runs: this.runs,
		skills: this.skills,
		secrets: this.env,
		readRequest: async (conversation, reply) =>
			(await this.open(conversation)).reviewRequest(reply),
		hasConversation: (conversation) => this.conversations.has(conversation),
		resolveModel: async () => (await this.models.resolveReview()).selection,
		createModel: (meter, selection) => createModel(this.env, meter, selection, "skill review"),
	});
	private readonly delegations = new Delegations(this.ctx.storage.sql, {
		grants: this.grants,
		skills: this.skills,
		readFile: (path, forEdit, forCheck) =>
			readWorkspaceFile(this.workspace, this.env, path, forEdit, forCheck),
		fileTransaction: (write) => this.ctx.storage.transactionSync(write),
		fileEdits: {
			...workspaceEditWrites(this.ctx.storage, () => this.workspace, this.env),
			review: async (conversation, run) => {
				const epoch = this.approvals.mcpEpoch(conversation);
				if (epoch === undefined || !this.conversations.has(conversation)) {
					return;
				}
				const chat = await this.open(conversation);
				if (
					this.conversations.has(conversation) &&
					this.approvals.mcpEpoch(conversation) === epoch
				) {
					await chat.startTurn(`${FILE_EDIT_TURN}${run}`, "Review the delegated workspace edit.", {
						origin: "delegate_edit",
					});
				}
			},
		},
		parentTools: (conversation, run) => {
			const scope = this.reportToolScope(conversation, run);
			return scope?.filter((name) => webToolVisible(name, this.webToolsEnabled("report"))) ?? null;
		},
		availableTools: async (names) =>
			Object.keys(
				await bindDelegateTools(
					{
						env: this.env,
						grants: this.grants,
						webAllowed: () => this.delegationWebToolsEnabled(),
					},
					names,
				),
			).filter((name) => webToolVisible(name, this.delegationWebToolsEnabled())),
		prepare: async () => {
			await this.clearAgentToolRuns({ olderThan: Date.now() - KEEP_DELEGATES_MS });
		},
		ownerAllowed: (conversation, run) =>
			this.conversations.has(conversation) &&
			this.approvals.turnAccess(conversation, run) === "owner",
		continuationEpoch: (conversation) =>
			this.conversations.has(conversation) ? this.approvals.mcpEpoch(conversation) : undefined,
		modelAvailable: (selection) => this.models.delegationModelAvailable(selection),
		started: (run) => this.hasAgentToolRun(Delegate, run),
		selectModel: () => this.models.resolveDelegation(),
		selectTaskModel: (base, pick) => this.models.resolveDelegatedTask(base, pick),
		start: async (run, parent, input) => {
			if ((input.prior || input.ownerCommand) && !this.runs.get(parent)) {
				this.runs.start(parent, "chat");
				this.runs.finish(parent, "completed");
			}
			this.runs.start(run, "delegate", parent);
			const { status, error } = await this.runAgentTool(Delegate, {
				input,
				...(input.prior && { inputPreview: "Delegated follow-up" }),
				runId: run,
				detached: { onFinish: "delegateFinished", maxBudgetMs: DELEGATE_BUDGET_MS },
			});
			return status === "error" ? { error: error ?? "The agent did not start." } : {};
		},
		cancel: (run) => this.cancelAgentTool(run),
		finish: (run, state, stop) => this.runs.finish(run, state, stop),
		evidence: async (run) => {
			if (!this.hasSubAgent(Delegate, run)) {
				return null;
			}
			try {
				return await (await this.dynamicAgents.get(Delegate, run)).toolEvidence();
			} catch {
				return null;
			}
		},
		combine: async (conversation, work, prompt, filesSelected, parent) => {
			const run = `delegate:${work}`;
			const report = this.approvals.scheduleRun(conversation, parent);
			if (report) {
				this.recurring.reportTools.linkChild(conversation, run, report);
			}
			const epoch = this.approvals.mcpEpoch(conversation);
			if (epoch === undefined || !this.conversations.has(conversation)) {
				return;
			}
			const chat = await this.open(conversation);
			if (this.conversations.has(conversation) && epoch === this.approvals.mcpEpoch(conversation)) {
				await chat.startTurn(run, prompt, filesSelected ? { origin: "delegate_files" } : undefined);
			}
		},
	});
	private readonly monitors = new Monitors(this.ctx.storage, {
		grants: this.grants,
		read: async (url) => {
			const page = await readPage(this.env, url);
			if (page.status >= 400) {
				throw new Error(`The page answered ${page.status}`);
			}
			return page.content;
		},
		run: (conversation, id, prompt) =>
			this.startTurnIn(conversation, id, prompt, { origin: "monitor" }),
		alert: async (key, text) => {
			await this.tell({ key, kind: "alert", text });
		},
		reschedule: () => this.internal_reconcileScheduledTasks(),
	});
	private readonly ownerGoals = new OwnerGoals(
		this.ctx.storage,
		(text) => containsOwnerCredential(text, this.env),
		{
			started: (scope) => this.goalRuns.started(scope),
			start: (payload) => this.goalRuns.start(payload),
			cancel: (scope) => this.goalRuns.cancel(scope),
			retire: (scope) => this.goalRuns.retire(scope),
		},
	);
	private readonly goalRuns = new GoalRuns(
		this.ctx.storage,
		this.ownerGoals.ledger,
		this.runs,
		this.deliveries,
		{
			model: (meter) =>
				createModel(
					this.env,
					meter,
					{ ...deploymentModels(this.env), fallback: undefined, fallbacks: [] },
					"goal",
					true,
				),
			current: (name, epoch) =>
				this.conversations.has(name) && this.approvals.mcpEpoch(name) === epoch,
			schedule: (payload) =>
				this.scheduleEvery(GOAL_INTERVAL_SECONDS, "runGoal", payload, {
					retry: { maxAttempts: 1 },
				}),
			cancelSchedule: (id) => this.cancelSchedule(id),
			containsCredential: (text) => containsOwnerCredential(text, this.env),
		},
	);

	async runGoal(payload: GoalWake, schedule: Schedule<GoalWake>) {
		await this.goalRuns.wake(payload, schedule);
	}
	private readonly conversations = new Conversations(this.ctx.storage.sql, {
		open: (name) => this.open(name),
		unfinished: (name) =>
			this.delegations.runningIn(name) +
			this.approvals.pending().filter(({ conversation }) => conversation === name).length,
		dropWork: async (name) => {
			this.skillReview.cancel(name);
			this.approvals.drop(name);
			await this.delegations.drop(name);
			await this.browsers.drop(name);
		},
		reset: (name, clear) => {
			this.cancelLearningFrom(name);
			return this.resetConversation(name, clear);
		},
		erase: (name) =>
			this.resetConversation(name, async () => {
				this.skillReview.cancel(name);
				await this.delegations.drop(name);
				await this.dynamicAgents.delete(Conversation, name);
			}),
		sendFile: (name, text) => sendDocument(this.env, `${name}.md`, text),
	});

	readonly taskDefinitions = {
		"deliver@v1": (input: { id: number }, step: TaskStep) => this.deliveries.deliver(input, step),
	};

	// Each message starts its own turn, and Think's durable queue keeps their order. The Chat SDK's
	// own queue loses a waiting message when the object restarts.
	override messengerConcurrency = "concurrent" as const;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.lifecycle.use(this.browsers.browser);
	}

	override createMcpOAuthProvider(callbackUrl: string) {
		const provider = new McpOAuthProvider(
			this.ctx.storage,
			this.name,
			callbackUrl,
			this.env.MCP_OAUTH_CLIENTS,
			(server, reason) => this.servers.connectionFailures.set(server, reason),
			(state) => this.signIns.exchanged(state),
		);
		provider.scopesForServer = (server) => this.servers.scopeForServer(server);
		provider.invalidateApprovals = (server) => this.servers.invalidateApprovals(server);
		provider.scheduleRefresh = (server, state) => this.planRefresh(server, state);
		return provider;
	}

	private async planRefresh(server: string, state: RefreshState) {
		this.ctx.storage.kv.put(refreshKey(server), state);
		await this.schedule(
			new Date(Math.max(Date.now() + 1000, state.due)),
			"refreshMcp",
			{ server, due: state.due },
			{ idempotent: true },
		);
	}

	private async restoreRefreshes() {
		for (const { id, client_id, callback_url } of this.mcp.listServers()) {
			if (!client_id || !callback_url) {
				continue;
			}
			const state = this.ctx.storage.kv.get<RefreshState>(refreshKey(id));
			const provider = this.createMcpOAuthProvider(callback_url);
			provider.serverId = id;
			provider.clientId = client_id;
			const tokens = await provider.tokens();
			const timing = tokens && "timing" in tokens ? tokens.timing : undefined;
			if (
				timing &&
				typeof timing === "object" &&
				"issued" in timing &&
				typeof timing.issued === "number" &&
				timing.issued !== state?.issued &&
				"due" in timing &&
				typeof timing.due === "number"
			) {
				await this.planRefresh(id, {
					...timing,
					issued: timing.issued,
					due: timing.due,
					failures: 0,
				});
				continue;
			}
			if (state) {
				if (!state.refused) {
					await this.planRefresh(id, state);
				}
				continue;
			}
			if (tokens?.refresh_token) {
				await this.planRefresh(id, {
					due: Date.now() + Math.floor(60_000 * Math.random()),
					failures: 0,
				});
			}
		}
	}

	async refreshMcp({ server, due }: { server: string; due: number }) {
		const kv = this.ctx.storage.kv;
		const key = refreshKey(server);
		const state = kv.get<RefreshState>(key);
		const row = this.mcp.listServers().find(({ id }) => id === server);
		if (!row || !state || state.due !== due || state.refused) {
			return;
		}
		const provider = this.mcp.mcpConnections[server]?.options.transport.authProvider;
		try {
			// oxlint-disable-next-line @nkzw/no-instanceof
			if (!(provider instanceof McpOAuthProvider)) {
				throw new Error("Connection not ready");
			}
			if (!state.needsLink) {
				try {
					await provider.refresh(row.server_url);
					return;
				} catch (error) {
					if (!(error instanceof OAuthError && error.code === "invalid_grant")) {
						throw error;
					}
					await provider.runWithAuthorization(async () => {
						if (kv.get<RefreshState>(key)?.due !== due) {
							return;
						}
						state.needsLink = true;
						kv.put(key, state);
						await provider.invalidateCredentials("tokens");
					});
					if (!state.needsLink) {
						return;
					}
				}
			}
			const { authUrl } = await this.reconnectMcpServer(server);
			if (!authUrl) {
				throw new Error("Sign-in not ready");
			}
			this.servers.rememberSignIn(server, authUrl);
			await this.tell({
				key: "mcp-refresh:" + server + ":" + due,
				kind: "alert",
				text: signInMessage(`Sign in to ${server}, and I will send the result here.`, authUrl),
			});
			if (kv.get<RefreshState>(key)?.due === due) {
				kv.put(key, { ...state, refused: true });
			}
		} catch {
			if (kv.get<RefreshState>(key)?.due !== due) {
				return;
			}
			const delay = Math.min(3_600_000, 30_000 * 2 ** state.failures);
			await this.planRefresh(server, {
				...state,
				due: Date.now() + delay,
				failures: state.failures + 1,
			});
		}
	}

	/** Sends the owner a message that doesn't answer one of theirs. */
	tell(message: Outgoing) {
		return this.deliveries.enqueue(message);
	}

	/** Sends what comes from a conversation, and names it if the owner is in another one. */
	private say(conversation: string, message: Outgoing) {
		return this.tell(
			conversation === this.conversations.active()
				? message
				: { ...message, text: `[${conversation}] ${message.text}` },
		);
	}

	protected hub() {
		return this;
	}

	private async open(name: string) {
		return name === MAIN ? this : this.dynamicAgents.get(Conversation, name);
	}

	/** The named conversations that have an object. A new one gets it when something first uses it. */
	private facetNames() {
		return this.conversations
			.names()
			.filter((name) => name !== MAIN && this.dynamicAgents.has(Conversation, name));
	}

	/** Starts a background turn. If its conversation is gone, the main one does the work. */
	private async startTurnIn(
		conversation: string,
		id: string,
		text: string,
		metadata?: BackgroundTurn,
	) {
		const chat = await this.open(this.conversations.has(conversation) ? conversation : MAIN);
		await chat.startTurn(id, text, metadata);
	}

	override workspace = new Workspace({
		storage: this.ctx.storage,
		git: createGitClient(),
		// Without an identity, a commit fails with an exit code that code can overlook.
		defaultGitIdentity: { name: "Assistant", email: "assistant@example.invalid" },
		backends: [
			new CodemodeBackend({
				loader: this.env.LOADER,
				modules: { "codemode:git": createGitModule() },
			}),
		],
	});
	private readonly soul = new Soul(this.env.SOUL);
	// For the context blocks. getTools() sets it on each turn, before Think reads them.
	private namespaces: Array<Namespace> = [];

	async readReportSkill(skill: SkillRevision) {
		return this.skills.readReportSkill(skill);
	}

	reportToolScope(conversation: string, run: string) {
		return this.recurring.reportTools.scope(this.approvals.scheduleRun(conversation, run));
	}

	async continuationScheduleRun(conversation: string, run: string) {
		return this.approvals.scheduleRun(conversation, run);
	}

	protected block(label: keyof Blocks) {
		return {
			codemode: () => namespaceSection(this.namespaces),
			second_brain: () => this.namespaces.map(({ instructions }) => instructions).join("\n\n"),
			skills: () =>
				[this.skills.catalog(), this.servers.skillCatalog()].filter(Boolean).join("\n\n"),
		}[label]();
	}

	/** The run that pays. Work outside a turn, such as a compaction, shares one for each hour. */
	private payer(run: string) {
		if (run && this.runs.get(run)) {
			return run;
		}
		// Think can compact the transcript before beforeTurn creates the run.
		if (run.startsWith("schedule:") && this.runs.hasReportTokenCap(run)) {
			this.runs.start(run, "schedule");
			return run;
		}
		const id = `other:${new Date().toISOString().slice(0, 13)}`;
		if (!this.runs.get(id)) {
			this.runs.start(id, "other");
			this.runs.finish(id, "completed");
		}
		return id;
	}

	async admitRun(run: string, estimate: number) {
		await this.runs.meter(this.payer(run)).admit(estimate);
	}

	async admitCompaction(
		conversation: string,
		target: CompactionTarget,
		estimate: number,
		payer?: string,
	) {
		if (!this.compactionCurrent(conversation, target)) {
			return { outcome: "changed" } as const;
		}
		const run = payer ?? this.payer("");
		try {
			await this.runs.meter(run).admit(estimate);
			return { payer: run };
		} catch (error) {
			if (error instanceof BudgetError) {
				return { outcome: "budget" } as const;
			}
			throw error;
		}
	}

	async settleRun(run: string, estimate: number, usage?: ModelUsage) {
		await this.runs.meter(this.payer(run)).settle(estimate, usage);
	}

	async beginRun(conversation: string, run?: string) {
		this.conversations.touch(conversation);
		if (run) {
			const origin = originOf(run);
			const reportRun = run.startsWith("decision-continue:")
				? this.approvals.scheduleRun(conversation, run)
				: undefined;
			this.runs.start(run, origin, undefined, reportRun);
			if (origin === "schedule") {
				this.jobs.startReport(run, conversation);
			}
		}
		const id = this.payer(run ?? "");
		const refusal = this.runs.refusal(id);
		if (refusal) {
			this.runs.stop(id, refusal);
		}
		return refusal;
	}

	async countTool(run: string, name: string) {
		this.runs.countTool(run, name);
	}

	async finishClearedRun(run: string) {
		this.runs.finish(run, "aborted");
	}

	private checkMcpReportTool(conversation: string, run: string, call: McpCall) {
		const scope = this.reportToolScope(conversation, run);
		if (!allowsReportTool(scope, "mcp_ask") || !allowsReportTool(scope, mcpReportToolName(call))) {
			throw new Error(REPORT_TOOL_DENIED);
		}
	}

	async prepareSchedule(conversation: string, run: string, input: ReminderInput, direct: boolean) {
		const epoch = this.approvals.mcpEpoch(conversation);
		if (
			!this.conversations.has(conversation) ||
			epoch === undefined ||
			!/^(?:messenger:telegram:|client:)/u.test(run)
		) {
			throw new Error("Only a turn started by the owner can change reminders.");
		}
		const checked = editReminderText(input.text);
		if (
			/[\p{Cf}\p{Cc}]/u.test(input.when) ||
			/[\p{Cf}\p{Cc}]/u.test(input.text.replaceAll(/[\t\r\n]/gu, ""))
		) {
			throw new Error("Use visible text for the reminder or report request.");
		}
		if ("error" in checked) {
			throw new Error(checked.error);
		}
		if (containsOwnerCredential(JSON.stringify(input), this.env)) {
			throw new Error(CREDENTIAL_BLOCKED);
		}
		const message = capabilityMessageId(run);
		const authoredText = message && this.exactScheduleMessages.get(message);
		return {
			...input,
			conversation,
			epoch,
			timeZone: this.recurring.timeZone,
			direct: run.startsWith("client:")
				? direct
				: Boolean(authoredText && exactScheduleRequest(authoredText, input)),
		};
	}

	async dispatchSchedule(
		conversation: string,
		run: string,
		terms: ScheduleTerms,
		signal: AbortSignal,
	) {
		const key = scheduleApprovalKey(terms, run);
		const authorize = () => {
			signal.throwIfAborted();
			if (
				terms.conversation !== conversation ||
				terms.epoch !== this.approvals.mcpEpoch(conversation) ||
				!this.conversations.has(conversation) ||
				terms.timeZone !== this.recurring.timeZone ||
				(!terms.direct &&
					!this.approvals.reportProposalDecision(conversation, key, SCHEDULE_REMINDER))
			) {
				throw new Error(REPORT_APPROVAL_STALE);
			}
		};
		authorize();
		return scheduleReminder(
			this.reminderScheduler,
			this.recurring,
			conversation,
			this.skills,
			terms,
			authorize,
			key,
		);
	}

	async prepareReportProposal(conversation: string, run: string, input: ReportProposalInput) {
		const epoch = this.approvals.mcpEpoch(conversation);
		if (
			!this.conversations.has(conversation) ||
			epoch === undefined ||
			!/^(?:messenger:telegram:|client:)/u.test(run) ||
			this.approvals.turnAccess(conversation, run) !== "owner"
		) {
			throw new Error(REPORT_PROPOSAL_REFUSED);
		}
		const checked = editReminderText(input.text);
		if (containsOwnerCredential(input.text, this.env)) {
			throw new Error(CREDENTIAL_BLOCKED);
		}
		if ("error" in checked) {
			throw new Error(checked.error);
		}
		if (/[\p{Cf}\p{Cc}]/u.test(checked.text)) {
			throw new Error("Use a single line of visible text for the report request.");
		}
		const when = parseLocalSchedule(input.when);
		if (!when) {
			throw new Error("Choose a local recurring schedule such as every weekday at 09:00.");
		}
		return {
			when,
			text: checked.text,
			conversation,
			epoch,
			timeZone: this.recurring.timeZone,
			tokenCap: Math.min(32_000, Number(this.env.RUN_TOKEN_BUDGET)),
		};
	}

	dispatchReportProposal(
		conversation: string,
		run: string,
		terms: ReportProposalTerms,
		signal: AbortSignal,
	) {
		return this.recurring.mutate(async () => {
			signal.throwIfAborted();
			const current = await this.prepareReportProposal(conversation, run, terms);
			signal.throwIfAborted();
			const key = reportProposalKey(terms, run);
			const decision = this.approvals.reportProposalDecision(conversation, key);
			if (
				!decision ||
				reportProposalKey(current, run) !== key ||
				this.approvals.mcpEpoch(conversation) !== terms.epoch
			) {
				throw new Error(REPORT_APPROVAL_STALE);
			}
			const id = this.ctx.storage.transactionSync(() => {
				if (decision.report_job) {
					return this.recurring.get(decision.report_job) ? decision.report_job : undefined;
				}
				const created = this.recurring.add({
					schedule: current.when,
					mode: "report",
					text: current.text,
					conversation,
					proposalEpoch: current.epoch,
				});
				if (created) {
					this.recurring.setTokenCap(created, current.tokenCap);
					this.recurring.reportTools.set(created, []);
					this.approvals.recordReportJob(key, created);
				}
				return created;
			});
			if (!id) {
				return decision.report_job
					? "This approval was already used. The report has been removed."
					: "The recurring reminder limit was reached. Remove a job and request a new proposal.";
			}
			await this.reminderScheduler.reschedule();
			return `Scheduled report ${id} for ${current.when} · ${current.timeZone}. Manage it with /reminders.`;
		});
	}

	prepareMcpApproval(conversation: string, run: string, call: McpCall) {
		this.checkMcpReportTool(conversation, run, call);
		return this.mcpApprovals.prepare(conversation, run, call);
	}

	dispatchMcpApproval(
		conversation: string,
		run: string,
		call: McpCall,
		binding: McpApprovalBinding,
		signal: AbortSignal,
	) {
		return this.mcpApprovals.dispatch(conversation, run, call, binding, signal, () =>
			this.checkMcpReportTool(conversation, run, call),
		);
	}

	override async clearMessages() {
		this.cancelLearningFrom(MAIN);
		this.skillReview.cancel(MAIN);
		await this.resetConversation(MAIN, () => super.clearMessages());
	}

	private resetConversation(name: string, clear: () => Promise<void>) {
		this.ownerGoals.retire(name, this.approvals.mcpEpoch(name));
		return this.mcpApprovals.reset(name, async () => {
			let removed = false;
			for (const [id, reminder] of Object.entries(this.recurring.entries())) {
				if (reminder.conversation === name && reminder.proposalEpoch !== undefined) {
					removed = this.recurring.remove(id) || removed;
				}
			}
			await clear();
			if (removed) {
				await this.reminderScheduler
					.reschedule()
					.catch(() => console.error("Report schedule cleanup failed"));
			}
		});
	}

	async openBrowser(conversation: string, request: BrowserRequest, run = "") {
		const authorize = () => {
			if (!allowsReportTool(this.reportToolScope(conversation, run), "browser_open")) {
				throw new Error(REPORT_TOOL_DENIED);
			}
		};
		authorize();
		return this.browsers.open(conversation, request, authorize);
	}

	async taskListAllowed(conversation: string, run: string) {
		return (
			this.conversations.has(conversation) &&
			this.approvals.turnAccess(conversation, run) === "owner"
		);
	}

	async saveSoul(conversation: string, run: string, text: string, etag: string | undefined) {
		const refusal = ownerRefusal(this.approvals.turnAccess(conversation, run), "soul");
		if (refusal) {
			throw new Error(refusal);
		}
		const saved = await this.soul.write(text, etag);
		if (saved !== etag) {
			await this.tell({
				key: `soul:${crypto.randomUUID()}`,
				kind: "alert",
				text: "I changed my SOUL.md. /soul shows it, and /soul undo brings back the one before.",
			});
		}
		return saved;
	}

	override async onStart() {
		// Think starts turns and schedules in its own onStart, and those use these tables.
		for (const part of [
			this.grants,
			this.events,
			this.runs,
			this.deliveries,
			this.jobs,
			this.recurring,
			this.approvals,
			this.delegations,
			this.monitors,
			this.conversations,
			this.ownerGoals.ledger,
			this.goalRuns,
			this.menus,
			this.signIns,
		]) {
			part.setUp();
		}
		this.goalRuns.recoverInterrupted();
		this.ownerGoals.ledger.recoverInterrupted();
		await super.onStart();
		await this.recurring.cleanSchedules(this.reminderScheduler).catch(() => {
			console.error("Reminder schedule cleanup failed");
		});
		try {
			await migrate(this, this.ctx.storage, this.events);
		} catch {
			// The next start tries again. The agent must answer meanwhile.
			console.error("Migration failed");
		}
		this.mcp.configureOAuthCallback({
			customHandler: ({ authSuccess }) =>
				new Response(authSuccess ? SIGN_IN_SUCCESS : SIGN_IN_FAILURE),
		});
		await this.deliveries.resume();
		await this.signIns.resume();
		await this.restoreRefreshes();
		// A child calls back into this object, which answers nobody until onStart() ends.
		this.ctx.waitUntil(
			this.delegations
				.resume((run) => this.hasAgentToolRun(Delegate, run))
				.catch(() => console.error("Delegated tasks did not resume")),
		);
		this.ctx.waitUntil(
			this.resumeFileEdits().catch(() => console.error("File edit recovery failed")),
		);
		this.ctx.waitUntil(
			this.resumeReportProposals().catch(() => console.error("Report proposal recovery failed")),
		);
	}

	private readonly menus = new Menus(this.ctx.storage.sql, {
		models: this.models,
		servers: this.servers,
		skills: this.skills,
		conversations: this.conversations,
		soul: this.soul,
		browsers: this.browsers,
		approvals: this.approvals,
		run: (text, origin, message) => this.ownerCommand(text, origin, message),
	});
	private readonly ownerSearch = new OwnerSearch(this.ctx.storage.kv, this.env.TELEGRAM_OWNER_ID, {
		names: () => [
			MAIN,
			...this.conversations
				.choices()
				.map(({ name }) => name)
				.filter((name) => name !== MAIN && this.dynamicAgents.has(Conversation, name)),
		],
		has: (name) => this.conversations.has(name),
		epoch: (name) =>
			this.conversations.has(name) && (name === MAIN || this.dynamicAgents.has(Conversation, name))
				? this.approvals.mcpEpoch(name)
				: undefined,
		find: async (name, query) => (await this.open(name)).findOwnerMessages(query),
		view: async (name, ...position) => (await this.open(name)).readOwnerMessages(...position),
		displayName: (name) => (containsOwnerCredential(name, this.env) ? CREDENTIAL_BLOCKED : name),
	});

	async replyToOwnerInput(
		input: string | undefined,
		origin: string,
		message: string,
		direct: boolean,
		telegram: { updateId?: number; sentAt?: number },
	) {
		const messenger = this.getMessengers().telegram;
		if (messenger.provider !== TELEGRAM_PROVIDER) {
			throw new Error("The owner webhook requires the Telegram messenger");
		}
		const { capabilities } = messenger;
		const adapter: TelegramCommandAdapter = messenger.adapter;
		const postTelegram = adapter[telegramCommandPost];
		const [command, action] = input?.trim().split(/\s+/u) ?? [];
		const decision =
			(command === "/approvals" && approvalChoice(action)) ||
			(command === "/skills" && action === "approve") ||
			(command === "/mcp" && (action === "allow" || action === "trust"));
		const reply =
			decision && (!postTelegram || capabilities?.supportsActions !== true)
				? "This channel does not accept approval decisions in text."
				: await this.ownerInput(input, origin, message, direct && !!postTelegram, telegram);
		if (reply === undefined) {
			return;
		}
		const text = typeof reply === "string" ? reply : reply.text;
		const transcript = typeof reply === "object" && reply.transcript === true;
		const buttons =
			capabilities?.supportsActions === true && typeof reply === "object"
				? reply.buttons
				: undefined;
		const parts = commandParts(text, capabilities?.maxMessageLength);
		if (postTelegram) {
			for (const [index, part] of parts.entries()) {
				const outcome = await postTelegram(
					part,
					index === parts.length - 1 ? buttons : undefined,
					transcript,
				);
				if (outcome === "sent") {
					continue;
				}
				// Goal details and transcripts can become stale or private before a retry.
				if (!transcript && !GOAL_COMMAND.test(input ?? "")) {
					const remaining = parts.slice(index).join("");
					await this.failedReply(
						message,
						buttons ? { text: remaining, buttons } : remaining,
						outcome,
					);
				}
				break;
			}
		} else {
			await postCommandParts(adapter, this.env.TELEGRAM_OWNER_ID, parts, buttons);
		}
		return { text, buttons };
	}

	async ownerInput(
		text: string | undefined,
		origin: string,
		message: string,
		direct = true,
		telegram?: { updateId?: number; sentAt?: number },
	) {
		const [, chatId, sequence] = /^(-?\d+):(\d+)$/u.exec(message) ?? [];
		const messageId = Number(sequence);
		const { kv } = this.ctx.storage;
		const last = kv.get<number>(LAST_OWNER_MESSAGE) ?? 0;
		const validId = Number.isSafeInteger(messageId) && messageId > 0;
		const now = Date.now();
		const owner = !!chatId && chatId === this.env.TELEGRAM_OWNER_ID;
		if (text && GOAL_COMMAND.test(text)) {
			return this.ownerGoals.handle(text, { owner, direct, messageId, ...telegram, now }, () => {
				const conversation = this.conversations.active();
				const epoch = this.approvals.mcpEpoch(conversation);
				return epoch === undefined ? undefined : { name: conversation, epoch };
			});
		}
		if (owner && validId) {
			this.ownerGoals.observe(telegram?.updateId, now);
		}
		if (text && /^\/reminders\s+run(?:\s|$)/u.test(text)) {
			if (!direct || !validId || chatId !== this.env.TELEGRAM_OWNER_ID) {
				return "Type /reminders run ID in your private chat.";
			}
			const [, , id, extra] = text.trim().split(/\s+/u);
			if (!id || !REMINDER_ID.test(id) || extra) {
				return "Use /reminders run ID. Find the ID in /reminders.";
			}
			return this.queueManualReminder(id, messageId);
		}
		if (text && /^\/reminders\s+budget(?:\s|$)/u.test(text)) {
			return direct && validId && chatId === this.env.TELEGRAM_OWNER_ID
				? this.reportBudgetCommand(text, messageId)
				: "Type /reminders budget ID in your private chat.";
		}
		if (text && /^\/reminders\s+tools(?:\s|$)/u.test(text)) {
			return direct && validId && chatId === this.env.TELEGRAM_OWNER_ID
				? this.reportToolsCommand(text, messageId)
				: "Type /reminders tools ID in your private chat.";
		}
		if (text && /^\/reminders\s+model(?:\s|$)/u.test(text)) {
			return direct && validId && chatId === this.env.TELEGRAM_OWNER_ID
				? this.reportModelCommand(text, messageId)
				: "Type /reminders model ID in your private chat.";
		}
		if (validId && messageId > last) {
			kv.put(LAST_OWNER_MESSAGE, messageId);
		}
		if (text && MONITOR_COMMAND.test(text)) {
			return direct && validId && owner
				? this.monitors.historyCommand(text)
				: "Type /monitors in your private chat.";
		}
		if (text && /^\/web_tools(?:\s|$)/u.test(text)) {
			return direct && validId && chatId === this.env.TELEGRAM_OWNER_ID
				? this.webPolicy.command(text, messageId)
				: "Type /web_tools in your private chat.";
		}
		const search = text?.match(/^\/(search(?:_view)?)(?:\s|$)/u);
		if (search && text) {
			const verb = search[1];
			const owner = /^([1-9]\d*):([1-9]\d*)$/u.exec(message);
			const messageId = Number(owner?.[2]);
			if (
				!direct ||
				owner?.[1] !== this.env.TELEGRAM_OWNER_ID ||
				!Number.isSafeInteger(messageId)
			) {
				return `Type /${verb} in your private chat.`;
			}
			const input = text.slice(search[0].length).trim();
			return verb === "search"
				? this.ownerSearch.find(input, messageId)
				: this.ownerSearch.view(input);
		}
		if (text && /^\/compact(?:\s|$)/u.test(text)) {
			if (!direct || !validId) {
				return "Type /compact in your private chat.";
			}
			if (messageId <= last) {
				return "This /compact request was already handled or expired. Send a new one to try again.";
			}
			return text.trim() === "/compact"
				? this.ownerCompact()
				: "Use /compact to summarize older messages in the open conversation.";
		}
		if (!direct && text && /^\/continue(?:\s|$)/u.test(text)) {
			return "Type /continue in your private chat to approve a follow-up.";
		}
		if (!direct && text && /^\/delegate_files(?:\s|$)/u.test(text)) {
			return "Type /delegate_files in your private chat to select workspace files.";
		}
		if (
			!direct &&
			text &&
			/^\/reminders\s+(?:pause|resume|cancel|edit|reschedule)(?:\s|$)/u.test(text)
		) {
			return "Type /reminders followed by the action in your private chat.";
		}
		if (!direct && text) {
			const id = /^\/approvals\s+\S+\s+(\S+)$/u.exec(text)?.[1];
			if (id && this.approvals.isFileEdit(id)) {
				return "Decide the file edit in your private chat.";
			}
		}
		const reply = await this.menus.input(text, origin, message);
		if (reply === undefined && text) {
			this.conversations.title(message, text);
		}
		return reply;
	}
	async failedReply(
		key: string,
		reply: Reply,
		outcome: "failed" | "uncertain" | { retryAfter: number },
	) {
		const message = typeof reply === "string" ? { text: reply } : reply;
		return this.deliveries.enqueue(
			{
				...message,
				kind: "command",
				key: "command:" + key,
				notBefore:
					typeof outcome === "object"
						? Date.now() + Math.max(1, outcome.retryAfter) * 1000
						: undefined,
			},
			typeof outcome === "object" ? "pending" : outcome,
		);
	}
	async menuPress(data: string, origin: string, updateId?: number) {
		this.ownerGoals.observe(updateId);
		return this.menus.press(data, origin);
	}

	private async ownerContext() {
		const conversation = this.conversations.active();
		if (this.approvals.resetInProgress(conversation)) {
			return "This conversation is being reset. Try /context when it finishes.";
		}
		const usage =
			conversation === MAIN || this.dynamicAgents.has(Conversation, conversation)
				? await (await this.open(conversation)).contextUsage()
				: { retained: 0, lastInput: undefined, active: false };
		const { retained, lastInput, active } = usage;
		const format = new Intl.NumberFormat("en-US");
		return [
			`Retained history estimate: ${retained === null ? "unknown (history exceeds the read limit)" : `${format.format(retained)} tokens`}`,
			`Automatic compaction threshold: ${format.format(COMPACT_AFTER_TOKENS)} estimated tokens`,
			`Last reported model input: ${lastInput === undefined ? "unknown" : `${format.format(lastInput)} tokens`}`,
			"The estimate excludes the system prompt, tool definitions and context added at request time. Model capacity is unknown.",
			...(active ? ["A reply is in progress. The estimate covers saved history."] : []),
		].join("\n");
	}

	compactionCurrent(conversation: string, target: CompactionTarget) {
		const { name, opened } = this.conversations.selection();
		return (
			name === conversation &&
			opened === target.opened &&
			this.approvals.mcpEpoch(name) === target.epoch &&
			!this.approvals.pending().some((approval) => approval.conversation === name)
		);
	}

	private async ownerCompact() {
		const { name, opened } = this.conversations.selection();
		const epoch = this.approvals.mcpEpoch(name);
		if (epoch === undefined) {
			return "This conversation is being reset. Send /compact when it finishes.";
		}
		if (this.approvals.pending().some((approval) => approval.conversation === name)) {
			return `Wait for approvals in ${name} to finish, then send /compact again.`;
		}
		if (name !== MAIN && !this.dynamicAgents.has(Conversation, name)) {
			return `There is no older history to compact in ${name}.`;
		}
		return (await this.open(name)).compactConversation({ opened, epoch });
	}

	async ownerCommand(text: string, origin: string, message?: string): Promise<Reply> {
		const [name, action, id, position, extra] = text.trim().split(/\s+/u);
		switch (name) {
			case "/goal":
				return GOAL_HELP;
			case "/help":
				return [
					...commands.map(({ command, description }) => `/${command}: ${description}`),
					"Anything else is a plain message to the agent.",
				].join("\n");
			case "/doctor":
				return this.replyOrFile(
					await doctorReport(this.env, this.models, this.servers),
					"doctor.md",
				);
			case "/delegate_files": {
				if (!message || !/^-?\d+:\d+$/u.test(message)) {
					return "Send /delegate_files in your private chat.";
				}
				const conversation = this.conversations.active();
				if (action === "revoke" && id && /^[\da-f-]+$/u.test(id) && !position) {
					return this.delegations.revokeFiles(conversation, id);
				}
				return this.delegations.startWithFiles(
					conversation,
					message,
					text.trim().slice(name.length).trim(),
				);
			}
			case "/continue": {
				const match = /^\/continue\s+([\da-f-]+)\s+([1-9]\d*)\s+([\s\S]+)$/u.exec(text.trim());
				if (!match || !message || !/^-?\d+:\d+$/u.test(message)) {
					return "Use /continue WORK TASK FOLLOW-UP with the work ID and task number from /status delegates.";
				}
				const [, work, task, followUp] = match;
				const conversation = this.conversations.active();
				return this.delegations.continueTask(conversation, message, work, Number(task), followUp);
			}
			case "/stop": {
				if (action) {
					if (action !== "delegate" || !id || !position || !/^[1-9]\d*$/u.test(position) || extra) {
						return "Use /stop delegate WORK TASK with the work ID and task number from /status delegates.";
					}
					const conversation = this.conversations.active();
					if (this.approvals.resetInProgress(conversation)) {
						return "This conversation is being reset. Check /status delegates when it finishes.";
					}
					return this.delegations.cancelTask(conversation, id, Number(position));
				}
				this.learning?.controller.abort();
				this.skillReview.cancel();
				this.cancelAllChats();
				const [delegated] = await Promise.all([
					this.delegations.cancel(),
					// A conversation that doesn't start must not keep the others running.
					Promise.allSettled(
						this.facetNames().map(async (name) =>
							(await this.dynamicAgents.get(Conversation, name)).cancelAllChats(),
						),
					),
					this.browsers.close().catch(() => {
						console.error("The browser did not close");
					}),
				]);
				return delegated ? `Stopped, with ${delegated} delegated tasks.` : "Stopped.";
			}
			case "/deliveries":
				return this.deliveries.ownerCommand(text);
			case "/new":
			case "/resume":
			case "/chats":
			case "/chat":
			case "/reset":
			case "/export":
				return this.conversations.ownerCommand(text, message);
			case "/tasks":
				return action
					? "Use /tasks to see the task list for the open conversation."
					: (await this.open(this.conversations.active())).taskProgress();
			case "/context":
				return action
					? "Use /context to see usage for the open conversation."
					: this.ownerContext();
			case "/web_tools":
				return "Type /web_tools in your private chat.";
			case "/compact":
				return "Type /compact in your private chat.";
			case "/search":
			case "/search_view":
				return `Type ${name} in your private chat.`;
			case "/browser":
				return this.browsers.ownerCommand(text);
			case "/learn":
				return this.replyOrFile(
					await this.learn(text.trim().slice(name.length).trim(), message),
					"skill.md",
				);
			case "/skills": {
				const reply =
					action === "add" ? await this.skills.add(id ?? "") : this.skills.ownerCommand(text);
				return this.replyOrFile(reply, "skill.md");
			}
			case "/soul":
				return this.replyOrFile(await this.soul.ownerCommand(text), "SOUL.md");
			case "/mcp":
				return this.replyOrFile(await this.servers.ownerCommand(text, origin), "mcp.md");
			case "/approvals": {
				const reply = await this.approvals.ownerCommand(text);
				return action === "grants" && !id ? this.replyOrFile(reply, "mcp-approvals.md") : reply;
			}
			case "/reminders":
				return this.reminderCommand(
					action,
					id,
					action === "edit" || action === "reschedule"
						? /^\/reminders\s+(?:edit|reschedule)\s+\S+\s+([\s\S]+)$/u.exec(text.trim())?.[1]
						: position,
					message,
				);
			case "/status":
				if (action === "jobs") {
					if (!id || !REMINDER_ID.test(id) || position) {
						return "Use /status jobs ID with the ID of a reminder or scheduled report.";
					}
					const local = this.recurring.get(id);
					if (local) {
						return this.replyOrFile(
							this.jobs.report(id, {
								mode: local.mode,
								timing: "wall-clock",
								zone: this.env.OWNER_TIME_ZONE,
								status: this.recurring.status(id),
							}),
							"job-history.txt",
						);
					}
					const schedule = await this.recurring.findSchedule(this.reminderScheduler, id);
					return this.replyOrFile(
						this.jobs.report(
							id,
							schedule
								? {
										mode: schedule.payload.mode,
										timing: schedule.type === "cron" ? "UTC cron" : "one-shot",
										status: this.recurring.status(id),
										next:
											this.recurring.isCurrent(id, schedule.id, schedule.time * 1000) &&
											this.recurring.allowsOccurrence(id, schedule.time * 1000)
												? schedule.time * 1000
												: undefined,
									}
								: undefined,
						),
						"job-history.txt",
					);
				}
				if (action === "delegates") {
					return this.replyOrFile(
						this.delegations.ownerReport(this.conversations.active(), id),
						"delegated-tasks.txt",
					);
				}
				return this.replyOrFile(await this.ownerStatus(), "status.txt");
			default:
				return this.replyOrFile(await this.ownerStatus(), "status.txt");
		}
	}

	private learning?: { conversation?: string; controller: AbortController };
	private cancelLearningFrom(conversation: string) {
		if (this.learning?.conversation === conversation) {
			this.learning.controller.abort();
		}
	}

	private async learn(input: string, message?: string) {
		const [action, name, extra] = input.split(/\s+/u);
		const refresh =
			action === "refresh" && name && !extra ? this.skills.repositorySkill(name) : undefined;
		if (action === "refresh" && !refresh) {
			return "Use /learn refresh NAME. Find active skill names with /skills usage.";
		}
		if (refresh && "error" in refresh) {
			return refresh.error;
		}
		const source =
			input === "conversation"
				? { kind: "conversation" as const, ...this.conversations.selection() }
				: learnSource(refresh?.repository.url ?? input, this.env);
		if ("error" in source) {
			return source.error;
		}
		if (refresh && (source.kind !== "url" || !repositorySkillUrl(source.url))) {
			return "Use /learn with a public raw GitHub SKILL.md URL to review the source again.";
		}
		if (source.kind === "conversation" && this.approvals.resetInProgress(source.name)) {
			return "A conversation reset is in progress. Run /learn again when it finishes.";
		}
		if (this.learning) {
			return "A /learn command is already running. Wait for its reply, then try again.";
		}
		const controller = new AbortController();
		const { signal } = controller;
		this.learning = {
			controller,
			conversation: source.kind === "conversation" ? source.name : undefined,
		};
		const sourceChanged = () =>
			signal.aborted ||
			(source.kind === "conversation" && this.conversations.selection().opened !== source.opened);
		try {
			return await importLearningProposal(
				this.skills,
				async () =>
					source.kind === "conversation"
						? { text: await (await this.open(source.name)).learningText(), skill: false }
						: readLearningSource(source, this.workspace, signal),
				this.env,
				(text) => this.draftLearning(text, signal, sourceChanged, message),
				sourceChanged,
				refresh,
			);
		} catch {
			return "Could not learn from that source. Run /learn again or choose a text file.";
		} finally {
			this.learning = undefined;
		}
	}

	private async draftLearning(
		text: string,
		signal: AbortSignal,
		sourceChanged: () => boolean,
		message?: string,
	) {
		const run = `learn:${message ?? crypto.randomUUID()}`;
		if (this.runs.get(run)) {
			return { error: "This message already started a learning run. See /skills pending." };
		}
		const selection = await this.resolveModels();
		if (sourceChanged()) {
			return { error: "The learning source changed. Run /learn again." };
		}
		this.runs.start(run, "other");
		let status: "completed" | "error" = "error";
		try {
			const model = createModel(
				this.env,
				this.runs.meter(run),
				{ ...selection, fallback: undefined, fallbacks: undefined },
				"skill learning",
			);
			const proposal = await draftLearnedSkill(model, text, signal);
			if ("text" in proposal) {
				status = "completed";
			}
			return proposal;
		} finally {
			this.runs.finish(run, signal.aborted ? "aborted" : status);
		}
	}

	private async replyOrFile(reply: string, file: string) {
		if (reply.length <= MAX_REPLY_CHARS) {
			return reply;
		}
		return (await sendDocument(this.env, file, reply))
			? "It is too long for a message, so I sent it as a file."
			: "Telegram didn't take the file. Try again.";
	}

	/** Handles a press on a button that this agent sent. */
	async ownerPress(
		data: string,
		updateId?: number,
	): Promise<string | { text: string; buttons: []; keepMessage: true }> {
		this.ownerGoals.observe(updateId);
		const [action, id] = data.split(":");
		if (id && action === "reset") {
			return this.conversations.confirmReset(id);
		}
		const text = await this.approvals.press(data);
		return id && this.approvals.isFileEdit(id) ? { text, buttons: [], keepMessage: true } : text;
	}

	async applyDecision(decision: ApprovalDecision) {
		await applyEditDecision(this.approvals, this.delegations, decision);
	}

	async isFileEditContinuation(conversation: string, requestId: string) {
		return this.approvals.isFileEditContinuation(conversation, requestId);
	}

	async applyDelegatedEdit(
		conversation: string,
		run: string,
		requestId: string,
		toolCallId: string,
	) {
		const text = applyApprovedEdit(
			this.approvals,
			this.delegations,
			conversation,
			run,
			requestId,
			toolCallId,
		);
		if (text === undefined) {
			return FILE_EDIT_REFUSED;
		}
		await this.reportFileEdit(conversation, run, text);
		return text;
	}

	private reportFileEdit(conversation: string, run: string, text: string) {
		return this.say(conversation, { key: `delegate-edit-result:${run}`, kind: "alert", text });
	}

	private async resumeFileEdits() {
		for (const { conversation, run, text } of this.delegations.recentEditOutcomes()) {
			await this.reportFileEdit(conversation, run, text);
		}
		for (const decision of this.approvals.fileEditDecisions()) {
			if (this.conversations.has(decision.conversation)) {
				await this.schedule(1, "applyDecision", decision, { idempotent: true });
			}
		}
	}

	private async resumeReportProposals() {
		for (const decision of this.approvals.reportProposalDecisions()) {
			if (this.conversations.has(decision.conversation)) {
				await this.schedule(1, "applyDecision", decision, { idempotent: true });
			}
		}
	}

	async askForApprovals(conversation: string, waiting: EndedTurn["waiting"]) {
		const offers: EndedTurn["waiting"] = [];
		for (const entry of waiting) {
			if (entry.action !== FILE_EDIT_ACTION) {
				offers.push(entry);
				continue;
			}
			const { offer, run, refusal } = delegatedEditOffer(this.delegations, conversation, entry);
			if (offer) {
				offers.push(offer);
			} else if (run && refusal) {
				await this.reportFileEdit(conversation, run, refusal);
			}
		}
		await this.approvals.askFor(
			conversation,
			offers,
			(run) => this.approvals.turnAccess(conversation, run) === "owner",
		);
	}

	async resolveModels() {
		return this.models.resolve();
	}

	async delegationModel(run: string) {
		return this.delegations.modelFor(run, () => this.resolveModels());
	}

	delegationWebToolsEnabled() {
		return this.webPolicy.enabled("delegate");
	}

	webToolsEnabled(context: ChatWebContext) {
		return context === "background" || this.webPolicy.enabled(context);
	}

	delegationToolScope(run: string) {
		return this.delegations.toolScope(run);
	}

	snapshotDelegationTools(run: string, names: Array<string>) {
		this.delegations.snapshotTools(run, names);
	}

	readDelegationFile(run: string, path: string) {
		return this.delegations.readFile(run, path);
	}

	claimDelegationCheck(run: string) {
		return this.delegations.claimCheck(run);
	}

	finishDelegationCheck(run: string, outcome: WorkspaceCheckOutcome) {
		const parsed = workspaceCheckOutcome.safeParse(outcome);
		return parsed.success && this.delegations.finishCheck(run, parsed.data);
	}

	async admitDelegation(run: string, estimate: number) {
		this.delegations.assertFiles(run);
		const skill = this.delegations.skillFor(run);
		if (skill === undefined) {
			throw new Error(SKILL_REJECTED);
		}
		const meter = this.runs.meter(this.payer(run));
		const admitted = meter.admit(estimate);
		try {
			if (skill) {
				this.ctx.storage.transactionSync(() => this.delegations.recordSkillUse(run, skill.name));
			}
		} catch (error) {
			await meter.settle(estimate);
			throw error;
		}
		await admitted;
	}

	checkDelegationSkill(run: string, path?: string) {
		return this.delegations.checkSkill(run, path);
	}

	delegationSkillContext(run: string, opened: Array<string>) {
		return this.delegations.skillContext(run, opened);
	}

	async resolveTurnModels(background?: BackgroundModelRun) {
		if (!background) {
			return this.models.resolveTurn();
		}
		const { id, origin } = background;
		const snapshot = this.runs.backgroundModel(id, origin);
		const queued = origin === "schedule" ? this.runs.queuedReportModel(id) : undefined;
		const models = await this.models.resolveTurn({ origin, snapshot: snapshot ?? queued });
		if (!snapshot && models.background) {
			models.background = this.runs.saveBackgroundModel(id, origin, models.background);
		}
		return models;
	}

	private async ownerStatus() {
		const { waiting, failed, uncertain, oldestWaitS } = this.deliveries.summary();
		const delegated = this.delegations.runningCount();
		const monitors = this.monitors.list();
		const foreground = this.resolveModels();
		const [selection, review] = await Promise.all([foreground, this.models.resolveReview()]);
		return [
			statusRelease(this.env.RELEASE_SHA),
			`Conversation: ${this.conversations.active()}, of ${this.conversations.names().length}`,
			this.models.describe(selection),
			this.models.describeReview(review),
			`Deliveries: ${waiting} waiting (oldest ${oldestWaitS}s), ${failed} failed, ${uncertain} uncertain`,
			`Approvals waiting: ${this.approvals.pending().length}`,
			`Delegated tasks running: ${delegated}`,
			`Monitors: ${monitors.length}, ${monitors.filter((monitor) => monitor.failures > 0).length} failing`,
			"",
			...this.runs.report(),
		].join("\n");
	}

	async delegateFinished(
		{ runId }: { runId: string },
		{
			status,
			summary,
			error,
			reason,
		}: {
			status: string;
			summary?: string;
			error?: string;
			reason?: string;
		},
	) {
		const completed = status === "completed";
		const stop = completed
			? undefined
			: (this.runs.get(runId)?.stop ?? this.safeRunError(reason ?? error));
		await this.delegations.finished(
			runId,
			completed,
			completed ? (summary ?? "") : (stop ?? status),
			stop,
		);
	}

	override getScheduledTasks(): ThinkScheduledTasks {
		return {
			...this.recurring.schedules((id, reminder, at) =>
				this.remind(id, reminder, at, "wall-clock"),
			),
			...this.monitors.schedules(),
			...(Number(this.env.CONVERSATION_RETENTION_DAYS) > 0 && {
				"conversation-retention": {
					schedule: "every day at 04:00" as const,
					timezone: this.env.OWNER_TIME_ZONE,
					handler: () => this.expireConversations(Number(this.env.CONVERSATION_RETENTION_DAYS)),
				},
			}),
		};
	}

	async expireConversations(days: number) {
		const deleted = await this.conversations.expire(days);
		if (deleted.length > 0) {
			await this.tell({
				key: `retention:${deleted.join()}:${Date.now()}`,
				kind: "alert",
				text: `I deleted conversations that you didn't use for ${days} days: ${deleted.join(", ")}`,
			});
		}
	}

	private safeRunError(error?: string) {
		return error && filterCredentialText(error.replaceAll(this.env.TELEGRAM_BOT_TOKEN, "[token]"));
	}

	async endTurn(turn: EndedTurn) {
		const message = capabilityMessageId(turn.requestId);
		const source = message && this.capabilityMessages.get(message);
		if (source) {
			delete source.input;
		}
		await settleTurnResponse(turn, this.safeRunError(turn.error), {
			runs: this.runs,
			review: (response) => {
				this.ctx.waitUntil(
					this.skillReview
						.consider(response)
						.catch(() => console.error("Background skill review failed")),
				);
			},
			askForApprovals: (conversation, waiting) => this.askForApprovals(conversation, waiting),
			isFileEditContinuation: (conversation, requestId) =>
				this.approvals.isFileEditContinuation(conversation, requestId),
			say: async (conversation, message) => {
				await this.say(conversation, message);
			},
			monitorNotBefore: () => {
				const quiet = this.env.OWNER_QUIET_HOURS;
				return quiet ? quietUntil(quiet, this.env.OWNER_TIME_ZONE) : undefined;
			},
		});
	}

	private readonly processingMedia = new Set<number>();

	async handleOwnerMedia(update: MediaUpdate, request: Request): Promise<Response> {
		const id = update.update_id;
		if (this.processingMedia.has(id)) {
			return new Response(null, { status: 503 });
		}
		const kv = this.ctx.storage.kv;
		const day = Math.floor(Date.now() / 86_400_000);
		type MediaDay = { day: number; attempts?: number; ids: Array<number> };
		const recent = kv.get<MediaDay>("owner-media");
		const usage = recent?.day === day ? recent : { day, ids: [], attempts: 0 };
		if (usage.ids.includes(id)) {
			return new Response(null);
		}
		const attempts = usage.attempts ?? usage.ids.length;
		if (attempts >= MEDIA_DAILY_LIMIT) {
			return mediaNotice("Today's Telegram media limit has been reached.", this.env);
		}
		kv.put("owner-media", { ...usage, attempts: attempts + 1 });
		this.processingMedia.add(id);
		try {
			const prepared = await prepareMedia(this.env, update, request, this.workspace.fs);
			const response = prepared.request ? await this.fetch(prepared.request) : prepared.response;
			if (response.ok) {
				const latest = kv.get<MediaDay>("owner-media");
				if (latest?.day === day) {
					kv.put("owner-media", { ...latest, ids: [...latest.ids, id] });
				}
			}
			return response;
		} finally {
			this.processingMedia.delete(id);
		}
	}

	accept(message: string, urls: Array<string>, capabilityInput?: string) {
		// Think picks the conversation later, when the owner may have opened another one.
		this.conversations.route(message);
		this.grants.allow(urls);
		if (capabilityInput?.startsWith("Schedule:\n") && !this.exactScheduleMessages.has(message)) {
			if (this.exactScheduleMessages.size >= MAX_CAPABILITY_MESSAGES) {
				const oldest = this.exactScheduleMessages.keys().next().value;
				if (oldest !== undefined) {
					this.exactScheduleMessages.delete(oldest);
				}
			}
			this.exactScheduleMessages.set(message, capabilityInput);
		}
		if (
			this.servers.capabilityServer() &&
			capabilityInput &&
			!this.capabilityMessages.has(message)
		) {
			const now = Date.now();
			for (const [entry, { expires }] of this.capabilityMessages) {
				if (expires <= now || this.capabilityMessages.size >= MAX_CAPABILITY_MESSAGES) {
					this.capabilityMessages.delete(entry);
				}
			}
			this.capabilityMessages.set(message, {
				input: capabilityInput,
				expires: now + CAPABILITY_MESSAGE_MS,
			});
		}
	}

	async reportCapability(conversation: string, run: string) {
		const message = capabilityMessageId(run);
		const server = this.servers.capabilityServer();
		if (!server || !message || this.runs.get(run)?.status !== "running") {
			return "Capability reporting is unavailable for this turn.";
		}
		const report = this.capabilityQueue.then(async () => {
			const entry = this.capabilityMessages.get(message);
			if (!entry || entry.expires <= Date.now()) {
				return "There is no direct owner message eligible for a capability report.";
			}
			if (entry.input) {
				const input = entry.input;
				delete entry.input;
				const gap = await classifyCapabilityGap(
					createModel(
						this.env,
						this.runs.meter(run),
						await this.resolveModels(),
						"capability check",
					),
					input,
				);
				if (gap) {
					entry.url = await fileCapabilityIssue(
						(tool, input) => this.servers.callGitHub(server, tool, input),
						gap,
					);
				}
			}
			if (!entry.url) {
				return "No capability issue was filed for this message.";
			}
			await this.say(conversation, {
				key: `capability-issue:${message}`,
				kind: "alert",
				text: `I tracked the missing capability here. ${entry.url}`,
			});
			return `Capability issue: ${entry.url}`;
		});
		this.capabilityQueue = report.then(
			() => {},
			() => {},
		);
		return report.catch(() => "I could not record the capability issue.");
	}

	override async beforeTurn(context: TurnContext) {
		const last = context.messages.at(-1);
		if (context.requestId?.startsWith("client:") && last?.role === "user") {
			this.grants.allow(linksIn(JSON.stringify(last.content)));
		}
		return super.beforeTurn(context);
	}

	private getReminderTools(access: () => TurnAccess) {
		return reminderTools(this.reminderScheduler, this.recurring, access);
	}

	private reportBudgetCommand(text: string, messageId: number) {
		const [, , id, value, extra] = text.trim().split(/\s+/u);
		const limit = value && /^\d+$/u.test(value) ? Number(value) : undefined;
		const ceiling = Number(this.env.RUN_TOKEN_BUDGET);
		if (!id || !REMINDER_ID.test(id) || extra) {
			return REPORT_BUDGET_USAGE;
		}
		if (
			value !== undefined &&
			value !== "clear" &&
			(limit === undefined || !Number.isSafeInteger(limit) || limit < 1 || limit > ceiling)
		) {
			return `${REPORT_BUDGET_USAGE} Enter a whole number from 1 to ${ceiling}.`;
		}
		return this.recurring.mutate(async () => {
			const local = this.recurring.get(id);
			const schedule = local
				? undefined
				: await this.recurring.findSchedule(this.reminderScheduler, id);
			const job = local ?? schedule?.payload;
			if (!job) {
				return "No reminder or scheduled report matches that ID. Check /reminders.";
			}
			if (job.mode !== "report") {
				return "Token caps apply to scheduled reports. Find a report ID in /reminders.";
			}
			const { kv } = this.ctx.storage;
			if (value !== undefined) {
				if (messageId <= (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0)) {
					return "This budget change has expired. Send a new /reminders budget command.";
				}
				if (schedule && schedule.type !== "cron" && schedule.time * 1000 <= Date.now()) {
					return `${id} is already due. Check /status jobs ${id}.`;
				}
				this.ctx.storage.transactionSync(() => {
					this.recurring.setTokenCap(id, limit);
					kv.put(LAST_OWNER_MESSAGE, messageId);
				});
				if (value === "clear") {
					return `Cleared the report token cap for ${id}. Future runs use the deployment limits.`;
				}
			} else if (messageId > (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0)) {
				kv.put(LAST_OWNER_MESSAGE, messageId);
			}
			const saved = this.recurring.tokenCap(id);
			return saved === undefined
				? `No report token cap for ${id}. Deployment limits apply.`
				: `${id} has a cap of ${saved} ${saved === 1 ? "token" : "tokens"} per run.`;
		});
	}

	private reportToolsCommand(text: string, messageId: number) {
		const [, , id, action, ...names] = text.trim().split(/\s+/u);
		const selected = action === "set" ? parseReportTools(names) : undefined;
		if (
			!id ||
			!REMINDER_ID.test(id) ||
			(action === "set"
				? !selected
				: names.length || (action && action !== "none" && action !== "clear"))
		) {
			return REPORT_TOOLS_USAGE;
		}
		return this.recurring.mutate(async () => {
			const local = this.recurring.get(id);
			const schedule = local
				? undefined
				: await this.recurring.findSchedule(this.reminderScheduler, id);
			const report = local ?? schedule?.payload;
			if (!report) {
				return "No reminder or scheduled report matches that ID. Check /reminders.";
			}
			if (report.mode !== "report") {
				return "Tool lists apply to scheduled reports. Find a report ID in /reminders.";
			}
			const { kv } = this.ctx.storage;
			const last = kv.get<number>(LAST_OWNER_MESSAGE) ?? 0;
			if (action) {
				if (messageId <= last) {
					return "This tool change has expired. Send a new /reminders tools command.";
				}
				if (schedule && schedule.type !== "cron" && schedule.time * 1000 <= Date.now()) {
					return `${id} is already due. Check /status jobs ${id}.`;
				}
				this.ctx.storage.transactionSync(() => {
					this.recurring.reportTools.set(id, action === "clear" ? null : (selected ?? []));
					kv.put(LAST_OWNER_MESSAGE, messageId);
				});
			} else if (messageId > last) {
				kv.put(LAST_OWNER_MESSAGE, messageId);
			}
			const saved = this.recurring.reportTools.setting(id);
			if (saved === null) {
				return action
					? `Future runs of ${id} use the default tools.`
					: `${id} uses the default tools.`;
			}
			return saved.length
				? `Tools selected for ${id}: ${saved.join(", ")}. Existing permissions still apply.`
				: `No tools are allowed for ${id}.`;
		});
	}

	private reportModelCommand(text: string, messageId: number) {
		const [, , id, action, value, extra] = text.trim().split(/\s+/u);
		if (
			!id ||
			!REMINDER_ID.test(id) ||
			extra ||
			(action === "set" ? !value : value || (action && action !== "clear" && action !== "choices"))
		) {
			return REPORT_MODEL_USAGE;
		}
		return this.recurring.mutate(async () => {
			const local = this.recurring.get(id);
			const schedule = local
				? undefined
				: await this.recurring.findSchedule(this.reminderScheduler, id);
			const job = local ?? schedule?.payload;
			if (!job) {
				return "No reminder or scheduled report matches that ID. Check /reminders.";
			}
			if (job.mode !== "report") {
				return "Model settings apply to scheduled reports. Find a report ID in /reminders.";
			}
			const { kv } = this.ctx.storage;
			if (action === "set" || action === "clear") {
				const expired = () => messageId <= (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0);
				const stale = "This model change has expired. Send a new /reminders model command.";
				if (expired()) {
					return stale;
				}
				let selected: ModelPick | undefined;
				if (action === "set" && value) {
					selected = await this.models.reportModelPick(value);
					if (!selected) {
						return `Choose an available model with tool calling. Use /reminders model ${id} choices.`;
					}
				}
				if (expired()) {
					return stale;
				}
				if (schedule && schedule.type !== "cron" && schedule.time * 1000 <= Date.now()) {
					return `${id} is already due. Check /status jobs ${id}.`;
				}
				this.ctx.storage.transactionSync(() => {
					this.recurring.setReportModel(id, selected);
					kv.put(LAST_OWNER_MESSAGE, messageId);
				});
			} else if (messageId > (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0)) {
				kv.put(LAST_OWNER_MESSAGE, messageId);
			}
			const saved = this.recurring.reportModel(id);
			const { selection, source, warnings } = await this.models.resolveReport(saved);
			const summary = [
				`Scheduled report ${id}`,
				`${source}: ${this.models.priceLabel(selection.primary)}`,
				...warnings,
			];
			if (action !== "choices") {
				return [
					...summary,
					`Use /reminders model ${id} choices to see available models.`,
					...(saved ? [`Use /reminders model ${id} clear to use the report default.`] : []),
				].join("\n");
			}
			const [anthropic, workers] = await Promise.all([
				this.models.catalog("primary"),
				this.models.catalog("fallback"),
			]);
			const choices = eligibleModels([...anthropic.models, ...workers.models], "schedule");
			return this.replyOrFile(
				[
					...summary,
					...(anthropic.unavailable ? ["Anthropic model list is unavailable."] : []),
					...(workers.unavailable ? ["Workers AI model list is unavailable."] : []),
					...(choices.length
						? [
								`Use /reminders model ${id} set MODEL with one of these IDs:`,
								...choices.map(({ id }) => id),
							]
						: ["No models with tool calling are available. Try again later."]),
				].join("\n"),
				"report-models.txt",
			);
		});
	}

	private async reminderCommand(
		action: string | undefined,
		id: string | undefined,
		extra: string | undefined,
		message: string | undefined,
	) {
		if (!action || (action === "list" && !id)) {
			const entries = await listReminders(this.reminderScheduler, this.recurring);
			if (!entries.length) {
				return "No reminders or scheduled reports. Ask me to schedule one.";
			}
			const rows = entries.map((entry) => {
				const status = entry.status === "paused" ? "Paused" : "Active";
				const kind = entry.mode === "report" ? "scheduled report" : "reminder";
				const text = filterCredentialText(entry.text).replaceAll(/\s+/gu, " ");
				const preview = text.length > 120 ? `${text.slice(0, 119).toWellFormed()}…` : text;
				const cap = entry.mode === "report" ? this.recurring.tokenCap(entry.id) : undefined;
				const model = entry.mode === "report" ? this.recurring.reportModel(entry.id) : undefined;
				const timing =
					"schedule" in entry
						? `${entry.schedule} · ${entry.timeZone}`
						: entry.cron
							? `${entry.cron} UTC`
							: entry.nextRun;
				return [
					`${entry.id} · ${status} ${kind}`,
					preview,
					timing,
					entry.skill && `Skill ${entry.skill.name} · ${entry.skill.revision}`,
					cap !== undefined && `Token cap: ${cap} per run`,
					model && `Model override: ${model.id}`,
				]
					.filter(Boolean)
					.join("\n");
			});
			return this.replyOrFile(
				[
					...rows,
					"Use /reminders run ID to run a job now, even when paused. Use /reminders reschedule ID WHEN to change timing or /reminders edit ID TEXT to change text. Use /reminders pause ID, /reminders resume ID, or /reminders cancel ID to manage delivery.",
					REPORT_BUDGET_USAGE,
					REPORT_TOOLS_USAGE,
					REPORT_MODEL_USAGE,
				].join("\n\n"),
				"reminders.txt",
			);
		}
		if (
			action !== "pause" &&
			action !== "resume" &&
			action !== "cancel" &&
			action !== "edit" &&
			action !== "reschedule"
		) {
			return `Use /reminders to list jobs, or add run ID, reschedule ID WHEN, edit ID TEXT, pause ID, resume ID, or cancel ID. ${REPORT_BUDGET_USAGE} ${REPORT_TOOLS_USAGE} ${REPORT_MODEL_USAGE}`;
		}
		const argument = action === "edit" ? " TEXT" : action === "reschedule" ? " WHEN" : "";
		const usage = `/reminders ${action} ID${argument}`;
		if (!id || !REMINDER_ID.test(id) || (argument ? !extra : extra)) {
			return `Use ${usage}. Find the ID in /reminders.`;
		}
		const sequence = Number(/^-?\d+:(\d+)$/u.exec(message ?? "")?.[1]);
		if (!Number.isSafeInteger(sequence) || sequence <= 0) {
			return `Type ${usage} in your private chat.`;
		}
		const missing = "No reminder or scheduled report matches that ID. Check /reminders.";
		if (action === "cancel") {
			return (await cancelReminder(this.reminderScheduler, this.recurring, id))
				? `Cancelled ${id}.`
				: missing;
		}
		return this.recurring.mutate(async () => {
			const local = this.recurring.get(id);
			const schedule = local
				? undefined
				: await this.recurring.findSchedule(this.reminderScheduler, id);
			const current = local ?? schedule;
			if (!current) {
				return missing;
			}
			if (action === "reschedule" && extra) {
				return this.recurring.reschedule(this.reminderScheduler, id, extra, sequence, current);
			}
			if (action === "edit") {
				const checked = editReminderText(extra ?? "");
				if ("error" in checked) {
					return checked.error;
				}
				const due = schedule && schedule.type !== "cron" ? schedule.time * 1000 : undefined;
				switch (this.recurring.edit(id, checked.text, sequence, due)) {
					case "superseded":
						return `A newer edit already updated ${id}. Check /reminders.`;
					case "replayed":
						return `This edit was already saved for ${id}.`;
					case "due":
						return `${id} is already due. Check /status jobs ${id}.`;
					case "updated":
						return `Updated ${id}. Future occurrences will use the new text.`;
				}
			}
			if (schedule && schedule.type !== "cron") {
				return "Only recurring reminders and reports can be paused or resumed.";
			}
			const pause = action === "pause";
			const result = this.recurring.setStatus(id, pause ? "paused" : "active", sequence);
			switch (result) {
				case "superseded":
					return `A newer command already set the state of ${id}. Check /reminders.`;
				case "unchanged":
					return `${id} is already ${pause ? "paused" : "active"}.`;
				case "changed":
					return pause
						? `Paused ${id}. Use /reminders resume ${id} when you're ready.`
						: `Resumed ${id}. It will run at its next scheduled time.`;
			}
		});
	}

	// @ts-expect-error -- Think awaits getTools(), but types it as synchronous.
	override async getTools(): Promise<ToolSet> {
		return {
			...this.buildTools(
				{ conversation: MAIN, run: () => this.payer(this.currentRun()) },
				() => this.currentRun(),
				await this.readNamespaces(),
				async () => this.webToolsEnabled(await this.webContext(this.currentRun())),
			),
			...this.localTools(Boolean(this.servers.capabilityServer())),
		};
	}

	/** Reads Second Brain's catalog again. False means that the turn has no memory. */
	private async readNamespaces() {
		const brain = this.env.SECOND_BRAIN;
		if (!brain) {
			return false;
		}
		try {
			this.namespaces = [secondBrainNamespace(brain, await readSecondBrain(() => brain.catalog()))];
			return true;
		} catch {
			// Think also builds the tools to follow a conversation, where a throw drops the message
			// without a word. beforeTurn() fails a turn that has no codemode tool.
			console.error("Second Brain's catalog failed");
			return false;
		}
	}

	/** The tools that every conversation has, for one caller. */
	private buildTools(
		caller: Caller,
		run: () => string,
		withMemory: boolean,
		webAllowed: () => boolean | Promise<boolean>,
	): ToolSet {
		return bindSharedTools({
			env: this.env,
			grants: this.grants,
			caller,
			reportToolAllowed: (name) =>
				allowsReportTool(this.reportToolScope(caller.conversation, run()), name),
			webAllowed,
			access: () => this.approvals.turnAccess(caller.conversation, caller.run()),
			browsers: this.browsers,
			reminders: (access) => this.getReminderTools(access),
			workspace: this.workspace,
			delegations: this.delegations,
			servers: this.servers,
			monitors: this.monitors,
			skills: this.skills,
			memory: withMemory ? { namespaces: this.namespaces, kv: this.ctx.storage.kv } : undefined,
		});
	}

	/** Describes the tools to a named conversation, whose calls come to callSharedTool(). */
	async sharedTools(): Promise<SharedTools> {
		const tools = this.buildTools(
			{ conversation: MAIN, run: () => "" },
			() => "",
			await this.readNamespaces(),
			() => false,
		);
		return {
			capabilityReports: Boolean(this.servers.capabilityServer()),
			tools: await Promise.all(
				Object.entries(tools).map(async ([name, { description, inputSchema }]) => ({
					name,
					description: typeof description === "string" ? description : undefined,
					inputSchema: await asSchema(inputSchema).jsonSchema,
				})),
			),
			blocks: {
				codemode: this.block("codemode"),
				second_brain: this.block("second_brain"),
				skills: this.block("skills"),
			},
		};
	}

	/** Runs a tool for a named conversation. Resolves with its result as JSON. */
	async callSharedTool(
		{ id, name, input, conversation, run, webContext = "chat" }: SharedCall,
		abortSignal?: AbortSignal,
	): Promise<string> {
		const webAllowed = () => this.webToolsEnabled(webContext);
		const check = () => {
			if (!allowsReportTool(this.reportToolScope(conversation, run), name)) {
				throw new Error(REPORT_TOOL_DENIED);
			}
			abortSignal?.throwIfAborted();
		};
		check();
		if (isWebTool(name) && !webAllowed()) {
			throw new Error(WEB_TOOLS_DISABLED);
		}
		const withMemory =
			Boolean(this.env.SECOND_BRAIN) &&
			(this.namespaces.length > 0 || (await this.readNamespaces()));
		const offered = this.buildTools(
			{ conversation, run: () => this.payer(run) },
			() => run,
			withMemory,
			webAllowed,
		)[name];
		if (!offered?.execute) {
			throw new Error(`There is no tool ${name}.`);
		}
		const checked = await asSchema(offered.inputSchema).validate?.(input);
		if (checked && !checked.success) {
			throw new Error(`Invalid input: ${checked.error.message}`);
		}
		check();
		let result: unknown = await offered.execute(checked ? checked.value : input, {
			toolCallId: id,
			messages: [],
			abortSignal,
			context: {},
		});
		if (typeof result === "object" && result !== null && Symbol.asyncIterator in result) {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion
			for await (const output of result as AsyncIterable<unknown>) {
				result = output;
			}
		}
		return JSON.stringify(result ?? null);
	}

	enqueueOwnerEvent(event: OwnerEvent) {
		return this.events.admit(
			event,
			(message) => this.tell(message),
			(key, prompt) => this.startTurn(key, prompt),
		);
	}

	async deliverReminder(reminder: ReminderSchedule["payload"], schedule: ReminderSchedule) {
		await this.recurring.mutate(async () => {
			this.recurring.recordEnqueued(schedule);
			const id = reminder.replacementFor ?? schedule.id;
			const at = schedule.time * 1000;
			if (
				!this.recurring.isCurrent(id, schedule.id, at) ||
				(await this.recurring.findSchedule(this.reminderScheduler, id))?.id !== schedule.id
			) {
				return;
			}
			await this.remind(id, reminder, at, schedule.type === "cron" ? "UTC cron" : "one-shot");
		});
	}

	private queueManualReminder(id: string, request: number) {
		return this.recurring.mutate(async () => {
			const existing = this.jobs.manualRun(request);
			const status = `See /status jobs ${id}.`;
			if (existing?.id === id) {
				return `This manual run was already queued. ${status}`;
			}
			const { kv } = this.ctx.storage;
			if (existing || request <= (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0)) {
				return "This run request has expired. Send /reminders run ID again to make a new request.";
			}
			const local = this.recurring.get(id);
			const schedule = local
				? undefined
				: await this.recurring.findSchedule(this.reminderScheduler, id);
			const saved = local ?? schedule?.payload;
			if (!saved) {
				return "No reminder or scheduled report matches that ID. Check /reminders.";
			}
			const { mode, text, conversation, skill, proposalEpoch } = saved;
			const reminder = {
				mode,
				text: this.recurring.text(id, text),
				conversation,
				skill,
				proposalEpoch,
			};
			const route =
				mode === "report"
					? (await this.models.resolveReport(this.recurring.reportModel(id))).selection
					: undefined;
			const requested = Date.now();
			// A failed admission can leave an alarm that is already finishing. Arm a fresh one on retry.
			await this.schedule(0, "deliverManualReminder", request, {
				idempotent: false,
				retry: REMINDER_RETRY,
			});
			this.ctx.storage.transactionSync(() => {
				this.jobs.queueManual(id, request, requested, reminder, this.recurring);
				if (route) {
					this.runs.snapshotReportModel(`schedule:${manualReminderOccurrence(id, request)}`, route);
				}
				if (request > (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0)) {
					kv.put(LAST_OWNER_MESSAGE, request);
				}
			});
			return `Queued a manual run of ${id}. ${status}`;
		});
	}

	async deliverManualReminder(request: number) {
		await this.recurring.mutate(() =>
			this.jobs.dispatchManual(request, {
				report: async (conversation = MAIN, run, text, metadata) => {
					if (this.runs.get(run)) {
						return;
					}
					if (!this.conversations.has(conversation)) {
						throw new Error("The scheduled report's conversation was removed.");
					}
					if (metadata.proposalEpoch !== undefined) {
						await this.startProposedReport(conversation, run, text, metadata);
					} else {
						await (await this.open(conversation)).startTurn(run, text, metadata);
					}
				},
				message: (message) => this.tell(message),
			}),
		);
	}

	private remind(id: string, reminder: Reminder, at: number, timing: Timing) {
		return this.jobs.dispatchScheduled(id, reminder, at, timing, this.recurring, {
			report: async (conversation, run, text, metadata) => {
				if (!this.runs.queuedReportModel(run) && !this.runs.backgroundModel(run, "schedule")) {
					const { selection } = await this.models.resolveReport(this.recurring.reportModel(id));
					this.runs.snapshotReportModel(run, selection);
				}
				if (metadata.proposalEpoch !== undefined) {
					await this.startProposedReport(conversation ?? MAIN, run, text, metadata);
				} else {
					await this.startTurnIn(conversation ?? MAIN, run, text, metadata);
				}
			},
			message: (message) => this.tell(message),
		});
	}

	private async startProposedReport(
		conversation: string,
		run: string,
		text: string,
		metadata: ScheduledReport,
	) {
		if (
			!this.conversations.has(conversation) ||
			this.approvals.mcpEpoch(conversation) !== metadata.proposalEpoch
		) {
			throw new Error("The approved report's conversation changed.");
		}
		const chat = await this.open(conversation);
		if (
			this.conversations.has(conversation) &&
			this.approvals.mcpEpoch(conversation) === metadata.proposalEpoch
		) {
			await chat.startTurn(run, text, metadata);
			return;
		}
		throw new Error("The approved report's conversation changed.");
	}

	override getMessengers() {
		return {
			telegram: withTelegramCommandPost(
				withSafeMarkdown(
					telegramMessenger({
						nativeStreaming: true,
						token: this.env.TELEGRAM_BOT_TOKEN,
						capabilities: { maxMessageLength: TELEGRAM_MESSAGE_LIMIT },
						delivery: { splitText: messageParts },
						userName: "think_agent",
						secretToken: this.env.TELEGRAM_WEBHOOK_SECRET,
						conversation: ({ message }) =>
							this.conversations.replyTarget(message?.id, Conversation),
					}),
				),
				this.env,
			),
		};
	}
}
