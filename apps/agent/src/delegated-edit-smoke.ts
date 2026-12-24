import { Workspace } from "@cloudflare/computer";
import { createGitClient } from "@cloudflare/computer/git";
import { z } from "zod";
import type { ApprovalSmokeFacet } from "./approval-smoke.ts";
import { Approvals } from "./approvals.ts";
import type { ApprovalDecision } from "./approvals.ts";
import { WORKSPACE_CHECK } from "./delegate-check.ts";
import type {
	WorkspaceCheck,
	WorkspaceCheckInput,
	WorkspaceCheckOutcome,
} from "./delegate-check.ts";
import {
	applyApprovedEdit,
	applyEditDecision,
	delegatedEditOffer,
} from "./delegate-edit-approval.ts";
import {
	FILE_EDIT_ACTION,
	FILE_EDIT_REFUSED,
	FILE_EDIT_TURN,
	FILE_SELECTION_REJECTED,
	readWorkspaceFile,
	workspaceEditWrites,
} from "./delegate-files.ts";
import { DelegatedToolEvidence } from "./delegate-evidence.ts";
import { Delegations, workspaceCheckTool } from "./delegate.ts";
import type { Outgoing } from "./deliveries.ts";
import { Skills } from "./skills.ts";
import { ownerPress } from "./telegram.ts";
import { guardToolOutputs } from "./tool-output.ts";
import { UrlGrants } from "./web.ts";

export const EDIT_SMOKE_FACET = "delegated-edit-smoke";
export const CHECK_SMOKE_FACET = "delegated-check-smoke";
export const editSmokeStages = [
	"edit-setup",
	"edit-review",
	"edit-rejected",
	"edit-binding",
	"edit-revoked",
	"edit-competing",
	"edit-receipt",
	"edit-research",
	"edit-check",
	"edit-check-replay",
	"edit-check-revoked",
	"edit-report",
	"edit-replay",
] as const;
type EditStage = (typeof editSmokeStages)[number];
type ApplyEdit = (run: string, requestId: string, toolCallId: string) => Promise<string>;
const OWNER = "1";
const FILE = "/workspace/parcel.txt";
const BEFORE = '  Parcel "in transit"\r\n\tDock 3';
const AFTER = '\tParcel "received"\r\nDock 4  \n\n';
const OTHER_DRAFT = "Parcel delayed.\n";
const LATER = "Parcel placed on shelf.\n";
const researchSchema = {
	type: "object",
	properties: {
		status: { type: "string" },
		dock: { type: "integer" },
	},
	required: ["status", "dock"],
	additionalProperties: false,
};
const researchResult = z.object({
	task: z.literal("Research parcel arrival"),
	state: z.literal("completed"),
	result: z.object({ status: z.string(), dock: z.number() }),
});

function requireCheck(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Delegated edit smoke assertion failed");
	}
}

export async function waitFor<T>(
	read: () => Promise<T>,
	ready: (value: T) => boolean,
	deadline: number,
) {
	while (Date.now() < deadline) {
		const value = await read();
		if (ready(value)) {
			return value;
		}
		await scheduler.wait(25);
	}
	throw new Error("Approval smoke timed out");
}

export async function exerciseDelegatedEdits(
	storage: DurableObjectStorage,
	chat: Pick<
		ApprovalSmokeFacet,
		"submitMessages" | "snapshot" | "approveExecution" | "rejectExecution"
	>,
	installApply: (apply: ApplyEdit) => void,
	runCheck: (input: WorkspaceCheckInput) => Promise<WorkspaceCheckOutcome>,
	deadline: number,
): Promise<true | EditStage> {
	let stage: EditStage = "edit-setup";
	try {
		const conversation = EDIT_SMOKE_FACET;
		const workspace = new Workspace({
			storage,
			git: createGitClient(),
			defaultGitIdentity: { name: "Approval smoke", email: "smoke@example.invalid" },
		});
		const fs = workspace.provider();
		fs.mkdirSync("/workspace", { recursive: true });
		fs.writeFileSync(FILE, BEFORE, { mode: 0o640 });
		const read = () => readWorkspaceFile(workspace, {}, FILE, true);
		const original = read();
		requireCheck(original?.text === BEFORE && (original.mode & 0o777) === 0o640);

		const notices = new Map<string, Outgoing>();
		const decisions: Array<ApprovalDecision> = [];
		const results = new Map<string, string>();
		let activeConversation = conversation;
		let previewDelivered = false;
		const approvals = new Approvals(
			storage,
			OWNER,
			async (name, notice) => {
				requireCheck(name === conversation);
				notices.set(notice.key, notice);
				return true;
			},
			async (decision) => {
				decisions.push(decision);
			},
			async (name) => {
				requireCheck(name === conversation);
				return chat;
			},
			() => activeConversation,
			(key) => previewDelivered && notices.has(key),
		);
		const launches: Array<string> = [];
		const combined = new Map<string, string>();
		const evidence = (run: string) => new DelegatedToolEvidence(storage.kv, `tool-evidence:${run}`);
		const grants = new UrlGrants(storage.sql);
		grants.setUp();
		approvals.setUp();
		const delegations = new Delegations(storage.sql, {
			grants,
			skills: new Skills(storage.kv),
			availableTools: async () => [],
			prepare: async () => {},
			ownerAllowed: (name, run) =>
				name === conversation && approvals.turnAccess(name, run) === "owner",
			continuationEpoch: (name) => approvals.mcpEpoch(name),
			readFile: (path, forEdit, forCheck) =>
				readWorkspaceFile(workspace, {}, path, forEdit, forCheck),
			fileTransaction: (write) => storage.transactionSync(write),
			fileEdits: {
				...workspaceEditWrites(storage, () => workspace, {}),
				review: async () => {},
			},
			selectModel: async () => ({ primary: "synthetic", warnings: [] }),
			selectTaskModel: async () => undefined,
			start: async (run) => {
				launches.push(run);
				evidence(run).reset();
				return {};
			},
			cancel: async () => {
				throw new Error("Unexpected synthetic cancellation");
			},
			finish: () => {},
			evidence: async (run) => evidence(run).read(),
			combine: async (name, work, prompt) => {
				requireCheck(name === conversation);
				combined.set(work, prompt);
			},
		});
		delegations.setUp();
		const apply = (run: string, request: string, call: string, name = conversation) =>
			applyApprovedEdit(approvals, delegations, name, run, request, call);
		installApply(async (run, request, call) => {
			const result = apply(run, request, call) ?? FILE_EDIT_REFUSED;
			results.set(run, result);
			return result;
		});

		const offer = async (label: string, replacement: string) => {
			const count = launches.length;
			const reply = await delegations.startWithFiles(
				conversation,
				label,
				JSON.stringify({
					goal: "Update the synthetic parcel record",
					tasks: [{ task: label, workspaceFiles: [FILE], editFile: FILE }],
				}),
			);
			const run = launches[count];
			requireCheck(run && launches.length === count + 1);
			const [task] = delegations.status(conversation).filter(({ task }) => task === label);
			requireCheck(task?.state === "running" && reply === `Queued delegated work ${task.id}.`);
			await delegations.finished(run, true, JSON.stringify({ replacement }));
			const request = `${FILE_EDIT_TURN}${run}`;
			await chat.submitMessages(
				[
					{
						id: request,
						role: "user",
						parts: [{ type: "text", text: "Review a synthetic edit." }],
					},
				],
				{ submissionId: request },
			);
			const parked = await waitFor(
				() => chat.snapshot(),
				({ waiting }) => waiting.some((entry) => entry.run === request),
				deadline,
			);
			const entry = parked.waiting.find((item) => item.run === request);
			requireCheck(entry?.action === FILE_EDIT_ACTION && entry.toolCallId);
			const { offer } = delegatedEditOffer(delegations, conversation, entry);
			requireCheck(
				offer?.fileEdit && offer.fileEdit.run === run && offer.fileEdit.call === entry.toolCallId,
			);
			await approvals.askFor(conversation, [offer], () => false);
			const row = approvals.pending().find(({ execution }) => execution === entry.executionId);
			requireCheck(row);
			const notice = notices.get(`approval:${row.id}`);
			const approve = `approve:${row.id}`;
			const reject = `reject:${row.id}`;
			const buttons = notice?.buttons?.flat().map(({ callback_data }) => callback_data);
			const preview = [
				`Work ${task.id}, task 1`,
				`File ${JSON.stringify(FILE)}`,
				"Read each section as consecutive JSON strings joined with no separator.",
				"Current text",
				JSON.stringify(BEFORE),
				"Proposed text",
				JSON.stringify(replacement),
			].join("\n");
			requireCheck(
				notice?.kind === "approval" &&
					notice.text.split("\n\n")[1] === preview &&
					buttons?.length === 2 &&
					buttons[0] === approve &&
					buttons[1] === reject,
			);
			return {
				run,
				request,
				call: entry.toolCallId,
				work: task.id,
				execution: row.execution,
				approve,
				reject,
			};
		};
		const press = async (data: string) => {
			const callback = ownerPress(
				{
					callback_query: {
						id: "smoke",
						data,
						from: { id: Number(OWNER) },
						message: { chat: { type: "private" } },
					},
				},
				OWNER,
			);
			requireCheck(callback);
			return approvals.press(callback.data);
		};
		const decide = async (
			draft: Awaited<ReturnType<typeof offer>>,
			decision: "approved" | "rejected",
		) => {
			const answer = await press(decision === "approved" ? draft.approve : draft.reject);
			requireCheck(answer === (decision === "approved" ? "Approved." : "Rejected."));
			const [record, extra] = decisions.splice(0);
			requireCheck(
				record?.decision === decision &&
					record.execution === draft.execution &&
					record.conversation === conversation &&
					!extra,
			);
			return record;
		};
		const dispatch = async (decision: ApprovalDecision) => {
			await applyEditDecision(approvals, delegations, decision);
			await waitFor(
				() => chat.snapshot(),
				({ waiting }) => waiting.every(({ executionId }) => executionId !== decision.execution),
				deadline,
			);
		};
		const receipt = (run: string) =>
			delegations.recentEditOutcomes().filter((outcome) => outcome.run === run);
		const queueCheck = async (task: string, check: WorkspaceCheck) => {
			const request = JSON.stringify({
				goal: "Verify the approved parcel record",
				tasks: [{ task, workspaceFiles: [FILE], check }],
			});
			const count = launches.length;
			const reply = await delegations.startWithFiles(conversation, task, request);
			const run = launches[count];
			const [row] = delegations.status(conversation).filter((entry) => entry.task === task);
			requireCheck(run && launches.length === count + 1 && row?.state === "running");
			requireCheck(reply === `Queued delegated work ${row.id}.`);
			const scope = delegations.toolScope(run);
			requireCheck(scope?.length === 1 && scope[0] === WORKSPACE_CHECK);
			return { run, work: row.id, task, check, request, reply };
		};

		stage = "edit-review";
		const denied = await offer("Reject the edit", AFTER);
		requireCheck(read()?.revision === original.revision && !receipt(denied.run).length);
		requireCheck(
			(await press(denied.approve)) ===
				"The file review has not been delivered. Check /deliveries.",
		);
		previewDelivered = true;
		activeConversation = "other-smoke-conversation";
		requireCheck(
			(await press(denied.approve)) === `Open ${conversation} to decide this file edit.`,
		);
		activeConversation = conversation;
		requireCheck(
			decisions.length === 0 && apply(denied.run, denied.request, denied.call) === undefined,
		);

		stage = "edit-rejected";
		const rejected = await decide(denied, "rejected");
		await dispatch(rejected);
		requireCheck(
			(await press(denied.approve)) === "Already rejected." &&
				apply(denied.run, denied.request, denied.call) === undefined &&
				delegations.editPreview(conversation, denied.run) === undefined &&
				!results.has(denied.run) &&
				receipt(denied.run).length === 0 &&
				read()?.revision === original.revision,
		);

		stage = "edit-binding";
		const altered = await offer("Change the draft after review", AFTER);
		const authorized = await decide(altered, "approved");
		requireCheck(
			apply(altered.run, altered.request, altered.call, activeConversation + "-other") ===
				undefined &&
				apply(altered.run, altered.request, altered.call + "-other") === undefined &&
				apply(altered.run, altered.request + "-other", altered.call) === undefined &&
				read()?.revision === original.revision &&
				receipt(altered.run).length === 0,
		);
		storage.sql.exec(
			"UPDATE delegations SET edit_draft = ? WHERE run = ?",
			OTHER_DRAFT,
			altered.run,
		);
		await dispatch(authorized);
		requireCheck(
			results.get(altered.run) === FILE_EDIT_REFUSED && read()?.revision === original.revision,
		);

		stage = "edit-revoked";
		const revoked = await offer("Revoke access before dispatch", AFTER);
		const revokedDecision = await decide(revoked, "approved");
		requireCheck(
			delegations.revokeFiles(conversation, revoked.work) ===
				"Workspace file access revoked for that work and its follow-ups.",
		);
		await dispatch(revokedDecision);
		requireCheck(
			results.get(revoked.run) === FILE_EDIT_REFUSED && read()?.revision === original.revision,
		);

		stage = "edit-research";
		const researchCount = launches.length;
		const research = await delegations.start(
			"Find the parcel's arrival status",
			[
				{
					task: "Research parcel arrival",
					tools: [],
					resultSchema: JSON.stringify(researchSchema),
				},
			],
			{ conversation, run: () => "smoke-research" },
			undefined,
		);
		const researchRun = launches[researchCount];
		requireCheck("id" in research && research.id && researchRun);
		requireCheck(launches.length === researchCount + 1);
		await delegations.finished(researchRun, true, '{"status":"received","dock":4}');
		const researchSummary = combined.get(research.id)?.split("\n\n").at(-1);
		requireCheck(researchSummary);
		const [{ result }] = z.tuple([researchResult]).parse(JSON.parse(researchSummary));
		const replacement = `\tParcel "${result.status}"\r\nDock ${result.dock}  \n\n`;
		requireCheck(replacement === AFTER);

		stage = "edit-competing";
		const winner = await offer("Receive the parcel", replacement);
		const stale = await offer("Delay the parcel", OTHER_DRAFT);
		const oldCheck = await queueCheck("Check the original revision", "final-newline");
		const first = await decide(winner, "approved");
		const second = await decide(stale, "approved");
		requireCheck(
			read()?.revision === original.revision &&
				!receipt(winner.run).length &&
				!receipt(stale.run).length,
		);
		stage = "edit-receipt";
		await dispatch(first);
		const committed = read();
		requireCheck(
			committed?.text === AFTER &&
				committed.mode === original.mode &&
				committed.revision !== original.revision,
		);

		const changed = `Changed workspace file ${FILE} (work ${winner.work}, task 1).`;
		const [saved, duplicate] = receipt(winner.run);
		requireCheck(
			saved?.conversation === conversation &&
				saved.text === changed &&
				!duplicate &&
				results.get(winner.run) === changed,
		);

		stage = "edit-competing";
		await dispatch(second);
		requireCheck(
			results.get(stale.run) === FILE_EDIT_REFUSED &&
				read()?.revision === committed.revision &&
				receipt(stale.run)[0]?.text === FILE_EDIT_REFUSED,
		);

		stage = "edit-check";
		requireCheck(delegations.claimCheck(oldCheck.run) === undefined);
		await delegations.finished(oldCheck.run, true, "The old revision passed.");
		requireCheck(
			delegations.status(conversation, oldCheck.work)[0]?.result === FILE_SELECTION_REJECTED,
		);
		const checks = [
			{ task: "Check the final newline", check: "final-newline", expected: "passed" },
			{ task: "Check JSON", check: "json", expected: "failed" },
		] as const;
		for (const { task, check, expected } of checks) {
			stage = "edit-check";
			const { run, work, request, reply } = await queueCheck(task, check);
			const tool = workspaceCheckTool({
				claim: () => delegations.claimCheck(run),
				run: (input) => {
					requireCheck(
						read()?.revision === committed.revision &&
							input.check === check &&
							input.files.length === 1 &&
							input.files[0] === committed.text,
					);
					return runCheck(input);
				},
				finish: (outcome) => delegations.finishCheck(run, outcome),
			});
			const guarded = guardToolOutputs({ [WORKSPACE_CHECK]: tool }, evidence(run).record);
			const input: unknown = {};
			const output: unknown = await guarded[WORKSPACE_CHECK]?.execute?.(input, {
				toolCallId: run,
				messages: [],
				context: {},
			});
			requireCheck(JSON.stringify(output) === JSON.stringify({ status: expected }));

			stage = "edit-check-replay";
			const count = launches.length;
			requireCheck(
				(await delegations.startWithFiles(conversation, task, request)) === reply &&
					launches.length === count &&
					delegations.claimCheck(run) === undefined,
			);
			await delegations.finished(run, true, "The model claims the check passed.");

			stage = "edit-report";
			const report = delegations.ownerReport(conversation, work);
			const state = expected === "passed" ? "completed" : "failed";
			requireCheck(
				report ===
					`Work ${work}, task 1 (${state})\nCheck ${check}: ${expected}.\nworkspace_check succeeded` &&
					combined
						.get(work)
						?.includes(JSON.stringify([{ task, state, result: `Check ${check}: ${expected}.` }])),
			);
		}
		stage = "edit-report";
		const editReport = delegations.ownerReport(conversation, winner.work);
		requireCheck(
			editReport.includes(changed) &&
				!editReport.includes("Check ") &&
				read()?.revision === committed.revision,
		);

		stage = "edit-check-revoked";
		const blocked = await queueCheck("Revoke the check before execution", "final-newline");
		requireCheck(
			delegations.revokeFiles(conversation, blocked.work) ===
				"Workspace file access revoked for that work and its follow-ups." &&
				delegations.claimCheck(blocked.run) === undefined &&
				!delegations.finishCheck(blocked.run, "passed"),
		);
		await delegations.finished(blocked.run, true, "The revoked check passed.");
		requireCheck(
			delegations.status(conversation, blocked.work)[0]?.result === FILE_SELECTION_REJECTED,
		);

		stage = "edit-replay";
		fs.writeFileSync(FILE, LATER, { mode: 0o640 });
		const later = read();
		requireCheck(later?.text === LATER);
		requireCheck((await press(winner.approve)) === "Already approved." && decisions.length === 0);
		await dispatch(first);
		requireCheck(
			apply(winner.run, winner.request, winner.call) === changed &&
				receipt(winner.run).length === 1 &&
				receipt(winner.run)[0]?.text === changed &&
				read()?.revision === later.revision,
		);
		return true;
	} catch {
		return stage;
	}
}
