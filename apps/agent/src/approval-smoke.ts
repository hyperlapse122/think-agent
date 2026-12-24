import { action, Think } from "@cloudflare/think";
import type { TurnContext } from "@cloudflare/think";
import { Agent } from "agents";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { Approvals } from "./approvals.ts";
import type { ApprovalDecision } from "./approvals.ts";
import { runWorkspaceCheck } from "./delegate-check.ts";
import type { WorkspaceCheckInput } from "./delegate-check.ts";
import { delegatedEditAction, editApprovalTurn } from "./delegate-edit-action.ts";
import { FILE_EDIT_ACTION, FILE_EDIT_TURN } from "./delegate-files.ts";
import {
	CHECK_SMOKE_FACET,
	EDIT_SMOKE_FACET,
	editSmokeStages,
	exerciseDelegatedEdits,
	waitFor,
} from "./delegated-edit-smoke.ts";
import type { Outgoing } from "./deliveries.ts";
import { MCP_GRANT_SMOKE, exerciseMcpGrants } from "./mcp-grant-smoke.ts";
import { ownerPress } from "./telegram.ts";

const SESSION = "approval-smoke";
const ACTION = "count_effect";
const OWNER = 1;
const CLEANUP_SECONDS = 60;

export const approvalStages = [
	"release",
	"identity",
	"alarm",
	"reset",
	"setup",
	"submit",
	"park",
	"notice",
	"queue",
	"authorization",
	"expired",
	"approved",
	"rejected",
	"decision",
	"apply",
	"settle",
	"effects",
	"replay",
	...editSmokeStages,
	"cleanup",
] as const;
type ApprovalStage = (typeof approvalStages)[number];

type LocalModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type ModelChunk =
	Awaited<ReturnType<LocalModel["doStream"]>>["stream"] extends ReadableStream<infer Chunk>
		? Chunk
		: never;

const model: LocalModel = {
	specificationVersion: "v4",
	provider: "local",
	modelId: "approval-smoke",
	supportedUrls: {},
	async doGenerate() {
		throw new Error("The approval fixture only streams");
	},
	async doStream({ prompt, tools }) {
		const call = prompt.at(-1)?.role === "user";
		if (call && (tools?.length !== 1 || tools[0]?.name !== ACTION)) {
			throw new Error("Unexpected approval fixture tools");
		}
		return {
			stream: new ReadableStream<ModelChunk>({
				start(controller) {
					controller.enqueue({ type: "stream-start", warnings: [] });
					if (call) {
						controller.enqueue({
							type: "tool-call",
							toolCallId: crypto.randomUUID(),
							toolName: ACTION,
							input: "{}",
						});
					} else {
						controller.enqueue({ type: "text-start", id: "done" });
						controller.enqueue({ type: "text-delta", id: "done", delta: "Done." });
						controller.enqueue({ type: "text-end", id: "done" });
					}
					controller.enqueue({
						type: "finish",
						finishReason: { unified: call ? "tool-calls" : "stop", raw: undefined },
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

export class ApprovalSmokeFacet extends Think<Env> {
	private editApply?: (run: string, requestId: string, toolCallId: string) => Promise<string>;

	constructor(ctx: DurableObjectState, env: Env) {
		// The SDK constrains its environment to the generated Worker type.
		// This facet's only model and action use local code and its own storage.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Deliberately withhold all bindings from the synthetic facet.
		super(ctx, Object.freeze({}) as Env);
		this.loader = env.LOADER;
	}

	private readonly loader: Env["LOADER"];

	override getModel() {
		return model;
	}

	override beforeTurn({ requestId }: TurnContext) {
		if (this.editApply) {
			const run = requestId?.startsWith(FILE_EDIT_TURN)
				? requestId.slice(FILE_EDIT_TURN.length)
				: undefined;
			return {
				model: editApprovalTurn(run),
				activeTools: run ? [FILE_EDIT_ACTION] : [],
				maxSteps: 1,
			};
		}
		return { activeTools: [ACTION], maxSteps: 1 };
	}

	override getActions(): ReturnType<Think["getActions"]> {
		if (this.editApply) {
			return { [FILE_EDIT_ACTION]: delegatedEditAction(this.editApply) };
		}
		return {
			[ACTION]: action({
				description: "Increment the synthetic approval fixture counter.",
				inputSchema: z.strictObject({}),
				kind: "durable-pause",
				approval: true,
				execute: () => {
					const { kv } = this.ctx.storage;
					const effects = (kv.get<number>("effects") ?? 0) + 1;
					kv.put("effects", effects);
					return { effects };
				},
			}),
		};
	}

	async snapshot() {
		const idle = (await this.harness.session().pending()).length === 0;
		const waiting = (await this.pendingApprovals()).map(({ executionId, descriptor }) => ({
			executionId,
			run: descriptor.requestId,
			action: descriptor.action,
			summary: descriptor.summary,
			input: JSON.stringify(descriptor.input, null, 2),
			toolCallId: descriptor.toolCallId,
		}));
		return {
			idle,
			waiting,
			effects: this.ctx.storage.kv.get<number>("effects") ?? 0,
		};
	}

	async runDelegatedEdits(deadline: number) {
		try {
			return await exerciseDelegatedEdits(
				this.ctx.storage,
				this,
				(apply) => {
					this.editApply = apply;
				},
				async (input) => {
					const child = await this.dynamicAgents.get(ApprovalSmokeFacet, CHECK_SMOKE_FACET);
					return child.runDelegatedCheck(input, deadline);
				},
				deadline,
			);
		} finally {
			this.editApply = undefined;
		}
	}

	async runDelegatedCheck(input: WorkspaceCheckInput, deadline: number) {
		const remaining = deadline - Date.now();
		if (this.name !== CHECK_SMOKE_FACET || remaining <= 0) {
			return "unavailable" as const;
		}
		return runWorkspaceCheck(this.loader, this.ctx.storage, input, AbortSignal.timeout(remaining));
	}
}

export class ApprovalSmoke extends Agent<Env> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	private current?: Promise<boolean | ApprovalStage>;

	async run(release: string, diagnose = false) {
		if (!release || release !== this.env.RELEASE_SHA) {
			return diagnose ? "release" : false;
		}
		if (this.name !== SESSION && this.name !== MCP_GRANT_SMOKE) {
			return diagnose ? "identity" : false;
		}
		this.current ??= this.runOnce().finally(() => {
			this.current = undefined;
		});
		const result = await this.current;
		return diagnose ? result : result === true;
	}

	async clearInterruptedFixture() {
		this.current ??= this.clearFixture()
			.then(() => "cleanup" as const)
			.finally(() => {
				this.current = undefined;
			});
		await this.current;
	}

	private async clearFixture() {
		if (this.name === MCP_GRANT_SMOKE) {
			for (const [key] of Array.from(this.ctx.storage.kv.list({ prefix: "mcp:" }))) {
				this.ctx.storage.kv.delete(key);
			}
		}
		for (const name of [SESSION, EDIT_SMOKE_FACET]) {
			if (this.dynamicAgents.has(ApprovalSmokeFacet, name)) {
				await this.dynamicAgents.delete(ApprovalSmokeFacet, name);
			}
		}
		this.ctx.storage.sql.exec(
			"DROP TABLE IF EXISTS approvals; DROP TABLE IF EXISTS mcp_approval_grants",
		);
	}

	private async runOnce() {
		const progress: { stage: ApprovalStage } = { stage: "alarm" };
		try {
			const cleanup = await this.schedule(CLEANUP_SECONDS, "clearInterruptedFixture", null);
			try {
				progress.stage = "reset";
				await this.clearFixture();
				if (this.name === MCP_GRANT_SMOKE) {
					return await exerciseMcpGrants(this.ctx.storage);
				}
				const deadline = Date.now() + 12_000;
				const approval = await this.exercise(progress, deadline);
				if (approval !== true) {
					return approval;
				}
				progress.stage = "edit-setup";
				const edits = await this.dynamicAgents.get(ApprovalSmokeFacet, EDIT_SMOKE_FACET);
				return await edits.runDelegatedEdits(deadline);
			} catch {
				return progress.stage;
			} finally {
				progress.stage = "cleanup";
				await this.clearFixture();
				await this.cancelSchedule(cleanup.id);
			}
		} catch {
			return progress.stage;
		}
	}

	private async exercise(
		progress: { stage: ApprovalStage },
		deadline: number,
	): Promise<true | ApprovalStage> {
		progress.stage = "setup";
		const chat = await this.dynamicAgents.get(ApprovalSmokeFacet, SESSION);
		const decisions: Array<ApprovalDecision> = [];
		const notices: Array<Outgoing> = [];
		const approvals = new Approvals(
			this.ctx.storage,
			String(OWNER),
			async (_conversation, notice) => {
				notices.push(notice);
				return true;
			},
			async (decision) => {
				decisions.push(decision);
			},
			async (conversation) => {
				if (conversation !== SESSION) {
					throw new Error("Unexpected approval fixture conversation");
				}
				return chat;
			},
		);
		approvals.setUp();

		const press = async (data: string, sender = OWNER, type = "private") => {
			const callback = ownerPress(
				{
					callback_query: { id: "smoke", data, from: { id: sender }, message: { chat: { type } } },
				},
				String(OWNER),
			);
			return callback && approvals.press(callback.data);
		};

		let effects = 0;
		for (const expected of ["rejected", "expired", "approved"] as const) {
			progress.stage = "submit";
			await chat.submitMessages(
				[
					{
						id: expected,
						role: "user",
						parts: [{ type: "text", text: "Request a synthetic effect." }],
					},
				],
				{ submissionId: expected },
			);
			progress.stage = "park";
			const parked = await waitFor(
				() => chat.snapshot(),
				({ waiting, idle }) => waiting.length > 0 || idle,
				deadline,
			);
			if (
				parked.waiting.length !== 1 ||
				parked.waiting[0]?.action !== ACTION ||
				parked.effects !== effects
			) {
				return progress.stage;
			}
			progress.stage = "notice";
			await approvals.askFor(SESSION, parked.waiting, () => true);
			progress.stage = "queue";
			const [row, extra] = approvals.pending();
			const [notice, extraNotice] = notices.splice(0);
			const approve = `approve:${row?.id}`;
			const reject = `reject:${row?.id}`;
			const buttons = notice?.buttons?.flat().map(({ callback_data }) => callback_data);
			if (
				!row ||
				extra ||
				extraNotice ||
				notice?.kind !== "approval" ||
				buttons?.length !== 2 ||
				buttons[0] !== approve ||
				buttons[1] !== reject ||
				approvals.queue() !== `${row.id} ${ACTION}`
			) {
				return progress.stage;
			}
			progress.stage = "authorization";
			if (
				(await press(approve, OWNER + 1)) !== undefined ||
				(await press(approve, OWNER, "group")) !== undefined ||
				decisions.length !== 0 ||
				approvals.queue() !== `${row.id} ${ACTION}`
			) {
				return progress.stage;
			}

			progress.stage = expected;
			if (expected === "expired") {
				this.ctx.storage.sql.exec("UPDATE approvals SET expires = 0 WHERE id = ?", row.id);
				if ((await press(approve)) !== "Expired. Ask for it again." || decisions.length !== 0) {
					return progress.stage;
				}
				await approvals.askFor(SESSION, [], () => true);
			} else {
				const result = await press(expected === "approved" ? approve : reject);
				if (result !== (expected === "approved" ? "Approved." : "Rejected.")) {
					return progress.stage;
				}
			}

			progress.stage = "decision";
			const [decision, extraDecision] = decisions.splice(0);
			if (
				!decision ||
				extraDecision ||
				decision.execution !== parked.waiting[0].executionId ||
				decision.decision !== expected ||
				approvals.pending().length !== 0 ||
				(await chat.snapshot()).effects !== effects
			) {
				return progress.stage;
			}
			progress.stage = "apply";
			await approvals.apply(decision);
			progress.stage = "settle";
			const settled = await waitFor(
				() => chat.snapshot(),
				({ waiting, idle }) => waiting.length === 0 && idle,
				deadline,
			);
			progress.stage = "effects";
			effects += expected === "approved" ? 1 : 0;
			if (
				settled.effects !== effects ||
				(await press(approve)) !== `Already ${decision.decision}.` ||
				(await press(reject)) !== `Already ${decision.decision}.` ||
				decisions.length !== 0
			) {
				return progress.stage;
			}
			progress.stage = "replay";
			// The production scheduler can retry the same persisted decision.
			await approvals.apply(decision);
			const replayed = await chat.snapshot();
			if (replayed.effects !== effects || replayed.waiting.length !== 0 || !replayed.idle) {
				return progress.stage;
			}
		}
		return true;
	}
}
