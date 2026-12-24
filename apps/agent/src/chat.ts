import { Think } from "@cloudflare/think";
import type { Session, TurnConfig, TurnContext } from "@cloudflare/think";
import type { ContextConfig } from "agents/context";
import { createCompactFunction, isCompactionMessage } from "agents/sessions";
import type { SessionMessage } from "agents/sessions";
import { generateText } from "ai";
import type { JSONSchema7, ToolSet } from "ai";
import type { Waiting } from "./approvals.ts";
import type { BrowserRequest } from "./browser.ts";
import { bindActions, bindLocalTools } from "./capabilities.ts";
import {
	containsCredential,
	containsCredentialFields,
	CREDENTIAL_BLOCKED,
} from "./credential-filter.ts";
import type { Outgoing } from "./deliveries.ts";
import {
	blockedInstruction,
	blockedInstructionFields,
	INSTRUCTION_BLOCKED,
} from "./instruction-scan.ts";
import { LEARN_MAX_BYTES, learningRefusal } from "./learn.ts";
import { mcpApprovalBinding, mcpCallSchema } from "./mcp.ts";
import type { McpApprovalBinding, McpCall } from "./mcp.ts";
import { createModel } from "./model.ts";
import { modelOptions } from "./model-settings.ts";
import type { BackgroundModelRun, TurnModels } from "./model-settings.ts";
import type { Meter, ModelUsage } from "./runs.ts";
import { Memory } from "./second-brain.ts";
import { pinReportSkillRead, skillRevisionSchema } from "./skills.ts";
import type { SkillRevision, Skills } from "./skills.ts";
import { Soul, soulBlock } from "./soul.ts";
import { requestsTaskList, TaskList } from "./task-list.ts";
import { guardWorkspaceOutputs, scanModelToolOutputs } from "./tool-output.ts";
import { Transcript } from "./transcript.ts";

const COMPACT_AFTER_TOKENS = 60_000;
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
		(name === "task_list" || name === "skills" || (name === "mcp" && isSkillRead(input))) &&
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

export type BackgroundTurn = { origin: "monitor" } | { origin: "schedule"; skill?: SkillRevision };

export const REPORT_SKILL_FAILURE = "Skipped scheduled report ";

type ReportAttachment = { schedule: string; skill: SkillRevision };

/** The prompt's context blocks whose text comes from the shared tools. */
export type Blocks = Record<"codemode" | "second_brain" | "skills", string>;

export interface EndedTurn {
	conversation: string;
	requestId: string;
	status: "completed" | "error" | "aborted";
	error?: string;
	text: string;
	waiting: Array<Waiting>;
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
	name: string;
	input: unknown;
}

/** What a conversation needs from the object that owns everything the conversations share. */
export interface Hub {
	resolveTurnModels(background?: BackgroundModelRun): Promise<TurnModels>;
	/** Records the turn. Resolves with the reason if its budget is spent. */
	beginRun(conversation: string, run?: string): Promise<string | undefined>;
	admitRun(run: string, estimate: number): Promise<void>;
	settleRun(run: string, estimate: number, usage?: ModelUsage): Promise<void>;
	countTool(run: string, name: string): Promise<void>;
	/** Records the turn's end, asks for its approvals, and delivers what no message waits for. */
	endTurn(turn: EndedTurn): Promise<void>;
	/** Asks the owner about each action once. */
	askForApprovals(conversation: string, waiting: Array<Waiting>): Promise<void>;
	tell(message: Outgoing): Promise<boolean>;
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
	openBrowser(conversation: string, request: BrowserRequest): Promise<string>;
	taskListAllowed(conversation: string, run: string): Promise<boolean>;
	readReportSkill(skill: SkillRevision): Promise<ReturnType<Skills["readReportSkill"]>>;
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
	private reportSkill: (ReportAttachment & { run: string; instructions: string }) | undefined;
	private readonly transcript = new Transcript(this.ctx.storage.sql);
	private readonly taskList = new TaskList(this.ctx.storage.kv);

	/** Charges each model call to the turn it runs for. */
	private meter(run?: string): Meter {
		return {
			admit: async (estimate) => {
				const payer = run ?? this.currentRun();
				await (await this.hub()).admitRun(payer, estimate);
			},
			settle: async (estimate, usage) => {
				const payer = run ?? this.currentRun();
				await (await this.hub()).settleRun(payer, estimate, usage);
			},
		};
	}

	/** The running turn. Empty for work outside a turn, such as a compaction. */
	protected currentRun() {
		return this.activeTurn?.requestId ?? "";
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

	private async attachedReportSkill(hub: Hub, run: string): Promise<ReportAttachment | undefined> {
		const submission = run.startsWith("decision-continue:")
			? await hub.continuationScheduleRun(this.conversation, run)
			: run;
		const schedule = submission && /^schedule:([\w-]+):\d+$/u.exec(submission)?.[1];
		if (!submission || !schedule) {
			return;
		}
		const metadata = (await this.inspectSubmission(submission))?.metadata;
		if (metadata?.origin !== "schedule" || metadata.skill === undefined) {
			return;
		}
		return { schedule, skill: skillRevisionSchema.parse(metadata.skill) };
	}

	private async checkedReportSkill(attachment: ReportAttachment) {
		const checked = await (await this.hub()).readReportSkill(attachment.skill);
		if (checked.error) {
			return {
				error: `${REPORT_SKILL_FAILURE}${attachment.schedule}. ${checked.error} Reschedule the report with an active revision from /skills usage. If the old schedule is still listed, cancel it. To restore a skill, see /skills archived.`,
			};
		}
		return checked;
	}

	async reportSkillRefusal(run: string) {
		if (!run.startsWith("schedule:") && !run.startsWith("decision-continue:")) {
			return;
		}
		const attachment =
			this.reportSkill?.run === run
				? this.reportSkill
				: await this.attachedReportSkill(await this.hub(), run);
		return attachment ? (await this.checkedReportSkill(attachment)).error : undefined;
	}

	override async onStart() {
		await super.onStart();
		// Think keeps the system prompt it recorded with the conversation, so rebuild it once when
		// its blocks change.
		const shape = this.env.SECOND_BRAIN
			? "soul+memory+skills:credentials"
			: "soul+skills:credentials";
		if (this.ctx.storage.kv.get(PROMPT_SHAPE_KEY) !== shape) {
			await this.context.refreshSystemPrompt();
			this.ctx.storage.kv.put(PROMPT_SHAPE_KEY, shape);
		}
		this.hasStarted = true;
		// The Assistant and a named conversation call each other, and neither answers in onStart().
		this.ctx.waitUntil(this.askAgain().catch(() => console.error("Approvals did not resume")));
	}

	/** Asks for what still waits. A restart can come between a turn's pause and its request. */
	private async askAgain() {
		await (await this.hub()).askForApprovals(this.conversation, await this.waiting());
	}

	override getModel() {
		return createModel(this.env, this.meter());
	}

	override getSystemPrompt() {
		return [
			"Keep documents, lists, and drafts the user wants to keep in files under /workspace.",
			"After a task of several steps that will come up again, propose a skill for it, or a change to the one you used.",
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
				const run = this.currentRun();
				const models = await this.modelsForTurn(await this.hub(), run);
				const { selection } = models.compaction;
				const { text } = await generateText({
					model: createModel(this.env, this.meter(run), selection, "compaction"),
					prompt,
					maxOutputTokens: 16_000,
					...modelOptions(selection),
				});
				return blockedInstruction(text) || containsCredential(text) ? "" : text;
			},
		});
		return session
			.onCompaction((messages) => compact(scanCompaction(messages)))
			.compactAfter(COMPACT_AFTER_TOKENS);
	}

	override getActions(): ReturnType<Think<Env>["getActions"]> {
		return bindActions({
			env: this.env,
			conversation: this.conversation,
			hub: () => this.hub(),
			reportSkillRefusal: (run) => this.reportSkillRefusal(run),
		});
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
		this.capabilitySource = continuation || trigger === "ws-chat" ? undefined : requestId;
		const hub = await this.hub();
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
		const attachment = requestId && (await this.attachedReportSkill(hub, requestId));
		this.reportSkill =
			attachment && requestId ? { ...attachment, run: requestId, instructions } : undefined;
		const latest = messages.at(-1);
		const wantsTaskList =
			latest?.role === "user" &&
			(typeof latest.content === "string"
				? requestsTaskList(latest.content)
				: latest.content.some((part) => part.type === "text" && requestsTaskList(part.text)));
		const turnTools = guardWorkspaceOutputs(tools);
		if (
			requestId &&
			(wantsTaskList || this.taskList.hasOpenItems()) &&
			(await hub.taskListAllowed(this.conversation, requestId))
		) {
			turnTools.task_list = this.taskList.tool(async () => {
				const allowed = await hub.taskListAllowed(this.conversation, requestId);
				return allowed && this.currentRun() === requestId;
			});
		}
		return {
			...(instructions !== system && { instructions }),
			tools: turnTools,
			model: createModel(this.env, this.meter(), selection),
			maxOutputTokens: 16_000,
			maxSteps: MAX_STEPS,
			...modelOptions(selection),
		};
	}

	override async beforeStep({ messages }: Parameters<Think<Env>["beforeStep"]>[0]) {
		let instructions: string | undefined;
		const attachment = this.reportSkill;
		if (attachment?.run === this.currentRun()) {
			const checked = await this.checkedReportSkill(attachment);
			if (checked.error) {
				throw new Error(checked.error);
			}
			instructions = [
				attachment.instructions,
				"Use this approved local skill for the scheduled report. Apply the usual tool permissions and approval requirements.",
				JSON.stringify({ ...attachment.skill, ...checked }),
				"To read a listed reference, call skills with operation read_reference and the exact name, revision, and path above.",
			].join("\n\n");
		}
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
		return instructions === undefined ? result : { ...result, instructions };
	}

	override async beforeToolCall({
		toolName,
		input,
		requestId,
		abortSignal,
	}: Parameters<Think<Env>["beforeToolCall"]>[0]) {
		const refusal = requestId && (await this.reportSkillRefusal(requestId));
		if (refusal) {
			return { action: "block" as const, reason: refusal };
		}
		abortSignal?.throwIfAborted();
		if (toolInputHasCredential(toolName, input)) {
			return { action: "substitute" as const, input: {}, output: { error: CREDENTIAL_BLOCKED } };
		}
		if (toolName === "skills" && this.reportSkill?.run === this.currentRun()) {
			return pinReportSkillRead(input, this.reportSkill.skill);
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

	override async onChatResponse({ message, requestId, status, error }: ChatResponse) {
		const waiting = await this.waiting();
		await (
			await this.hub()
		).endTurn({
			conversation: this.conversation,
			requestId,
			status,
			error,
			text: finalText(message),
			waiting,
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
		await super.clearMessages();
		this.taskList.clear();
		this.memory?.forgetShown();
	}

	taskProgress() {
		return this.taskList.progress();
	}

	/** The actions that wait for the owner. */
	private async waiting(): Promise<Array<Waiting>> {
		return (await this.pendingApprovals()).map(({ executionId, descriptor }) => {
			const call =
				descriptor.action === "mcp_ask" ? mcpCallSchema.parse(descriptor.input) : undefined;
			const binding = call ? mcpApprovalBinding.safeParse(descriptor.input).data : undefined;
			return {
				executionId,
				run: descriptor.requestId,
				action: descriptor.action,
				summary: descriptor.summary,
				input: JSON.stringify(call ?? descriptor.input, null, 2),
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
		const text = this.transcript.learningText(
			this.session.sessionId,
			LEARN_MAX_BYTES,
			(entry) => !learningRefusal(entry, this.env),
		);
		return learningRefusal(text, this.env) ? "" : text;
	}

	exportText() {
		return this.transcript.markdown(this.env.OWNER_TIME_ZONE);
	}
}
