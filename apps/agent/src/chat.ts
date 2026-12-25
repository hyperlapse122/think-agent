import { Think } from "@cloudflare/think";
import type { Session, TurnConfig, TurnContext } from "@cloudflare/think";
import type { ContextConfig } from "agents/context";
import { createCompactFunction, isCompactionMessage } from "agents/sessions";
import type { SessionMessage } from "agents/sessions";
import { generateText } from "ai";
import type { JSONSchema7, LanguageModel, ToolSet } from "ai";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Waiting } from "./approvals.ts";
import type { BrowserRequest } from "./browser.ts";
import { bindActions, bindLocalTools } from "./capabilities.ts";
import {
	containsCredential,
	containsCredentialFields,
	containsOwnerCredential,
	CREDENTIAL_BLOCKED,
} from "./credential-filter.ts";
import { delegatedEditAction, editApprovalTurn } from "./delegate-edit-action.ts";
import { FILE_EDIT_ACTION, FILE_EDIT_TURN, fileEditActionInput } from "./delegate-files.ts";
import type { Outgoing } from "./deliveries.ts";
import {
	blockedInstruction,
	blockedInstructionFields,
	INSTRUCTION_BLOCKED,
} from "./instruction-scan.ts";
import { readLearningTranscript, SKILL_REVIEW_MAX_BYTES } from "./learn.ts";
import { mcpApprovalBinding, mcpCallSchema } from "./mcp.ts";
import type { McpApprovalBinding, McpCall } from "./mcp.ts";
import { createModel } from "./model.ts";
import { modelOptions } from "./model-settings.ts";
import type { BackgroundModelRun, TurnModels } from "./model-settings.ts";
import type { Meter, ModelUsage } from "./runs.ts";
import { completedSkillReviewReply } from "./skill-review.ts";
import { Memory } from "./second-brain.ts";
import {
	REPORT_PROPOSAL,
	REPORT_PROPOSAL_REFUSED,
	reportProposalInput,
	reportProposalKey,
	reportProposalPreview,
	reportProposalTerms,
} from "./report-proposal.ts";
import type { ReportProposalInput, ReportProposalTerms } from "./report-proposal.ts";
import { reminderInput } from "./reminders.ts";
import type { ReminderInput, ScheduledReport, ScheduleResult } from "./reminders.ts";
import {
	SCHEDULE_REMINDER,
	exactScheduleRequest,
	scheduleAction,
	scheduleApprovalKey,
	scheduleApprovalPreview,
	scheduleTerms,
} from "./schedule-action.ts";
import type { ScheduleTerms } from "./schedule-action.ts";
import { allowsReportTool, REPORT_TOOL_DENIED, usesReportTools } from "./report-tools.ts";
import type { ReportToolScope } from "./report-tools.ts";
import { ReportSkill } from "./report-skill.ts";
import type { SkillRevision, Skills } from "./skills.ts";
import { Soul, soulBlock } from "./soul.ts";
import { requestsTaskList, TaskList } from "./task-list.ts";
import { guardWorkspaceOutputs, scanModelToolOutputs } from "./tool-output.ts";
import { webToolVisible } from "./web-tool-policy.ts";
import type { ChatWebContext } from "./web-tool-policy.ts";
import { Transcript } from "./transcript.ts";

export const COMPACT_AFTER_TOKENS = 60_000;
const MANUAL_COMPACTION_TIMEOUT_MS = 25_000;

export type CompactionTarget = { opened: number; epoch: string };
type CompactionAdmission = { payer: string } | { outcome: "changed" | "budget" };

type ManualCompaction = {
	current: () => Promise<boolean>;
	signal: AbortSignal;
	meter: Meter;
	outcome: "short" | "failed" | "changed" | "budget";
};

const manualCompaction = new AsyncLocalStorage<ManualCompaction>();
const tokenFormat = new Intl.NumberFormat("en-US");

function formatEstimate(tokens: number | null) {
	return tokens === null ? "unknown" : tokenFormat.format(tokens);
}
const CONTEXT_ESTIMATE_MAX_STEPS = 4096;
const LAST_MODEL_INPUT = "last-model-input-tokens";
const MAX_STEPS = 30;
// Compaction doesn't count what the blocks added to the messages.
const MAX_REMINDER_CHARS = 40_000;
const PROMPT_SHAPE_KEY = "prompt-shape";
const SECTION_RULE = "═".repeat(46);
const CONTEXT_REMINDER = `These context blocks changed after the system prompt was written. Their current values below replace the ones in the system prompt.\n\n${SECTION_RULE}\n`;
const SKILLS_SECTION = `${SECTION_RULE}\nSKILLS [readonly]\n${SECTION_RULE}\n`;
const INSTRUCTION_TOOLS = new Set([
	"skills",
	"mcp",
	"mcp_ask",
	"codemode",
	"search_context",
	"set_context",
	"memory_admin",
	"task_list",
	REPORT_PROPOSAL,
	SCHEDULE_REMINDER,
]);

function scansTool(name: string) {
	return INSTRUCTION_TOOLS.has(name) || name.startsWith("second_brain__");
}

function scanSkillSection(text: string) {
	const start = text.indexOf(SKILLS_SECTION);
	if (start < 0) {
		return text;
	}
	const body = start + SKILLS_SECTION.length;
	const next = text.indexOf(`\n\n${SECTION_RULE}\n`, body);
	const end = next < 0 ? text.length : next;
	return containsCredential(text.slice(body, end))
		? text.slice(0, body) + CREDENTIAL_BLOCKED + text.slice(end)
		: text;
}

function toolInputHasCredential(name: string, input: unknown) {
	return (
		(name === REPORT_PROPOSAL ||
			name === SCHEDULE_REMINDER ||
			name === "task_list" ||
			name === "skills" ||
			(name === "mcp" && isSkillRead(input))) &&
		containsCredentialFields(input)
	);
}

function isSkillRead(input: unknown) {
	const request =
		input !== null && typeof input === "object" && "request" in input ? input.request : undefined;
	return (
		typeof request === "object" &&
		request !== null &&
		"operation" in request &&
		request.operation === "read_skill"
	);
}

function scanCompaction(messages: Array<SessionMessage>) {
	const scanned = messages.map((message) => ({
		...message,
		parts: message.parts.map((part) => {
			if (
				isCompactionMessage(message) &&
				part.type === "text" &&
				part.text &&
				(blockedInstruction(part.text) || containsCredential(part.text))
			) {
				return {
					...part,
					text: containsCredential(part.text) ? CREDENTIAL_BLOCKED : INSTRUCTION_BLOCKED,
				};
			}
			const name =
				part.type === "dynamic-tool"
					? part.toolName
					: part.type.startsWith("tool-")
						? part.type.slice(5)
						: undefined;
			if (!name) {
				return part;
			}
			const instructionTool = scansTool(name);
			return {
				...part,
				...(instructionTool &&
				(blockedInstructionFields(part.input) || toolInputHasCredential(name, part.input))
					? { input: {} }
					: null),
				...("errorText" in part && containsCredentialFields(part.errorText)
					? { errorText: CREDENTIAL_BLOCKED }
					: null),
				...(containsCredentialFields(part.output)
					? { output: CREDENTIAL_BLOCKED }
					: instructionTool && blockedInstructionFields(part.output)
						? { output: INSTRUCTION_BLOCKED }
						: null),
			};
		}),
	}));
	// Sessions marks clipped compaction batches with a non-enumerable symbol.
	for (const key of Object.getOwnPropertySymbols(messages)) {
		const descriptor = Object.getOwnPropertyDescriptor(messages, key);
		if (descriptor) {
			Object.defineProperty(scanned, key, descriptor);
		}
	}
	return scanned;
}

/** The conversation that the Assistant holds itself. It always exists. */
export const MAIN = "main";

export type BackgroundTurn =
	| { origin: "monitor" | "delegate_files" | "delegate_edit" }
	| ScheduledReport;

/** The prompt's context blocks whose text comes from the shared tools. */
export type Blocks = Record<"codemode" | "second_brain" | "skills", string>;

export interface EndedTurn {
	conversation: string;
	requestId: string;
	status: "completed" | "error" | "aborted";
	error?: string;
	text: string;
	waiting: Array<Waiting>;
	reviewReply?: string;
}

export interface SharedTools {
	capabilityReports: boolean;
	tools: Array<{ name: string; description?: string; inputSchema: JSONSchema7 }>;
	blocks: Blocks;
}

export interface SharedCall {
	id: string;
	conversation: string;
	run: string;
	webContext?: ChatWebContext;
	name: string;
	input: unknown;
}

/** What a conversation needs from the object that owns everything the conversations share. */
export interface Hub {
	webToolsEnabled(context: ChatWebContext): boolean | Promise<boolean>;
	resolveTurnModels(background?: BackgroundModelRun): Promise<TurnModels>;
	/** Records the turn. Resolves with the reason if its budget is spent. */
	beginRun(conversation: string, run?: string): Promise<string | undefined>;
	admitRun(run: string, estimate: number): Promise<void>;
	compactionCurrent(conversation: string, target: CompactionTarget): boolean | Promise<boolean>;
	admitCompaction(
		conversation: string,
		target: CompactionTarget,
		estimate: number,
		payer?: string,
	): Promise<CompactionAdmission>;
	settleRun(run: string, estimate: number, usage?: ModelUsage): Promise<void>;
	countTool(run: string, name: string): Promise<void>;
	/** Records the turn's end, asks for its approvals, and delivers what no message waits for. */
	endTurn(turn: EndedTurn): Promise<void>;
	finishClearedRun(run: string): Promise<void>;
	/** Asks the owner about each action once. */
	askForApprovals(conversation: string, waiting: Array<Waiting>): Promise<void>;
	isFileEditContinuation(conversation: string, requestId: string): Promise<boolean>;
	applyDelegatedEdit(
		conversation: string,
		run: string,
		requestId: string,
		toolCallId: string,
	): Promise<string>;
	tell(message: Outgoing): Promise<boolean>;
	prepareSchedule(
		conversation: string,
		run: string,
		input: ReminderInput,
		direct: boolean,
	): Promise<ScheduleTerms>;
	dispatchSchedule(
		conversation: string,
		run: string,
		terms: ScheduleTerms,
		signal: AbortSignal,
	): Promise<ScheduleResult>;
	prepareReportProposal(
		conversation: string,
		run: string,
		input: ReportProposalInput,
	): Promise<ReportProposalTerms>;
	dispatchReportProposal(
		conversation: string,
		run: string,
		terms: ReportProposalTerms,
		signal: AbortSignal,
	): Promise<string>;
	prepareMcpApproval(
		conversation: string,
		run: string,
		call: McpCall,
	): Promise<Omit<McpApprovalBinding, "decision">>;
	dispatchMcpApproval(
		conversation: string,
		run: string,
		call: McpCall,
		binding: McpApprovalBinding,
		signal: AbortSignal,
	): Promise<string>;
	reportCapability(conversation: string, run: string): Promise<string>;
	openBrowser(conversation: string, request: BrowserRequest, run: string): Promise<string>;
	taskListAllowed(conversation: string, run: string): Promise<boolean>;
	readReportSkill(skill: SkillRevision): Promise<ReturnType<Skills["readReportSkill"]>>;
	reportToolScope(conversation: string, run: string): ReportToolScope | Promise<ReportToolScope>;
	continuationScheduleRun(conversation: string, run: string): Promise<string | undefined>;
	/** Writes SOUL.md over the revision `etag`, if the owner started the run. Resolves with the new etag. */
	saveSoul(
		conversation: string,
		run: string,
		text: string,
		etag: string | undefined,
	): Promise<string | undefined>;
}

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

function textOf(messages: Array<{ parts: Array<{ type: string; text?: string }> }>) {
	return messages
		.flatMap(({ parts }) => parts.flatMap((part) => (part.type === "text" ? [part.text] : [])))
		.join("\n");
}

type ChatResponse = Parameters<Think<Env>["onChatResponse"]>[0];

/** What a turn says at its end, without what it said between tool calls. */
export function finalText({ parts }: ChatResponse["message"]) {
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

/** How a conversation with the owner runs its turns. It keeps nothing but its own messages. */
export abstract class Chat extends Think<Env> {
	abstract readonly conversation: string;
	protected abstract hub(): Hub | Promise<Hub>;
	/** The text of a block, as of the last time the tools were built. */
	protected abstract block(label: keyof Blocks): string;

	// The `mcp` tool applies the owner's permissions, and keeps the cached tool list stable.
	override includeMcpTools = false;
	// Shortening old tool results rewrites the cached prefix. Compaction bounds the history instead.
	override truncationStep = Number.POSITIVE_INFINITY;
	// A repeated call must not run an outside action again after its result was lost.
	override actionLedgerPendingRetryLeaseMs = false as const;

	/** False while Think reads the blocks at startup, which must not wait for a search. */
	private hasStarted = false;
	private memory: Memory | undefined;
	private capabilitySource: string | undefined;
	private turnModels: { id: string; models: Promise<TurnModels> } | undefined;
	private toolVisibility?: { run: string; names: Array<string> };
	private readonly reportSkill = new ReportSkill({
		metadata: async (run) => (await this.inspectSubmission(run))?.metadata,
		continuation: async (run) => (await this.hub()).continuationScheduleRun(this.conversation, run),
		read: async (skill) => (await this.hub()).readReportSkill(skill),
	});
	protected readonly transcript = new Transcript(this.ctx.storage.sql);
	protected readonly taskList = new TaskList(this.ctx.storage.kv);
	private contextEpoch = 0;
	private compactionInProgress = false;
	private schedulingSource?: { run: string; text: string };

	/** Charges each model call to the turn it runs for. */
	private meter(run?: string, recordContext = false): Meter {
		const epoch = this.contextEpoch;
		return {
			admit: async (estimate) => {
				const payer = run ?? this.currentRun();
				await (await this.hub()).admitRun(payer, estimate);
			},
			settle: async (estimate, usage) => {
				const payer = run ?? this.currentRun();
				await (await this.hub()).settleRun(payer, estimate, usage);
			},
			recordInput: recordContext
				? (tokens) => {
						if (this.contextEpoch === epoch && Number.isSafeInteger(tokens) && tokens >= 0) {
							this.ctx.storage.kv.put(LAST_MODEL_INPUT, tokens);
						}
					}
				: undefined,
		};
	}

	/** The running turn. Empty for work outside a turn, such as a compaction. */
	protected currentRun() {
		return this.activeTurn?.requestId ?? "";
	}

	protected async webContext(run: string): Promise<ChatWebContext> {
		if (!/^(?:schedule|delegate|event|monitor|decision-continue):/u.test(run)) {
			return "chat";
		}
		const submission = await this.inspectSubmission(run);
		// Think records WebSocket ingress in chat metadata, even when the client picks the ID.
		if (submission?.metadata?.chat !== undefined) {
			return "chat";
		}
		if (/^(?:delegate|decision-continue):/u.test(run)) {
			const report = await (await this.hub()).continuationScheduleRun(this.conversation, run);
			const original = report && (await this.inspectSubmission(report));
			return original && original.metadata?.chat === undefined ? "report" : "chat";
		}
		if (!submission) {
			return "chat";
		}
		return run.startsWith("schedule:") ? "report" : "background";
	}

	private modelsForTurn(hub: Hub, run?: string) {
		if (run && this.turnModels?.id === run) {
			return this.turnModels.models;
		}
		const models = this.resolveModelsForRun(hub, run);
		if (run) {
			this.turnModels = { id: run, models };
		}
		return models;
	}

	private async resolveModelsForRun(hub: Hub, run?: string) {
		if (run?.startsWith("monitor:") || run?.startsWith("schedule:")) {
			const origin = (await this.inspectSubmission(run))?.metadata?.origin;
			if ((origin === "monitor" || origin === "schedule") && run.startsWith(`${origin}:`)) {
				return hub.resolveTurnModels({ id: run, origin });
			}
		}
		return hub.resolveTurnModels();
	}

	private async reportToolRefusal(run: string, name: string) {
		if (usesReportTools(run)) {
			const scope = await (await this.hub()).reportToolScope(this.conversation, run);
			if (!allowsReportTool(scope, name)) {
				return REPORT_TOOL_DENIED;
			}
		}
	}

	async reportSkillRefusal(run: string) {
		return this.reportSkill.refusal(run);
	}

	override async onStart() {
		await super.onStart();
		// Think keeps the system prompt it recorded with the conversation, so rebuild it once when
		// its blocks change.
		const shape = this.env.SECOND_BRAIN
			? "soul+memory+skills:credentials+delegation-model"
			: "soul+skills:credentials+delegation-model";
		if (this.ctx.storage.kv.get(PROMPT_SHAPE_KEY) !== shape) {
			await this.context.refreshSystemPrompt();
			this.ctx.storage.kv.put(PROMPT_SHAPE_KEY, shape);
		}
		this.hasStarted = true;
		// The Assistant and a named conversation call each other, and neither answers in onStart().
		this.ctx.waitUntil(this.askAgain().catch(() => console.error("Approvals did not resume")));
	}

	/** Asks for what still waits. A restart can come between a turn's pause and its request. */
	protected async askAgain() {
		await (await this.hub()).askForApprovals(this.conversation, await this.waiting());
	}

	protected turnModel(...options: Parameters<typeof createModel>): LanguageModel {
		return createModel(...options);
	}

	override getModel() {
		return this.turnModel(this.env, this.meter());
	}

	override getSystemPrompt() {
		return [
			"Keep documents, lists, and drafts the user wants to keep in files under /workspace.",
			"After a task of several steps that will come up again, propose a skill for it, or a change to the one you used.",
			"For a delegated task with restricted tools, pass the exact allowed names in its tools list. Use an empty list for no tools. Attach skills only on the owner's request.",
			"Set a delegated task's model ID or effort only when the owner asks for it.",
			...(this.env.SECOND_BRAIN
				? [
						"When the user corrects you or changes a preference, search your memory for the note it contradicts, remember the new version, and mark the old note deprecated.",
					]
				: []),
		].join(" ");
	}

	override configureContext(): Array<ContextConfig> {
		// Think reads every block at startup, where a failure would stop the object. So none of them
		// calls catalog() or throws.
		const brain = this.env.SECOND_BRAIN;
		const { kv } = this.ctx.storage;
		this.memory =
			brain &&
			new Memory(
				brain,
				this.env.SECOND_BRAIN_CONTEXT_WORKSPACE,
				kv,
				() => this.hasStarted && this.messages.findLast(({ role }) => role === "user"),
				async () => textOf(await this.context.project(await this.session.getHistory())),
			);
		const memory = this.memory
			? [
					...this.memory.blocks(),
					remindBlock("codemode", () => this.block("codemode")),
					remindBlock("second_brain", () => this.block("second_brain")),
				]
			: [];
		return [
			soulBlock(new Soul(this.env.SOUL), kv, async (text, etag) =>
				(await this.hub()).saveSoul(this.conversation, this.currentRun(), text, etag),
			),
			...memory,
			remindBlock("skills", () => this.block("skills")),
			remindBlock("date", () => today(this.env.OWNER_TIME_ZONE)),
		];
	}

	override configureSession(session: Session) {
		const compact = createCompactFunction({
			summarize: async (prompt) => {
				const manual = manualCompaction.getStore();
				const run = manual ? "" : this.currentRun();
				const models = await this.modelsForTurn(await this.hub(), run);
				const { selection } = models.compaction;
				const { text } = await generateText({
					model: this.turnModel(
						this.env,
						manual?.meter ?? this.meter(run),
						selection,
						"compaction",
						!!manual,
					),
					prompt,
					maxOutputTokens: 16_000,
					...modelOptions(selection),
					...(manual && { maxRetries: 0, abortSignal: manual.signal }),
				});
				const safe = blockedInstruction(text) || containsCredential(text) ? "" : text;
				if (manual && !safe.trim()) {
					manual.outcome = "failed";
				}
				return safe;
			},
		});
		return session
			.onCompaction(async (messages) => {
				const manual = manualCompaction.getStore();
				if (!manual && this.compactionInProgress) {
					return null;
				}
				this.compactionInProgress = true;
				try {
					const result = await compact(scanCompaction(messages));
					if (manual && !(await manual.current())) {
						manual.outcome = "changed";
						return null;
					}
					if (manual?.signal.aborted) {
						manual.outcome = "failed";
						return null;
					}
					return result;
				} catch (error) {
					if (!manual) {
						throw error;
					}
					if (manual.outcome === "short") {
						manual.outcome = "failed";
					}
					return null;
				} finally {
					if (!manual) {
						this.compactionInProgress = false;
					}
				}
			})
			.compactAfter(COMPACT_AFTER_TOKENS);
	}

	override getActions(): ReturnType<Think<Env>["getActions"]> {
		return {
			...bindActions({
				env: this.env,
				conversation: this.conversation,
				hub: () => this.hub(),
				actionRefusal: async (run, name) =>
					(await this.reportSkillRefusal(run)) ?? (await this.reportToolRefusal(run, name)),
			}),
			[SCHEDULE_REMINDER]: scheduleAction(
				async (input, run) => {
					const source = this.schedulingSource;
					if (!source || source.run !== run) {
						throw new Error("Only a turn started by the owner can change reminders.");
					}
					return (await this.hub()).prepareSchedule(
						this.conversation,
						run,
						input,
						exactScheduleRequest(source.text, input),
					);
				},
				async (terms, run, signal) =>
					(await this.hub()).dispatchSchedule(this.conversation, run, terms, signal),
			),
			[FILE_EDIT_ACTION]: delegatedEditAction(async (run, requestId, toolCallId) =>
				(await this.hub()).applyDelegatedEdit(this.conversation, run, requestId, toolCallId),
			),
		};
	}

	protected localTools(capabilityReports: boolean): ToolSet {
		return bindLocalTools({
			transcript: this.transcript,
			report: capabilityReports
				? async () => {
						const source = this.capabilitySource;
						if (!source || source !== this.currentRun()) {
							return "There is no direct owner message eligible for a capability report.";
						}
						return (await this.hub()).reportCapability(this.conversation, source);
					}
				: undefined,
		});
	}

	override async beforeTurn({
		system,
		tools,
		messages,
		requestId,
		continuation,
		trigger,
	}: TurnContext): Promise<TurnConfig> {
		this.toolVisibility = undefined;
		const latestInput = messages.at(-1);
		this.schedulingSource =
			requestId &&
			!continuation &&
			/^(?:messenger:telegram:|client:)/u.test(requestId) &&
			latestInput?.role === "user"
				? {
						run: requestId,
						text:
							typeof latestInput.content === "string"
								? latestInput.content
								: latestInput.content
										.flatMap((part) =>
											part.type === "text" && !part.text.startsWith(CONTEXT_REMINDER)
												? [part.text]
												: [],
										)
										.join("\n"),
					}
				: undefined;
		this.capabilitySource = continuation || trigger === "ws-chat" ? undefined : requestId;
		const hub = await this.hub();
		const editRun =
			requestId?.startsWith(FILE_EDIT_TURN) &&
			(await this.inspectSubmission(requestId))?.metadata?.origin === "delegate_edit"
				? requestId.slice(FILE_EDIT_TURN.length)
				: undefined;
		if (
			editRun ||
			(requestId?.startsWith("decision-continue:") &&
				(await hub.isFileEditContinuation(this.conversation, requestId)))
		) {
			return {
				model: editApprovalTurn(editRun),
				activeTools: editRun ? [FILE_EDIT_ACTION] : [],
				maxSteps: 1,
			};
		}
		const refusal = await hub.beginRun(this.conversation, requestId);
		if (refusal) {
			throw new Error(refusal);
		}
		// The agent must not answer as if it had no memory. Think tells the user nothing about a failed
		// turn, so this does.
		if (this.env.SECOND_BRAIN && !("codemode" in tools)) {
			await hub.tell({
				key: `memory:${requestId ?? crypto.randomUUID()}`,
				kind: "alert",
				text: "Sorry, I can't reach my memory right now. Please try again.",
			});
			throw new Error("Second Brain is unavailable");
		}
		const models = await this.modelsForTurn(hub, requestId);
		const { foreground, compaction, background } = models;
		const selection = background ?? foreground;
		const warnings = compaction.warning
			? [...foreground.warnings, compaction.warning]
			: foreground.warnings;
		if (warnings.length) {
			this.ctx.waitUntil(
				hub
					.tell({
						key: `model-settings:${this.conversation}:${requestId ?? crypto.randomUUID()}`,
						kind: "alert",
						text: warnings.join("\n"),
					})
					.catch(() => console.error("Model settings alert failed")),
			);
		}
		const scanned = scanSkillSection(system);
		const instructions = blockedInstruction(system) ? this.getSystemPrompt() : scanned;
		await this.reportSkill.begin(requestId, instructions);
		const latest = messages.at(-1);
		const wantsTaskList =
			latest?.role === "user" &&
			(typeof latest.content === "string"
				? requestsTaskList(latest.content)
				: latest.content.some((part) => part.type === "text" && requestsTaskList(part.text)));
		const deliveryOnly =
			requestId?.startsWith("delegate:") &&
			(await this.inspectSubmission(requestId))?.metadata?.origin === "delegate_files";
		const turnTools = deliveryOnly ? {} : guardWorkspaceOutputs(tools);
		const webAllowed =
			!deliveryOnly && (await hub.webToolsEnabled(await this.webContext(requestId ?? "")));
		if (
			!deliveryOnly &&
			requestId &&
			(wantsTaskList || this.taskList.hasOpenItems()) &&
			(await hub.taskListAllowed(this.conversation, requestId))
		) {
			turnTools.task_list = this.taskList.tool(async () => {
				const allowed = await hub.taskListAllowed(this.conversation, requestId);
				return (
					allowed &&
					this.currentRun() === requestId &&
					!(await this.reportToolRefusal(requestId, "task_list"))
				);
			});
		}
		const activeTools = deliveryOnly
			? []
			: [...new Set([...Object.keys(tools), ...Object.keys(turnTools)])].filter(
					(name) =>
						name !== FILE_EDIT_ACTION &&
						(name !== REPORT_PROPOSAL || this.schedulingSource !== undefined) &&
						webToolVisible(name, webAllowed),
				);
		const scope = usesReportTools(requestId)
			? await hub.reportToolScope(this.conversation, requestId)
			: null;
		const names = activeTools.filter((name) => allowsReportTool(scope, name));
		if (usesReportTools(requestId)) {
			this.toolVisibility = { run: requestId, names };
		}
		return {
			...(instructions !== system && { instructions }),
			tools: turnTools,
			activeTools: names,
			model: this.turnModel(this.env, this.meter(requestId, true), selection),
			maxOutputTokens: 16_000,
			maxSteps: MAX_STEPS,
			...modelOptions(selection),
		};
	}

	override async beforeStep({ messages }: Parameters<Think<Env>["beforeStep"]>[0]) {
		const instructions = await this.reportSkill.instructions(this.currentRun());
		const suspect = messages.some(
			(message) =>
				message.role === "assistant" &&
				Array.isArray(message.content) &&
				message.content.some(
					(part) =>
						part.type === "text" &&
						(blockedInstruction(part.text) || containsCredential(part.text)),
				),
		);
		// Model messages lose the overlay ID during conversion. Match assistant text to the stored overlay.
		const summaries = suspect
			? new Set([
					...(await this.session.getCompactions()).map(({ summary }) => summary),
					...this.messages
						.filter(isCompactionMessage)
						.flatMap((message) =>
							message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])),
						),
				])
			: undefined;
		let changed = false;
		const filtered = scanModelToolOutputs(messages, this.messages);
		messages = filtered?.messages ?? messages;
		const scanned = messages.map((message) => {
			if (message.role === "user" && Array.isArray(message.content)) {
				return {
					...message,
					content: message.content.map((part) => {
						if (
							part.type !== "text" ||
							!part.text.startsWith(CONTEXT_REMINDER) ||
							(!blockedInstruction(part.text) && scanSkillSection(part.text) === part.text) ||
							this.messages.some(
								(item) =>
									item.role === "user" &&
									item.parts.some(
										(original) => original.type === "text" && original.text === part.text,
									),
							)
						) {
							return part;
						}
						changed = true;
						return {
							...part,
							text: blockedInstruction(part.text)
								? INSTRUCTION_BLOCKED
								: scanSkillSection(part.text),
						};
					}),
				};
			}
			if (message.role === "assistant" && Array.isArray(message.content)) {
				return {
					...message,
					content: message.content.map((part) => {
						if (
							part.type === "text" &&
							summaries?.has(part.text) &&
							(blockedInstruction(part.text) || containsCredential(part.text))
						) {
							changed = true;
							return {
								...part,
								text: containsCredential(part.text) ? CREDENTIAL_BLOCKED : INSTRUCTION_BLOCKED,
							};
						}
						if (
							part.type !== "tool-call" ||
							!scansTool(part.toolName) ||
							(!blockedInstructionFields(part.input) &&
								!toolInputHasCredential(part.toolName, part.input))
						) {
							return part;
						}
						changed = true;
						return { ...part, input: {} };
					}),
				};
			}
			if (message.role !== "tool") {
				return message;
			}
			return {
				...message,
				content: message.content.map((part) => {
					if (part.type !== "tool-result" || !scansTool(part.toolName)) {
						return part;
					}
					if (!blockedInstructionFields(part.output)) {
						return part;
					}
					changed = true;
					return { ...part, output: { type: "error-text" as const, value: INSTRUCTION_BLOCKED } };
				}),
			};
		});
		const result = changed ? { messages: scanned } : filtered;
		const run = this.currentRun();
		const visibility = this.toolVisibility;
		const activeTools = visibility?.run === run ? visibility.names : undefined;
		if (activeTools) {
			const hub = await this.hub();
			const scope = await hub.reportToolScope(this.conversation, run);
			const webAllowed = await hub.webToolsEnabled(await this.webContext(run));
			return {
				...result,
				...(instructions !== undefined && { instructions }),
				activeTools: activeTools.filter(
					(name) => allowsReportTool(scope, name) && webToolVisible(name, webAllowed),
				),
			};
		}
		return instructions === undefined ? result : { ...result, instructions };
	}

	override async beforeToolCall({
		toolName,
		input,
		requestId,
		abortSignal,
	}: Parameters<Think<Env>["beforeToolCall"]>[0]) {
		if (toolName === REPORT_PROPOSAL) {
			const credential = toolInputHasCredential(toolName, input);
			if (credential || blockedInstructionFields(input)) {
				return {
					action: "substitute" as const,
					input: {},
					output: {
						error: credential ? CREDENTIAL_BLOCKED : INSTRUCTION_BLOCKED,
					},
				};
			}
			if (!this.schedulingSource || this.schedulingSource.run !== requestId) {
				return { action: "block" as const, reason: REPORT_PROPOSAL_REFUSED };
			}
			// Think stores the model's original input separately from the approval descriptor.
			return {
				action: "allow" as const,
				input: reportProposalInput.parse(input),
			};
		}
		if (toolName === SCHEDULE_REMINDER) {
			if (!this.schedulingSource || this.schedulingSource.run !== requestId) {
				return {
					action: "block" as const,
					reason: "Only a turn started by the owner can change reminders.",
				};
			}
			const parsed = reminderInput.safeParse(input);
			if (parsed.success) {
				return { action: "allow" as const, input: parsed.data };
			}
		}
		if (toolName === FILE_EDIT_ACTION) {
			const parsed = fileEditActionInput.safeParse(input);
			if (
				!parsed.success ||
				requestId !== `${FILE_EDIT_TURN}${parsed.data.run}` ||
				(await this.inspectSubmission(requestId))?.metadata?.origin !== "delegate_edit"
			) {
				return {
					action: "block" as const,
					reason: "This action requires an owner-requested edit draft.",
				};
			}
		}
		const refusal =
			requestId &&
			((await this.reportSkillRefusal(requestId)) ??
				(await this.reportToolRefusal(requestId, toolName)));
		if (refusal) {
			return { action: "block" as const, reason: refusal };
		}
		abortSignal?.throwIfAborted();
		if (toolInputHasCredential(toolName, input)) {
			return { action: "substitute" as const, input: {}, output: { error: CREDENTIAL_BLOCKED } };
		}
		if (toolName === "skills") {
			return this.reportSkill.pinRead(this.currentRun(), input);
		}
		if (toolName === "mcp_ask") {
			// Think keeps the original input in model history. Give the approval hook its own copy.
			return { action: "allow" as const, input: mcpCallSchema.parse(input) };
		}
	}

	override async afterToolCall({
		requestId,
		toolName,
	}: Parameters<Think<Env>["afterToolCall"]>[0]) {
		if (requestId) {
			await (await this.hub()).countTool(requestId, toolName);
		}
	}

	override async onChatResponse({ message, requestId, status, error, continuation }: ChatResponse) {
		const waiting = await this.waiting();
		const text = finalText(message);
		const reviewReply =
			Number(this.env.SKILL_REVIEW_TOKEN_BUDGET) > 0
				? completedSkillReviewReply({ message, status, continuation }, text)
				: undefined;
		await (
			await this.hub()
		).endTurn({
			conversation: this.conversation,
			requestId,
			status,
			error,
			text,
			waiting,
			reviewReply,
		});
		// A turn that waits for the owner goes on later, and must find its prompt unchanged.
		if (!waiting.some(({ run }) => run === requestId)) {
			await this.foldReminders();
		}
	}

	/**
	 * Drops the block changes that the messages carry, once they are long, and starts from a new
	 * system prompt. That costs the cached prefix once.
	 */
	private async foldReminders() {
		const history = await this.session.getHistory();
		const sent = await this.context.project(history);
		if (textOf(sent).length - textOf(history).length > MAX_REMINDER_CHARS) {
			// The next turn can start during the refresh, and this can run again after a restart.
			this.memory?.forgetShown();
			await this.context.refreshSystemPrompt();
			this.memory?.forgetShown();
		}
	}

	override async clearMessages() {
		const run = this.currentRun();
		this.contextEpoch++;
		await super.clearMessages();
		if (run) {
			// Think skips onChatResponse for turns discarded by a reset.
			await this.finishClearedRun(run);
		}
		this.ctx.storage.kv.delete(LAST_MODEL_INPUT);
		this.taskList.clear();
		this.memory?.forgetShown();
	}

	protected async finishClearedRun(run: string) {
		await (await this.hub()).finishClearedRun(run);
	}

	taskProgress() {
		return this.taskList.progress();
	}

	async contextUsage() {
		const retained = await this.sessions
			.session(this.session.sessionId)
			.getContextTokenEstimate(CONTEXT_ESTIMATE_MAX_STEPS);
		return {
			retained,
			lastInput: this.ctx.storage.kv.get<number>(LAST_MODEL_INPUT),
			active: this.activeTurn !== undefined,
		};
	}

	async compactConversation(target: CompactionTarget) {
		const name = this.conversation;
		if (this.compactionInProgress) {
			return `Compaction is already in progress for ${name}.`;
		}
		this.compactionInProgress = true;
		try {
			const epoch = this.contextEpoch;
			const leaf = (await this.session.getLatestLeaf())?.id;
			const hub = await this.hub();
			const session = this.harness.session();
			const idle = async () => {
				if (this.activeTurn || (await session.pending()).length) {
					return false;
				}
				for (const { descriptor } of await this.pendingApprovals()) {
					// Think can retain action decisions after reset removes their turns.
					if (await session.inspect(descriptor.requestId)) {
						return false;
					}
				}
				return !this.activeTurn;
			};
			if (!(await idle())) {
				return `Wait for replies and approvals in ${name} to finish, then send /compact again.`;
			}
			const changed = `The conversation changed during compaction of ${name}. Open it and send /compact again.`;
			let payer: string | undefined;
			const manual: ManualCompaction = {
				current: async () =>
					(await idle()) &&
					(await hub.compactionCurrent(name, target)) &&
					(await this.session.getLatestLeaf())?.id === leaf &&
					epoch === this.contextEpoch &&
					!this.activeTurn,
				signal: AbortSignal.timeout(MANUAL_COMPACTION_TIMEOUT_MS),
				outcome: "short",
				meter: {
					admit: async (estimate) => {
						if (!(await manual.current())) {
							manual.outcome = "changed";
							throw new Error("Compaction target changed");
						}
						manual.signal.throwIfAborted();
						const admission = await hub.admitCompaction(name, target, estimate, payer);
						if ("outcome" in admission) {
							manual.outcome = admission.outcome;
							throw new Error("Compaction admission refused");
						}
						payer = admission.payer;
					},
					settle: (estimate, usage) => hub.settleRun(payer ?? "", estimate, usage),
				},
			};
			const { retained: before } = await this.contextUsage();
			if (!(await manual.current())) {
				return changed;
			}
			const result = leaf && (await manualCompaction.run(manual, () => this.session.compact(leaf)));
			if (result) {
				const after = await this.contextUsage()
					.then(async ({ retained }) =>
						(await this.session.getLatestLeaf())?.id === leaf && epoch === this.contextEpoch
							? retained
							: null,
					)
					.catch(() => null);
				return `Compacted ${name}. Estimated history: ${formatEstimate(before)} to ${formatEstimate(after)} tokens.`;
			}
			switch (manual.outcome) {
				case "changed":
					return changed;
				case "budget":
					return `Compaction of ${name} stopped at the token budget. See /status.`;
				case "failed":
					return `Couldn't summarize ${name}. Check /model or send /compact again.`;
				case "short":
					return `There is no older history to compact in ${name}.`;
			}
		} catch {
			return `Couldn't compact ${name}. Send /compact again.`;
		} finally {
			this.compactionInProgress = false;
		}
	}

	/** The actions that wait for the owner. */
	private async waiting(): Promise<Array<Waiting>> {
		return (await this.pendingApprovals()).map(({ executionId, descriptor }) => {
			const call =
				descriptor.action === "mcp_ask" ? mcpCallSchema.parse(descriptor.input) : undefined;
			const binding = call ? mcpApprovalBinding.safeParse(descriptor.input).data : undefined;
			const terms =
				descriptor.action === REPORT_PROPOSAL
					? reportProposalTerms.safeParse(descriptor.input).data
					: undefined;
			const schedule =
				descriptor.action === SCHEDULE_REMINDER
					? scheduleTerms.safeParse(descriptor.input).data
					: undefined;
			return {
				executionId,
				run: descriptor.requestId,
				action: descriptor.action,
				summary: descriptor.summary,
				input: terms
					? reportProposalPreview(terms)
					: schedule
						? scheduleApprovalPreview(schedule)
						: JSON.stringify(call ?? descriptor.input, null, 2),
				scheduleApproval: terms
					? { epoch: terms.epoch, key: reportProposalKey(terms, descriptor.requestId) }
					: schedule && {
							epoch: schedule.epoch,
							key: scheduleApprovalKey(schedule, descriptor.requestId),
						},
				toolCallId: descriptor.toolCallId,
				mcp: call &&
					binding?.reuse && {
						decision: binding.decision,
						target: binding.target,
						epoch: binding.reuse.epoch,
						server: call.server,
						tool: call.tool,
					},
			};
		});
	}

	/** Starts a turn with all tools. A second call with the same ID is a no-op. */
	async startTurn(id: string, text: string, metadata?: BackgroundTurn) {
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
			{ submissionId: id, metadata },
		);
	}

	/** How many messages there are, and how many turns are queued or running. */
	async size() {
		return {
			messages: this.transcript.count(),
			turns: (await this.harness.session().pending()).length,
		};
	}

	learningText() {
		return readLearningTranscript(this.transcript, this.session.sessionId, this.env);
	}

	reviewRequest(reply: string) {
		return this.transcript.reviewRequest(this.session.sessionId, reply, SKILL_REVIEW_MAX_BYTES);
	}

	exportText() {
		return this.transcript.markdown(this.env.OWNER_TIME_ZONE);
	}

	findOwnerMessages(query: string) {
		return this.transcript.ownerSearch(this.session.sessionId, query, (text) =>
			containsOwnerCredential(text, this.env),
		);
	}

	readOwnerMessages(id: string, seq: number, at: number, page: number) {
		return this.transcript.ownerWindow(this.session.sessionId, id, seq, at, page, (text) =>
			containsOwnerCredential(text, this.env),
		);
	}
}
