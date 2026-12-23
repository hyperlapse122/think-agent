import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";
import { Think } from "@cloudflare/think";
import type { Session, TurnConfig, TurnContext } from "@cloudflare/think";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { createCompactFunction } from "agents/sessions";
import type { TaskStep } from "agents/tasks";
import { generateText } from "ai";
import type { ToolSet } from "ai";
import { Approvals } from "./approvals.ts";
import { exportBackup, RECOVERY_PREFIX, restoreBackup } from "./backup.ts";
import { Checkpoints } from "./checkpoints.ts";
import { createCodemodeTool, directTools, namespaceSection } from "./codemode.ts";
import type { Namespace } from "./codemode.ts";
import { Delegate, Delegations } from "./delegate.ts";
import { Deliveries } from "./deliveries.ts";
import type { Outgoing } from "./deliveries.ts";
import { EventLog } from "./events.ts";
import type { OwnerEvent } from "./events.ts";
import { createExecTool } from "./exec.ts";
import { migrate } from "./migrate.ts";
import { McpServers } from "./mcp.ts";
import { createModel } from "./model.ts";
import { Monitors, quietUntil } from "./monitors.ts";
import { MEDIA_DAILY_LIMIT, mediaNotice, prepareMedia } from "./owner-media.ts";
import type { MediaUpdate } from "./owner-media.ts";
import { RecurringReminders, reminderTools } from "./reminders.ts";
import type { Reminder, ReminderSchedule } from "./reminders.ts";
import { Runs } from "./runs.ts";
import type { Meter, ModelUsage, RunOrigin } from "./runs.ts";
import {
	memoryAdminAction,
	memoryContext,
	readSecondBrain,
	secondBrainNamespace,
} from "./second-brain.ts";
import { Skills } from "./skills.ts";
import { Transcript } from "./transcript.ts";
import { fetchPageTool, UrlGrants, webTools } from "./web.ts";

const COMPACT_AFTER_TOKENS = 60_000;
const MAX_STEPS = 30;
const MISSED_AFTER_MS = 24 * 60 * 60 * 1000;
const DELEGATE_BUDGET_MS = 15 * 60 * 1000;
const KEEP_DELEGATES_MS = 7 * 24 * 60 * 60 * 1000;
const NO_UPDATE = "NO_UPDATE";
const PROMPT_SHAPE_KEY = "prompt-shape";

/** A block whose changes are appended to the conversation, so the cached prefix stays. */
function remindBlock(label: string, content: () => string) {
	return { label, whenChanged: "remind" as const, provider: { get: async () => content() } };
}

function today(timeZone: string) {
	const now = new Date();
	const date = now.toLocaleDateString("en-CA", { timeZone });
	const weekday = now.toLocaleDateString("en-US", { timeZone, weekday: "long" });
	return `Today is ${weekday}, ${date}, in the user's time zone (${timeZone}).`;
}

// A background turn's ID names what started it, and Think keeps the ID across restarts.
const ORIGINS = ["schedule", "event", "monitor", "delegate"] as const;
function originOf(requestId: string): RunOrigin {
	return ORIGINS.find((origin) => requestId.startsWith(`${origin}:`)) ?? "chat";
}

type ChatResponse = Parameters<Think<Env>["onChatResponse"]>[0];

/** What a turn says at its end, without what it said between tool calls. */
function finalText({ parts }: ChatResponse["message"]) {
	const texts = (from: number) =>
		parts
			.slice(from)
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n\n")
			.trim();
	const lastTool = parts.findLastIndex(
		({ type }) => type.startsWith("tool-") || type === "dynamic-tool",
	);
	return texts(lastTool + 1) || texts(0);
}

export class Assistant extends Think<Env> {
	private readonly grants = new UrlGrants(this.ctx.storage.sql);
	private readonly events = new EventLog(this.ctx.storage.sql);
	private readonly recurring = new RecurringReminders(
		this.ctx.storage.kv,
		this.env.OWNER_TIME_ZONE,
	);
	private readonly runs = new Runs(
		this.ctx.storage.sql,
		{ run: Number(this.env.RUN_TOKEN_BUDGET), day: Number(this.env.DAILY_TOKEN_BUDGET) },
		this.env.MODEL_PRICES,
		this.env.OWNER_TIME_ZONE,
	);
	private readonly deliveries = new Deliveries(this.ctx.storage, this.env, (id, run) =>
		this.tasks.run(
			"deliver@v1",
			{ id },
			{ idempotencyKey: `delivery:${id}:${run}`, retain: false },
		),
	);
	private readonly servers = new McpServers(this.ctx.storage.kv, this);
	private readonly approvals = new Approvals(this.ctx.storage.sql, (message) => this.tell(message));
	private readonly delegations = new Delegations(this.ctx.storage.sql, {
		grants: this.grants,
		start: async (run, parent, input) => {
			await this.clearAgentToolRuns({ olderThan: Date.now() - KEEP_DELEGATES_MS });
			this.runs.start(run, "delegate", parent);
			const { status, error } = await this.runAgentTool(Delegate, {
				input,
				runId: run,
				detached: { onFinish: "delegateFinished", maxBudgetMs: DELEGATE_BUDGET_MS },
			});
			return status === "error" ? { error: error ?? "The agent did not start." } : {};
		},
		cancel: (run) => this.cancelAgentTool(run),
		combine: (work, prompt) => this.startTurn(`delegate:${work}`, prompt),
	});
	private readonly monitors = new Monitors(this.ctx.storage.sql, {
		grants: this.grants,
		read: async (url) => {
			const page = await fetchPageTool(this.env).execute({ url }, {});
			if (page.status >= 400) {
				throw new Error(`The page answered ${page.status}`);
			}
			return page.content;
		},
		run: (id, prompt) => this.startTurn(id, prompt),
		alert: async (key, text) => {
			await this.tell({ key, kind: "alert", text });
		},
		reschedule: () => this.internal_reconcileScheduledTasks(),
	});

	readonly taskDefinitions = {
		"deliver@v1": (input: { id: number }, step: TaskStep) => this.deliveries.deliver(input, step),
	};

	// Each message starts its own turn, and Think's durable queue keeps their order. The Chat SDK's
	// own queue loses a waiting message when the object restarts.
	override messengerConcurrency = "concurrent" as const;
	// A repeated call must not run an outside action again after its result was lost.
	override actionLedgerPendingRetryLeaseMs = false as const;

	/** A restored copy must not act on its own, so its schedules wait for `/deliveries enable`. */
	override async alarm() {
		if (!this.deliveries.disabled) {
			await super.alarm();
		}
	}

	backupExport() {
		if (this.name.startsWith(RECOVERY_PREFIX) && !this.deliveries.disabled) {
			return null;
		}
		return exportBackup(this.ctx.storage, {
			release: this.env.RELEASE_SHA,
			model: this.env.ASSISTANT_MODEL,
			fallbackModel: this.env.ASSISTANT_FALLBACK_MODEL,
			timeZone: this.env.OWNER_TIME_ZONE,
			memoryWorkspace: this.env.SECOND_BRAIN_CONTEXT_WORKSPACE,
		});
	}

	/** Loads a backup into this object if it is empty. Resolves with the reason if it can't. */
	async backupRestore(body: ReadableStream<Uint8Array>) {
		if (this.messages.length > 0 || this.deliveries.disabled) {
			await body.cancel();
			return "This agent already has a conversation. Restore into an empty one.";
		}
		const problem = await restoreBackup(this.ctx.storage, body);
		if (problem !== null) {
			return problem;
		}
		// Think still holds the empty conversation in memory. The next request starts it again.
		this.ctx.waitUntil(scheduler.wait(100).then(() => this.ctx.abort("Restored from a backup")));
		return null;
	}

	/** Sends the owner a message that doesn't answer one of theirs. */
	tell(message: Outgoing) {
		return this.deliveries.enqueue(message);
	}

	/** Starts a turn with all tools. A second call with the same ID is a no-op. */
	private async startTurn(id: string, text: string) {
		await this.submitMessages(
			[
				{
					id: `${id}:input`,
					role: "user",
					parts: [
						{
							type: "text",
							text: `${text}\n\n(Started in the background. Your final reply goes to the owner's Telegram as plain text, so write it to stand alone.)`,
						},
					],
				},
			],
			{ submissionId: id },
		);
	}

	// The `mcp` tool applies the owner's permissions, and keeps the cached tool list stable.
	override includeMcpTools = false;
	// Shortening old tool results rewrites the cached prefix. Compaction bounds the history instead.
	override truncationStep = Number.POSITIVE_INFINITY;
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
	private skills = new Skills(this.ctx.storage.kv);
	// For the context blocks. getTools() sets it on each turn, before Think reads them.
	private namespaces: Array<Namespace> = [];

	/** Charges each model call to the turn it runs for. */
	private readonly meter: Meter = {
		admit: (estimate) => this.runs.meter(this.payingRun()).admit(estimate),
		settle: (estimate, usage) => this.runs.meter(this.payingRun()).settle(estimate, usage),
	};

	private payingRun() {
		const turn = this.activeTurn?.requestId;
		if (turn && this.runs.get(turn)) {
			return turn;
		}
		// Compaction outside a turn.
		const id = `other:${new Date().toISOString().slice(0, 13)}`;
		if (!this.runs.get(id)) {
			this.runs.start(id, "other");
			this.runs.finish(id, "completed");
		}
		return id;
	}

	override getModel() {
		return createModel(this.env, this.meter);
	}

	override getSystemPrompt() {
		return [
			"You are the user's personal assistant. Answer briefly, in the language the user writes in.",
			"Keep documents, lists, and drafts the user wants to keep in files under /workspace.",
			"After a task of several steps that will come up again, propose a skill for it, or a change to the one you used.",
			...(this.env.SECOND_BRAIN
				? [
						"When the user corrects you or changes a preference, recall the note it contradicts, remember the new version, and mark the old note deprecated.",
					]
				: []),
		].join(" ");
	}

	override configureContext() {
		// No block calls catalog(): Think reads them all at startup, where a failure would stop the object.
		const memory = this.env.SECOND_BRAIN
			? [
					remindBlock("codemode", () => namespaceSection(this.namespaces)),
					remindBlock("second_brain", () =>
						this.namespaces.map((namespace) => namespace.instructions).join("\n\n"),
					),
				]
			: [];
		return [
			...memory,
			remindBlock("skills", () => this.skills.catalog()),
			remindBlock("date", () => today(this.env.OWNER_TIME_ZONE)),
		];
	}

	override configureSession(session: Session) {
		return session
			.onCompaction(
				createCompactFunction({
					summarize: async (prompt) =>
						(
							await generateText({
								model: this.getModel(),
								prompt,
								maxOutputTokens: 16_000,
								maxRetries: this.env.ASSISTANT_FALLBACK_MODEL ? 0 : undefined,
							})
						).text,
				}),
			)
			.compactAfter(COMPACT_AFTER_TOKENS);
	}

	override async onStart() {
		// Think starts turns and schedules in its own onStart, and those use these tables.
		for (const part of [
			this.grants,
			this.events,
			this.runs,
			this.deliveries,
			this.approvals,
			this.delegations,
			this.monitors,
		]) {
			part.setUp();
		}
		await super.onStart();
		try {
			await migrate(this, this.ctx.storage, this.events);
		} catch (error) {
			// The next start tries again. The agent must answer meanwhile.
			console.error("Migration failed", error);
		}
		this.mcp.configureOAuthCallback({
			customHandler: ({ authSuccess }) =>
				new Response(
					authSuccess
						? "Signed in. Send /mcp in Telegram to see the server."
						: "The sign-in failed. Send /mcp reconnect NAME in Telegram for a new link.",
				),
		});
		// Think keeps the system prompt it recorded with the conversation, so rebuild it once when
		// its blocks change.
		const shape = this.env.SECOND_BRAIN ? "second-brain+skills" : "no-memory+skills";
		if (this.ctx.storage.kv.get(PROMPT_SHAPE_KEY) !== shape) {
			await this.context.refreshSystemPrompt();
			this.ctx.storage.kv.put(PROMPT_SHAPE_KEY, shape);
		}
		await this.deliveries.resume();
		// A child calls back into this object, which answers nobody until onStart() ends.
		this.ctx.waitUntil(
			this.delegations
				.resume((run) => this.hasAgentToolRun(Delegate, run))
				.catch((error: unknown) => console.error("Delegated tasks did not resume", error)),
		);
		await this.askForApprovals();
	}

	/** Runs a command from the owner's chat without a model call, and resolves with the reply. */
	async ownerCommand(text: string, origin: string): Promise<string> {
		const [name, action, id] = text.trim().split(/\s+/u);
		switch (name) {
			case "/stop": {
				this.cancelAllChats();
				const delegated = await this.delegations.cancel();
				return delegated ? `Stopped, with ${delegated} delegated tasks.` : "Stopped.";
			}
			case "/deliveries": {
				const paused = this.deliveries.disabled;
				const reply = await this.deliveries.ownerCommand(text);
				if (paused && !this.deliveries.disabled) {
					// Runs what is due, and sets the next alarm.
					await super.alarm();
				}
				return reply;
			}
			case "/skills":
				return this.skills.ownerCommand(text);
			case "/mcp":
				return this.servers.ownerCommand(text, origin);
			case "/approvals":
				if (id && (action === "approve" || action === "reject")) {
					return this.decideApproval(id, action === "approve");
				}
				return (
					this.approvals
						.pending()
						.map((row) => `${row.id} ${row.action}`)
						.join("\n") || "Nothing is waiting for approval."
				);
			default:
				return this.ownerStatus();
		}
	}

	/** Handles a press on a button that this agent sent. */
	async ownerPress(data: string): Promise<string> {
		const [action, id] = data.split(":");
		return id && (action === "approve" || action === "reject")
			? this.decideApproval(id, action === "approve")
			: "Unknown button.";
	}

	private async decideApproval(id: string, approve: boolean) {
		const { text, execution } = this.approvals.decide(id, approve);
		if (execution) {
			// The scheduler retries it after a restart, and Telegram gets its answer at once.
			await this.schedule(1, "applyDecision", { execution, approve }, { idempotent: true });
		}
		return text;
	}

	async applyDecision({ execution, approve }: { execution: string; approve: boolean }) {
		if (approve) {
			await this.approveExecution(execution);
		} else {
			await this.rejectExecution(execution, "The owner rejected this action.");
		}
	}

	private async askForApprovals() {
		for (const execution of this.approvals.expire()) {
			await this.rejectExecution(execution, "Nobody approved this in 24 hours.", {
				autoContinue: false,
			});
		}
		await this.approvals.ask(await this.pendingApprovals());
	}

	private ownerStatus() {
		const { waiting, failed, uncertain, oldestWaitS } = this.deliveries.summary();
		const delegated = this.delegations.status().filter(({ state }) => state === "running").length;
		const monitors = this.monitors.list();
		return [
			`Release ${this.env.RELEASE_SHA.slice(0, 12)}`,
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
		this.runs.finish(
			runId,
			completed ? "completed" : "error",
			completed ? undefined : (reason ?? error),
		);
		const refused = this.runs.get(runId)?.stop;
		await this.delegations.finished(
			runId,
			completed,
			completed ? (summary ?? "") : (refused ?? error ?? reason ?? status),
		);
	}

	admitDelegate(run: string, estimate: number) {
		return this.runs.meter(run).admit(estimate);
	}

	settleDelegate(run: string, estimate: number, usage?: ModelUsage) {
		return this.runs.meter(run).settle(estimate, usage);
	}

	override getScheduledTasks() {
		return {
			...this.recurring.schedules((id, reminder, at) => this.remind(id, reminder, at)),
			...this.monitors.schedules(),
		};
	}

	override getActions(): ReturnType<Think<Env>["getActions"]> {
		const brain = this.env.SECOND_BRAIN;
		return {
			mcp_ask: this.servers.askAction(),
			...(brain && { memory_admin: memoryAdminAction(brain) }),
		};
	}

	override afterToolCall({ requestId, toolName }: Parameters<Think<Env>["afterToolCall"]>[0]) {
		if (requestId) {
			this.runs.countTool(requestId, toolName);
		}
	}

	/** Records the turn, and delivers it when no Telegram message is waiting for the answer. */
	override async onChatResponse({ message, requestId, status, error }: ChatResponse) {
		this.runs.finish(requestId, status, error?.replaceAll(this.env.TELEGRAM_BOT_TOKEN, "[token]"));
		await this.askForApprovals();
		const run = this.runs.get(requestId);
		if (run?.status === "budget") {
			await this.tell({
				key: `stopped:${requestId}`,
				kind: "alert",
				text: `I stopped a ${run.origin} run. ${run.stop}`,
			});
			return;
		}
		const text = finalText(message);
		if (status === "completed" && !text && (await this.pendingApprovals()).length === 0) {
			await this.tell({
				key: `empty:${requestId}`,
				kind: "alert",
				text: `A ${originOf(requestId)} run ended after its last step without an answer. Ask me to go on, or make the task smaller.`,
			});
			return;
		}
		if (requestId.startsWith("messenger:") || status === "aborted") {
			return;
		}
		if (status === "error") {
			await this.tell({
				key: `failed:${requestId}`,
				kind: "alert",
				text: `A ${originOf(requestId)} run failed. Send /status for the reason.`,
			});
			return;
		}
		if (text && text !== NO_UPDATE) {
			const quiet = originOf(requestId) === "monitor" && this.env.OWNER_QUIET_HOURS;
			await this.tell({
				key: `turn:${requestId}`,
				kind: "turn",
				text,
				notBefore: quiet ? quietUntil(quiet, this.env.OWNER_TIME_ZONE) : undefined,
			});
		}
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
			const prepared = await prepareMedia(this.env, update, request, async (path, bytes) => {
				await this.workspace.fs.mkdir("/workspace/inbox", { recursive: true });
				await this.workspace.fs.writeFile(path, bytes);
			});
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

	allowUrls(urls: Array<string>) {
		this.grants.allow(urls);
	}

	getReminderTools() {
		return reminderTools(
			{
				add: (when, reminder) =>
					this.schedule(when, "deliverReminder", reminder, {
						idempotent: true,
						retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000 },
					}),
				list: () => this.listSchedules(),
				get: (id) => this.getScheduleById(id),
				cancel: (id) => this.cancelSchedule(id),
				reschedule: () => this.internal_reconcileScheduledTasks(),
			},
			this.recurring,
			this.env.OWNER_TIME_ZONE,
		);
	}

	// @ts-expect-error -- Think awaits getTools(), but types it as synchronous.
	override async getTools(): Promise<ToolSet> {
		const web = webTools(this.env, this.grants);
		const mcp = this.servers.tool();
		// Replaces the `exec` that Think offers for the workspace.
		const own = {
			...web,
			...this.getReminderTools(),
			checkpoint: new Checkpoints(this.workspace).tool(),
			delegate: this.delegations.tool(() => this.payingRun()),
			exec: createExecTool(this.workspace),
			mcp,
			monitor: this.monitors.tool(),
			search_conversation: new Transcript(this.ctx.storage.sql).tool(),
			skills: this.skills.tool(),
		};
		const brain = this.env.SECOND_BRAIN;
		if (!brain) {
			return own;
		}
		try {
			this.namespaces = [secondBrainNamespace(brain, await readSecondBrain(() => brain.catalog()))];
		} catch (error) {
			// Think also builds the tools to follow a conversation, where a throw drops the message
			// without a word. beforeTurn() fails a turn that has no codemode tool.
			console.error("Second Brain's catalog failed", error);
			return own;
		}
		return {
			...own,
			...directTools(this.namespaces),
			codemode: createCodemodeTool({
				tools: { ...web, mcp, ...createAITools({ workspace: this.workspace }) },
				namespaces: this.namespaces,
				kv: this.ctx.storage.kv,
			}),
		};
	}

	enqueueOwnerEvent(event: OwnerEvent) {
		return this.events.accept(event, async ({ id, text, mode }) => {
			if (mode === "task") {
				await this.startTurn(`event:${id}`, `An event from the owner's own system asks: ${text}`);
			} else {
				await this.tell({ key: `event:${id}`, kind: "event", text: `Event: ${text}` });
			}
		});
	}

	async deliverReminder(reminder: Reminder, schedule: ReminderSchedule) {
		await this.remind(schedule.id, reminder, schedule.time * 1000);
	}

	private async remind(id: string, { mode, text }: Reminder, at: number) {
		// The scheduler keeps the original time through an outage. A day later it's no reminder.
		if (Date.now() - at > MISSED_AFTER_MS) {
			return;
		}
		const occurrence = `${id}:${Math.floor(at / 1000)}`;
		if (mode === "report") {
			await this.startTurn(`schedule:${occurrence}`, `A scheduled report is due. Request: ${text}`);
		} else {
			await this.tell({ key: `reminder:${occurrence}`, kind: "reminder", text });
		}
	}

	override async beforeTurn({
		tools,
		system,
		messages,
		continuation,
		abortSignal,
		requestId,
	}: TurnContext): Promise<TurnConfig> {
		const run = requestId ?? this.payingRun();
		if (requestId) {
			this.runs.start(requestId, originOf(requestId));
		}
		const refusal = this.runs.refusal(run);
		if (refusal) {
			this.runs.stop(run, refusal);
			throw new Error(refusal);
		}
		// The agent must not answer as if it had no memory. Think tells the user nothing about a failed
		// turn, so this does.
		if (this.env.SECOND_BRAIN && !("codemode" in tools)) {
			await this.deliverNotice("Sorry, I can't reach my memory right now. Please try again.");
			throw new Error("Second Brain is unavailable");
		}
		const workspace = this.env.SECOND_BRAIN_CONTEXT_WORKSPACE;
		const last = messages.at(-1);
		const context =
			this.env.SECOND_BRAIN && workspace && !continuation && last?.role === "user"
				? await memoryContext(this.env.SECOND_BRAIN, workspace, last.content, abortSignal)
				: "";
		return {
			...(context
				? {
						instructions: `${system}

${context}`,
					}
				: null),
			maxOutputTokens: 16_000,
			maxSteps: MAX_STEPS,
			maxRetries: this.env.ASSISTANT_FALLBACK_MODEL ? 0 : undefined,
			providerOptions: {
				anthropic: { effort: this.env.ASSISTANT_EFFORT, cacheControl: { type: "ephemeral" } },
			},
		};
	}

	override getMessengers() {
		return {
			telegram: telegramMessenger({
				token: this.env.TELEGRAM_BOT_TOKEN,
				userName: "think_agent",
				secretToken: this.env.TELEGRAM_WEBHOOK_SECRET,
				conversation: "self",
			}),
		};
	}
}
