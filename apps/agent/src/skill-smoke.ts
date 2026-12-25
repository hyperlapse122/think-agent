import { Workspace } from "@cloudflare/computer";
import { createGitClient } from "@cloudflare/computer/git";
import { asSchema } from "ai";
import { DurableObject } from "cloudflare:workers";
import { Approvals } from "./approvals.ts";
import { FILE_SELECTION_REJECTED, WORKSPACE_READ, readWorkspaceFile } from "./delegate-files.ts";
import { DelegatedSkill, Delegations, SKILL_REJECTED } from "./delegate.ts";
import type { ToolEvidence } from "./delegate-evidence.ts";
import type { DelegateInput } from "./delegate.ts";
import type { TurnAccess } from "./dispatch-policy.ts";
import { exerciseSavedReport } from "./job-smoke.ts";
import type { ModelSelection } from "./model-settings.ts";
import { dispatchReminder, ReminderState, reminderTools, scheduleReminder } from "./reminders.ts";
import type { ScheduledReport } from "./reminders.ts";
import { ReportSkill } from "./report-skill.ts";
import {
	exerciseLearningSources,
	exerciseRepositoryRefresh,
	manifest,
} from "./skill-learning-smoke.ts";
import { exerciseCompletedTaskReview } from "./skill-review-smoke.ts";
import { Skills } from "./skills.ts";
import { exerciseTextAttachment } from "./text-attachment-smoke.ts";
import type { SkillRevision } from "./skills.ts";
import { UrlGrants } from "./web.ts";

const CLEANUP_DELAY_MS = 60_000;
const ATTACHMENT_URL = "https://attachment.invalid/packing";
const draft = {
	name: "release-fixture",
	description: "Check the synthetic parcel packing list.",
	body: "Count the parcels.",
	reason: "Verify the shipped skill workflow.",
	references: [
		{ path: "references/packing/count.md", content: "Count each parcel once. Mark each parcel." },
		{ path: "references/labels.txt", content: "Count each parcel once. Keep the labels." },
	],
};
const [original, other] = draft.references;
const replacement = { ...original, content: "Count each parcel twice." };
function requireCheck(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Skills smoke assertion failed");
	}
}

async function exerciseSkills(host: SkillSmoke, storage: DurableObjectStorage) {
	const skills = new Skills(storage.kv);
	const { inputSchema, execute } = skills.tool();
	const { validate } = asSchema(inputSchema);
	requireCheck(validate);
	const invoke = async (request: unknown) => {
		const input = await validate({ request });
		requireCheck(input.success);
		return execute(input.value, { toolCallId: "skills-smoke", messages: [], context: {} });
	};
	const propose = async (request: unknown) => {
		const result = await invoke(request);
		requireCheck(
			"pending" in result && result.pending && result.review === `/skills review ${result.pending}`,
		);
		return result.pending;
	};
	const replace = (proposal: typeof draft) => propose({ ...proposal, operation: "propose" });
	const approve = (revision: string) =>
		requireCheck(
			skills.ownerCommand(`/skills approve ${revision}`) ===
				`Activated ${draft.name} as revision ${revision}.`,
		);
	const read = { operation: "read", name: draft.name };
	const reference = (revision: string, path = original.path) => ({
		operation: "read_reference",
		name: draft.name,
		revision,
		path,
	});
	const expectError = async (request: unknown, error: string) => {
		const result = await invoke(request);
		requireCheck("error" in result && result.error === error);
	};
	const expectReference = async (name: string, revision: string, expected: typeof original) => {
		const result = await invoke({ ...reference(revision, expected.path), name });
		requireCheck(
			"content" in result &&
				result.content === expected.content &&
				result.path === expected.path &&
				result.revision === revision &&
				Object.keys(result).length === 3,
		);
	};
	let uses = 0;
	const expectUsage = (pinned: boolean) => {
		const [usage, extra] = skills.usageMenu();
		requireCheck(
			usage?.name === draft.name &&
				!extra &&
				usage.useCount === uses &&
				(uses === 0 ? usage.lastUsedAt === undefined : typeof usage.lastUsedAt === "number") &&
				usage.pinned === pinned &&
				!usage.stale,
		);
	};
	const expectProcedure = async (revision: string, expected: typeof draft) => {
		const result = await invoke({ ...read, name: expected.name });
		const paths = expected.references.map(({ path }) => path);
		requireCheck(
			"procedure" in result &&
				result.procedure === expected.body &&
				result.revision === revision &&
				JSON.stringify(result.references) === JSON.stringify(paths.length ? paths : undefined) &&
				Object.keys(result).length === (paths.length ? 3 : 2),
		);
		uses += 1;
	};
	const expectPackage = async (revision: string, expected: typeof draft) => {
		await expectProcedure(revision, expected);
		for (const file of expected.references) {
			await expectReference(expected.name, revision, file);
		}
	};
	const expectReview = (id: string, expected: typeof draft, details: Array<string> = []) => {
		const review = [
			`Proposal ${id}`,
			expected.name,
			expected.description,
			expected.reason,
			...details,
			expected.body,
			...expected.references.flatMap(({ path, content }) => [path, content]),
			`/skills approve ${id}`,
			`/skills reject ${id}`,
		].join("\n\n");
		requireCheck(skills.ownerCommand(`/skills review ${id}`) === review);
		return review;
	};
	const expectStaleApproval = (id: string) =>
		requireCheck(
			skills.ownerCommand(`/skills approve ${id}`) ===
				"The skill changed since this proposal. Reject it and request a new proposal.",
		);
	const stale = "The skill revision is no longer active. Read the skill again.";
	const undo = async (revision: string, ...previous: Array<string>) => {
		const result = skills.ownerCommand(`/skills undo ${revision}`);
		const [active, extra] = skills.menu().active;
		requireCheck(active && !extra && active.id !== revision && !previous.includes(active.id));
		requireCheck(result === `Restored ${draft.name} as revision ${active.id}.`);
		await expectPackage(active.id, draft);
		await expectError(reference(revision), stale);
		return active.id;
	};

	const first = await replace(draft);
	const inactive = "No active skill by that name.";
	await expectError(read, inactive);
	await expectError(reference(first), inactive);
	requireCheck(skills.catalog() === "");
	expectReview(first, draft);
	approve(first);
	expectUsage(false);
	await expectPackage(first, draft);
	expectUsage(false);
	requireCheck(skills.ownerCommand(`/skills pin ${first}`) === `Pinned ${draft.name}.`);
	expectUsage(true);
	await expectError(
		reference(first, "references/missing.md"),
		"No reference by that path in this skill.",
	);

	for (const path of [
		"references/../count.md",
		"references/%2e%2e/count.md",
		"/references/count.md",
	]) {
		requireCheck((await validate({ request: reference(first, path) })).success === false);
		requireCheck(
			(
				await validate({
					request: { ...draft, operation: "propose", references: [{ ...original, path }] },
				})
			).success === false,
		);
	}

	const patch = {
		operation: "patch",
		name: draft.name,
		revision: first,
		path: original.path,
		match: "once",
		replacement: "twice",
		reason: "Verify that a targeted edit preserves the rest of the package.",
	};
	await expectError(
		{ ...patch, match: "each parcel" },
		"The match must occur exactly once in the target.",
	);
	requireCheck(skills.menu().pending.length === 0);
	const edited = await propose(patch);
	const competingEdit = await propose({ ...patch, replacement: "three times" });
	const editedPackage = {
		...draft,
		reason: patch.reason,
		references: [{ ...original, content: "Count each parcel twice. Mark each parcel." }, other],
	};
	expectReview(edited, editedPackage, [`Edit target: ${original.path}`]);
	await expectPackage(first, draft);
	await expectError(reference(edited), stale);
	approve(edited);
	await expectError(patch, stale);
	expectStaleApproval(competingEdit);
	requireCheck(skills.ownerCommand("/skills pending") === `${draft.name} ${competingEdit}`);
	await expectError(reference(first), stale);
	await expectPackage(edited, editedPackage);
	const restored = await undo(edited, first);
	await expectError(reference(first), stale);

	const next = { ...draft, body: "Recount the parcels.", references: [replacement] };
	const second = await replace(next);
	const staleProposal = await replace(draft);
	await expectPackage(restored, draft);
	approve(second);
	await expectError(reference(restored), stale);
	expectStaleApproval(staleProposal);
	await expectPackage(second, next);

	const beforeArchive = await undo(second, first, edited, restored);
	await expectError(reference(first), stale);
	requireCheck(
		skills.ownerCommand(`/skills archive ${beforeArchive}`).startsWith(`Archived ${draft.name}.`),
	);
	const [archived, extra] = skills.menu().archived;
	requireCheck(archived && !extra && archived.id !== beforeArchive);
	requireCheck(skills.ownerCommand("/skills archived") === `${draft.name} ${archived.id}`);
	requireCheck(skills.catalog() === "");
	requireCheck(skills.usageMenu().length === 0);
	requireCheck(skills.ownerCommand(`/skills unpin ${archived.id}`).includes("active revision"));
	requireCheck(JSON.stringify(await invoke({ operation: "list" })) === "[]");
	await expectError(read, inactive);
	await expectError(reference(beforeArchive), inactive);
	await expectError(
		{ ...draft, operation: "propose" },
		"That skill name is archived. Restore it from /skills archived before editing.",
	);
	requireCheck(
		skills.ownerCommand(`/skills approve ${staleProposal}`) ===
			"That proposal is no longer pending.",
	);
	requireCheck(
		skills.ownerCommand(`/skills undo ${beforeArchive}`) ===
			"Use the active revision ID to undo that skill.",
	);

	const restoredReply = skills.ownerCommand(`/skills restore ${archived.id}`);
	const [active] = skills.menu().active;
	requireCheck(active && ![beforeArchive, archived.id].includes(active.id));
	requireCheck(restoredReply === `Restored ${draft.name} as revision ${active.id}.`);
	requireCheck(skills.ownerCommand("/skills archived") === "No archived skills.");
	expectUsage(true);
	requireCheck(skills.ownerCommand(`/skills unpin ${beforeArchive}`).includes("active revision"));
	requireCheck(skills.ownerCommand(`/skills unpin ${active.id}`) === `Unpinned ${draft.name}.`);
	await expectPackage(active.id, draft);
	await expectError({ ...read, revision: beforeArchive }, stale);
	await expectError(reference(beforeArchive), stale);
	await expectError({ ...patch, revision: beforeArchive }, stale);
	expectUsage(false);

	const command = (action: string) => skills.ownerCommand(`/skills ${action}`);
	const expectHidden = async (name: string, revision: string) => {
		await expectError({ ...read, name }, inactive);
		await expectError({ ...reference(revision), name }, inactive);
		const listed = await invoke({ operation: "list" });
		requireCheck(Array.isArray(listed) && listed.every((skill) => skill.name !== name));
		requireCheck(!skills.catalog().includes(`- ${name}:`));
	};
	const imported = await exerciseLearningSources(host, storage);
	await expectPackage(imported, manifest);

	const combined = {
		name: "release-dispatch",
		description: draft.description,
		body: `## ${draft.name}\n\n${draft.body}\n\n## ${manifest.name}\n\n${manifest.body}`,
		reason: `Consolidate ${draft.name} and ${manifest.name}.`,
		references: draft.references,
	};
	const pair = `${active.id} ${imported}`;
	requireCheck(
		command("overlaps") ===
			`Potential overlaps. Replace NEW_NAME with the name of the combined skill.\n\n${draft.name} + ${manifest.name}\n/skills consolidate ${pair} NEW_NAME`,
	);
	const consolidate = `consolidate ${pair} ${combined.name}`;
	const proposal = command(consolidate);
	const [merge, extraMerge] = skills.menu().pending;
	requireCheck(merge?.name === combined.name && !extraMerge);
	requireCheck(proposal === `Consolidation proposed. Use /skills review ${merge.id}.`);
	expectReview(merge.id, combined, [
		"Approval activates the combined skill and archives these two originals. Undo restores both originals.",
		`${draft.name} ${active.id}`,
		`${manifest.name} ${imported}`,
	]);
	await expectHidden(combined.name, merge.id);
	await expectPackage(active.id, draft);
	await expectPackage(imported, manifest);
	requireCheck(command("archived") === "No archived skills.");

	requireCheck(command(`pin ${imported}`) === `Pinned ${manifest.name}.`);
	requireCheck(
		command(`approve ${merge.id}`) ===
			`A source skill is pinned. Choose two unpinned skills. Use /skills reject ${merge.id}.`,
	);
	await expectHidden(combined.name, merge.id);
	requireCheck(command("archived") === "No archived skills.");
	requireCheck(command(`unpin ${imported}`) === `Unpinned ${manifest.name}.`);
	requireCheck(
		command(`approve ${merge.id}`) ===
			`Activated ${combined.name} and archived ${draft.name} and ${manifest.name}. Use /skills undo ${merge.id} to restore both originals.`,
	);
	requireCheck(command("pending") === "No pending proposals.");
	const [archivedDraft, archivedManifest, extraArchived] = skills.menu().archived;
	requireCheck(
		archivedDraft?.name === draft.name &&
			archivedManifest?.name === manifest.name &&
			!extraArchived,
	);
	requireCheck(
		command("archived") ===
			`${draft.name} ${archivedDraft.id}\n${manifest.name} ${archivedManifest.id}`,
	);
	await expectHidden(draft.name, active.id);
	await expectHidden(manifest.name, imported);
	await expectPackage(merge.id, combined);

	requireCheck(
		command(`undo ${merge.id}`) ===
			`Restored ${draft.name} and ${manifest.name}. Deactivated ${combined.name}.`,
	);
	requireCheck(command("archived") === "No archived skills.");
	await expectHidden(combined.name, merge.id);
	const restoredSkills = skills.menu().active;
	const previousIds = new Set([
		first,
		edited,
		restored,
		second,
		beforeArchive,
		archived.id,
		active.id,
		imported,
		merge.id,
		archivedDraft.id,
		archivedManifest.id,
	]);
	requireCheck(
		restoredSkills.length === 2 && new Set(restoredSkills.map(({ id }) => id)).size === 2,
	);
	for (const [expected, previous, archive] of [
		[draft, active.id, archivedDraft.id],
		[manifest, imported, archivedManifest.id],
	] as const) {
		const revision = restoredSkills.find(({ name }) => name === expected.name)?.id;
		requireCheck(revision && !previousIds.has(revision));
		await expectPackage(revision, expected);
		for (const id of [previous, archive]) {
			await expectError({ ...read, name: expected.name, revision: id }, stale);
			await expectError({ ...reference(id), name: expected.name }, stale);
		}
	}
	requireCheck(
		command(`consolidate ${pair} release-stale`) ===
			"Use two active revision IDs from /skills overlaps or /skills usage.",
	);
	const attached = await replace({ ...draft, body: `${draft.body} See ${ATTACHMENT_URL}` });
	approve(attached);
	await exerciseBindings(storage, skills, { name: draft.name, revision: attached }, async () => {
		const edited = await replace({ ...draft, body: "Record the parcel total." });
		approve(edited);
		return edited;
	});

	await exerciseCompletedTaskReview(host, storage);
	await exerciseRepositoryRefresh(storage);
	return true;
}

const CONVERSATION = "skill-smoke-fixture";
const OWNER = "client:skill-smoke";
const BACKGROUND = "schedule:skill-smoke:0";
const toolsContext = { toolCallId: "skills-smoke", messages: [], context: {} };

function unsupported(): never {
	throw new Error("Unexpected Skills smoke boundary");
}

async function expectRejection<T>(operation: () => T, reason: string) {
	try {
		await operation();
	} catch (error) {
		requireCheck(error instanceof Error && error.message.includes(reason));
		return;
	}
	throw new Error("Skills smoke expected a refusal");
}

function scheduledBinding(storage: DurableObjectStorage, skills: Skills, approvals: Approvals) {
	const metadata = new Map<string, ScheduledReport>();
	let occurrenceTime = Date.now();
	const report = new ReportSkill({
		metadata: async (run) => metadata.get(run),
		continuation: unsupported,
		read: async (binding) => skills.readReportSkill(binding),
	});
	const recurring = new ReminderState(storage, "UTC");
	recurring.setUp();
	let caller: TurnAccess = approvals.turnAccess(CONVERSATION, OWNER);
	const scheduler = {
		add: unsupported,
		list: unsupported,
		get: unsupported,
		cancel: unsupported,
		reschedule: async () => {},
	};
	const tools = reminderTools(scheduler, recurring, () => caller);
	const input = { when: "every day at 08:00", text: "Check parcels", mode: "report" as const };
	return {
		async schedule(skill: SkillRevision) {
			const scheduled = await scheduleReminder(
				scheduler,
				recurring,
				CONVERSATION,
				skills,
				{ ...input, skill },
				() => {},
			);
			requireCheck("id" in scheduled && scheduled.id && "skill" in scheduled);
			requireCheck(
				scheduled.skill?.name === skill.name && scheduled.skill.revision === skill.revision,
			);
			return scheduled.id;
		},
		async fire(id: string) {
			const task = recurring.schedules(async (id, reminder, at) => {
				await dispatchReminder(id, reminder, at, {
					report: async (conversation, run, text, submitted) => {
						requireCheck(conversation === CONVERSATION);
						requireCheck(text === "A scheduled report is due. Request: Check parcels");
						metadata.set(run, submitted);
					},
					message: unsupported,
				});
			})[id];
			requireCheck(task?.handler);
			occurrenceTime += 1000;
			const at = occurrenceTime;
			await task.handler({
				taskId: id,
				scheduledFor: at,
				scheduledForDate: new Date(at),
				occurrenceKey: String(at),
				idempotencyKey: `${id}:${at}`,
				schedule: task.schedule,
				scheduleKind: "wall-clock",
			});
			const run = `schedule:${id}:${Math.floor(at / 1000)}`;
			requireCheck(metadata.has(run));
			await report.begin(run, "Prepare the report.");
			return run;
		},
		async verify(run: string, skill: SkillRevision, id: string) {
			const prompt = await report.instructions(run);
			requireCheck(prompt && prompt.includes(draft.body) && prompt.includes(skill.revision));
			requireCheck(prompt.includes(original.path) && prompt.includes(other.path));
			requireCheck(!prompt.includes(original.content) && !prompt.includes(other.content));
			const request = {
				operation: "read_reference" as const,
				...skill,
				path: original.path,
			};
			const read = report.pinRead(run, { request: { operation: "read", name: skill.name } });
			requireCheck(read?.action === "allow" && read.input.request.revision === skill.revision);
			const pinned = report.pinRead(run, { request });
			requireCheck(pinned?.action === "allow" && pinned.input.request.revision === skill.revision);
			const opened = skills.tool().execute(pinned.input, toolsContext);
			requireCheck("content" in opened && opened.content === original.content);
			const wrong = report.pinRead(run, { request: { ...request, revision: crypto.randomUUID() } });
			requireCheck(wrong?.action === "substitute");
			const missing = report.pinRead(run, {
				request: { ...request, path: "references/missing.md" },
			});
			requireCheck(missing?.action === "allow");
			const deniedRead = skills.tool().execute(missing.input, toolsContext);
			requireCheck(
				"error" in deniedRead && deniedRead.error === "No reference by that path in this skill.",
			);
			caller = approvals.turnAccess(CONVERSATION, run);
			const denied = await tools.cancel_reminder.execute({ id }, toolsContext);
			requireCheck("error" in denied && denied.error?.includes("started by the owner"));
			requireCheck(id in recurring.entries());
			caller = approvals.turnAccess(CONVERSATION, OWNER);
		},
		async verifyRefused(run: string, reason: string) {
			requireCheck((await report.refusal(run))?.includes(reason));
			await expectRejection(() => report.instructions(run), reason);
		},
	};
}

function syntheticDelegationsHost(
	storage: DurableObjectStorage,
	skills: Skills,
	approvals: Approvals,
) {
	const grants = new UrlGrants(storage.sql);
	grants.setUp();
	return {
		grants,
		skills,
		availableTools: async () => [],
		prepare: async () => {},
		ownerAllowed: (conversation: string, run: string) =>
			conversation === CONVERSATION && approvals.turnAccess(conversation, run) === "owner",
		selectModel: async () => ({ primary: "synthetic", warnings: [] }),
		selectTaskModel: async () => undefined,
		cancel: unsupported,
		finish: () => {},
		evidence: async () => null,
	};
}

async function exerciseStructuredResults(
	storage: DurableObjectStorage,
	skills: Skills,
	approvals: Approvals,
) {
	const goal = "Read the synthetic parcel manifest";
	const resultSchema = JSON.stringify({
		type: "object",
		properties: { code: { type: "string" }, amount: { type: "number" } },
		required: ["code"],
		additionalProperties: false,
	});
	const rejection = "The delegated result did not pass its JSON Schema contract.";
	const valid = { code: "complete-parcel", amount: 0.125 };
	const late = '{"code":"late-parcel"}';
	const credentialSuffix = "d".repeat(36);
	const batches = [
		[
			{ task: "Malformed", text: '{"code":"malformed-parcel"', marker: "malformed-parcel" },
			{ task: "Wrong type", text: '{"code":["wrong-type-parcel"]}', marker: "wrong-type-parcel" },
			{
				task: "Credential",
				text: String.raw`{"code":"\u0067hp_${credentialSuffix}"}`,
				marker: credentialSuffix,
			},
		],
		[
			{
				task: "Lossy number",
				text: '{"code":"lossy-parcel","amount":0.10000000000000001}',
				marker: "lossy-parcel",
			},
			{
				task: "Failed child",
				text: '{"code":"failed-parcel"}',
				marker: "failed-parcel",
				completed: false,
			},
		],
	];
	const host = syntheticDelegationsHost(storage, skills, approvals);
	for (const failures of batches) {
		const tasks = [...failures.map(({ task }) => task), "Valid"];
		const launches: Array<{ run: string; task: string }> = [];
		const reports: Array<{ work: string; prompt: string }> = [];
		const openParent = () => {
			const parent = new Delegations(storage.sql, {
				...host,
				start: async (run, caller, input) => {
					requireCheck(caller === OWNER && input.resultSchema === resultSchema);
					launches.push({ run, task: input.task });
					return {};
				},
				combine: async (conversation, work, prompt) => {
					requireCheck(conversation === CONVERSATION);
					reports.push({ work, prompt });
				},
			});
			parent.setUp();
			return parent;
		};
		const started = await openParent().start(
			goal,
			tasks.map((task) => ({ task, resultSchema })),
			{ conversation: CONVERSATION, run: () => OWNER },
			undefined,
		);
		requireCheck(started.id && started.tasks?.length === tasks.length);
		requireCheck(launches.map(({ task }) => task).join() === tasks.join());
		const [first] = launches;
		const validRun = launches.at(-1)?.run;
		requireCheck(validRun);
		const parent = openParent();
		// The valid child's launch was interrupted before the child started.
		await parent.resume((run) => run !== validRun);
		requireCheck(launches.length === tasks.length + 1 && launches.at(-1)?.run === validRun);
		for (const [index, { completed = true, text }] of failures.entries()) {
			await parent.finished(launches[index].run, completed, text);
		}
		await parent.finished(first.run, true, late);
		requireCheck(!reports.at(0));
		await parent.finished(validRun, true, ' { "code": "complete-parcel", "amount": 1.25e-1 } ');
		const [report, extra] = reports;
		requireCheck(report?.work === started.id && !extra);
		const rejected = failures.map(({ task }) => ({ task, state: "failed", result: rejection }));
		const accepted = { task: "Valid", state: "completed", result: valid };
		requireCheck(report.prompt.split("\n\n").at(-1) === JSON.stringify([...rejected, accepted]));
		requireCheck(!failures.some(({ marker }) => report.prompt.includes(marker)));
		requireCheck(!report.prompt.includes("late-parcel"));
		const stored = storage.sql
			.exec("SELECT task, state, result FROM delegations WHERE work = ? ORDER BY rowid", started.id)
			.toArray();
		requireCheck(
			JSON.stringify(stored) ===
				JSON.stringify([...rejected, { ...accepted, result: JSON.stringify(valid) }]),
		);
		await parent.drop(CONVERSATION);
		await parent.finished(validRun, true, late);
		requireCheck(parent.status(CONVERSATION, started.id).length === 0 && reports.length === 1);
	}
}

async function exerciseDelegationContinuation(
	storage: DurableObjectStorage,
	skills: Skills,
	approvals: Approvals,
	skill: SkillRevision,
) {
	const host = syntheticDelegationsHost(storage, skills, approvals);
	const otherConversation = "skill-smoke-other";
	const allowed = "https://owner.invalid/continuation";
	const revoked = "https://owner.invalid/revoked";
	const outside = "https://owner.invalid/follow-up-only";
	host.grants.allow([allowed, revoked, outside]);
	const originalTask = `Read ${allowed} and ${revoked}`;
	const followUp = `Check the code again and read ${outside}`;
	const resultSchema =
		'{"type":"object","properties":{"code":{"type":"string"}},"required":["code"],"additionalProperties":false}';
	const selected = {
		primary: "synthetic-selected",
		effort: "high",
		warnings: [],
	} satisfies ModelSelection;
	let defaultModel: ModelSelection = {
		primary: "synthetic-default",
		effort: "medium",
		warnings: [],
	};
	const originalModel = defaultModel;
	const launches: Array<{
		run: string;
		parent: string;
		input: DelegateInput;
		model: ModelSelection;
		tools: ReturnType<Delegations["toolScope"]>;
	}> = [];
	const evidence = new Map<string, ToolEvidence>();
	const finished: Array<string> = [];
	const reports = new Map<string, string>();
	const open = () => {
		const delegations = new Delegations(storage.sql, {
			...host,
			availableTools: async (names) => names.filter((name) => name === "web_fetch"),
			continuationEpoch: (conversation) =>
				conversation === CONVERSATION || conversation === otherConversation
					? approvals.mcpEpoch(conversation)
					: undefined,
			selectModel: async () => defaultModel,
			selectTaskModel: async (_, { model, effort }) =>
				model === selected.primary && effort === selected.effort ? selected : undefined,
			modelAvailable: async ({ primary, effort }) =>
				(primary === selected.primary && effort === selected.effort) ||
				(primary === originalModel.primary && effort === originalModel.effort),
			started: (run) => launches.some((launch) => launch.run === run),
			start: async (run, parent, input) => {
				const model = await delegations.modelFor(run, async () => defaultModel);
				launches.push({
					run,
					parent,
					input,
					model,
					tools: delegations.toolScope(run),
				});
				return {};
			},
			evidence: async (run) => evidence.get(run) ?? null,
			finish: (run) => finished.push(run),
			combine: async (conversation, work, prompt) => {
				requireCheck(conversation === CONVERSATION);
				const previous = reports.get(work);
				requireCheck(previous === undefined || previous === prompt);
				reports.set(work, prompt);
			},
		});
		delegations.setUp();
		return delegations;
	};
	const first = open();
	const siblingTask = "Read a separate parcel code";
	const { id, tasks } = await first.start(
		"Check synthetic parcel codes",
		[
			{
				task: originalTask,
				resultSchema,
				skill,
				tools: ["web_fetch"],
				model: selected.primary,
				effort: selected.effort,
			},
			{ task: siblingTask, resultSchema, tools: [] },
			{ task: "Unavailable effort", model: selected.primary, effort: "max" },
		],
		{ conversation: CONVERSATION, run: () => OWNER },
		undefined,
	);
	const [source, sibling] = launches;
	requireCheck(id && tasks?.map(({ state }) => state).join() === "running,running,failed");
	requireCheck(
		launches.length === 2 &&
			source.input.task === originalTask &&
			sibling.input.task === siblingTask,
	);
	requireCheck(JSON.stringify(source.model) === JSON.stringify(selected));
	requireCheck(JSON.stringify(sibling.model) === JSON.stringify(originalModel));
	const originalEvidence: ToolEvidence = {
		calls: [{ tool: "web_fetch", outcome: "succeeded" }],
		truncated: false,
	};
	evidence.set(source.run, originalEvidence);
	const originalResult = '{"code":"fixture-original"}';
	await first.finished(source.run, true, originalResult);
	await first.finished(sibling.run, true, '{"code":"fixture-sibling"}');
	const originalStatus = first.status(CONVERSATION, id);
	requireCheck(originalStatus[0]?.state === "completed");
	requireCheck(JSON.stringify(originalStatus[0].toolEvidence) === JSON.stringify(originalEvidence));
	const originalReport = reports.get(id);
	requireCheck(originalReport?.includes(originalResult));

	defaultModel = { primary: "synthetic-new-default", effort: "low", warnings: [] };
	storage.sql.exec("DELETE FROM allowed_urls WHERE url = ?", revoked);
	const parent = open();
	const missing = "No completed delegated task matches in this conversation.";
	requireCheck(
		(await parent.continueTask(otherConversation, "fixture:1", id, 1, followUp)) === missing,
	);
	requireCheck(launches.length === 2 && parent.status(otherConversation).length === 0);
	requireCheck((await parent.continueTask(CONVERSATION, "fixture:1", id, 1, followUp)) === missing);
	requireCheck(launches.length === 2);

	const [reply, replay] = await Promise.all([
		parent.continueTask(CONVERSATION, "fixture:2", id, 1, followUp),
		parent.continueTask(CONVERSATION, "fixture:2", id, 1, followUp),
	]);
	const next = launches.at(2);
	const [continuation] = parent.status(CONVERSATION).filter(({ id: work }) => work !== id);
	requireCheck(next && continuation?.id && continuation.state === "running");
	requireCheck(next.run !== source.run && next.run !== sibling.run && !launches.at(3));
	requireCheck(reply === `Queued continuation ${continuation.id}, task 1.` && replay === reply);
	requireCheck(next.parent === "messenger:fixture:2" && next.input.task === followUp);
	requireCheck(next.input.attachedSkill && next.input.resultSchema === resultSchema);
	const binding = storage.sql
		.exec<{ skill_name: string; skill_revision: string }>(
			"SELECT skill_name, skill_revision FROM delegations WHERE run = ?",
			next.run,
		)
		.one();
	requireCheck(binding.skill_name === skill.name && binding.skill_revision === skill.revision);
	requireCheck(parent.checkSkill(next.run) && !parent.checkSkill(next.run, original.path));
	requireCheck(
		JSON.stringify(next.input.prior) ===
			JSON.stringify({
				work: id,
				position: 1,
				originalTask,
				task: originalTask,
				result: originalResult,
			}),
	);
	requireCheck(JSON.stringify(next.input.urls) === JSON.stringify([allowed]));
	requireCheck(JSON.stringify(next.tools) === JSON.stringify(["web_fetch"]));
	requireCheck(JSON.stringify(next.model) === JSON.stringify(selected));
	const nextEvidence: ToolEvidence = {
		calls: [{ tool: "web_fetch", outcome: "failed" }],
		truncated: false,
	};
	evidence.set(next.run, nextEvidence);
	const nextResult = '{"code":"fixture-continuation"}';
	await parent.finished(next.run, true, nextResult);
	await parent.finished(next.run, true, '{"code":"fixture-late"}');
	requireCheck((await parent.continueTask(CONVERSATION, "fixture:2", id, 1, followUp)) === reply);
	const [completed] = parent.status(CONVERSATION, continuation.id);
	requireCheck(
		completed?.state === "completed" &&
			completed.continuedFrom?.work === id &&
			completed.continuedFrom.task === 1,
	);
	requireCheck(JSON.stringify(completed.toolEvidence) === JSON.stringify(nextEvidence));
	requireCheck(JSON.stringify(parent.status(CONVERSATION, id)) === JSON.stringify(originalStatus));
	requireCheck(reports.get(id) === originalReport && reports.size === 2);
	requireCheck(
		reports.get(continuation.id)?.split("\n\n").at(-1) ===
			JSON.stringify([
				{ task: followUp, state: "completed", result: { code: "fixture-continuation" } },
			]),
	);
	requireCheck(finished.length === 3 && finished.at(-1) === next.run && !launches.at(3));

	await parent.continueTask(CONVERSATION, "fixture:3", id, 2, "Check the other code");
	const invalid = launches.at(3);
	requireCheck(invalid && invalid.input.resultSchema === resultSchema);
	const invalidWork = parent
		.status(CONVERSATION)
		.find(({ continuedFrom }) => continuedFrom?.task === 2);
	requireCheck(invalidWork?.state === "running");
	await parent.finished(invalid.run, true, '{"code":42}');
	const [rejected] = parent.status(CONVERSATION, invalidWork.id);
	requireCheck(
		rejected?.state === "failed" &&
			rejected.result === "The delegated result did not pass its JSON Schema contract.",
	);

	approvals.drop(CONVERSATION);
	const before = JSON.stringify(parent.status(CONVERSATION));
	requireCheck(
		(await parent.continueTask(CONVERSATION, "fixture:4", continuation.id, 1, followUp)) ===
			"This task has no current permission snapshot to continue.",
	);
	requireCheck(!launches.at(4) && parent.runningCount() === 0);
	requireCheck(JSON.stringify(parent.status(CONVERSATION)) === before);
	await parent.drop(CONVERSATION);
}

async function exerciseWorkspaceDelegation(
	storage: DurableObjectStorage,
	skills: Skills,
	approvals: Approvals,
) {
	const workspace = new Workspace({
		storage,
		git: createGitClient(),
		defaultGitIdentity: { name: "Skills smoke", email: "smoke@example.invalid" },
	});
	const directory = "/workspace/delegation";
	const manifestFile = { path: `${directory}/manifest.txt`, text: "Synthetic parcel manifest." };
	const labelFile = { path: `${directory}/label.txt`, text: "Synthetic parcel label." };
	const extraPath = `${directory}/unselected.txt`;
	await workspace.fs.mkdir(directory, { recursive: true });
	await workspace.fs.writeFile(manifestFile.path, manifestFile.text);
	await workspace.fs.writeFile(labelFile.path, labelFile.text);
	await workspace.fs.writeFile(extraPath, "Synthetic unselected note.");

	const launches: Array<{ run: string; input: DelegateInput }> = [];
	const reports = new Map<string, string>();
	const host = syntheticDelegationsHost(storage, skills, approvals);
	const open = () => {
		const parent = new Delegations(storage.sql, {
			...host,
			availableTools: unsupported,
			continuationEpoch: (conversation) =>
				conversation === CONVERSATION ? approvals.mcpEpoch(conversation) : undefined,
			modelAvailable: async () => true,
			readFile: (path) => readWorkspaceFile(workspace, {}, path),
			fileTransaction: (write) => storage.transactionSync(write),
			started: (run) => launches.some((launch) => launch.run === run),
			start: async (run, _, input) => {
				launches.push({ run, input });
				return {};
			},
			combine: async (conversation, work, prompt, filesSelected) => {
				requireCheck(conversation === CONVERSATION && filesSelected);
				const previous = reports.get(work);
				requireCheck(previous === undefined || previous === prompt);
				reports.set(work, prompt);
			},
		});
		parent.setUp();
		return parent;
	};
	const request = (path: string) =>
		JSON.stringify({
			goal: "Check parcel records",
			tasks: [
				{ task: "Check the manifest", workspaceFiles: [path] },
				{ task: "Check the label", workspaceFiles: [labelFile.path] },
			],
		});
	const message = "fixture:workspace:1";
	const reply = await open().startWithFiles(CONVERSATION, message, request(manifestFile.path));
	const parent = open();
	const [manifestTask, labelTask, extra] = launches;
	const pending = parent.status(CONVERSATION);
	const work = pending[0]?.id;
	requireCheck(manifestTask && labelTask && !extra && work);
	requireCheck(
		pending.length === 2 && pending.every(({ id, state }) => id === work && state === "running"),
	);
	requireCheck(reply === `Queued delegated work ${work}.`);
	requireCheck((await parent.startWithFiles(CONVERSATION, message, request(extraPath))) === reply);
	requireCheck(
		(await parent.startWithFiles("skill-smoke-other", message, request(extraPath))) ===
			"This owner message already requested work in another conversation.",
	);
	requireCheck(launches.length === 2 && parent.status(CONVERSATION).length === 2);

	const expectSelection = (launch: (typeof launches)[number], selected: typeof manifestFile) => {
		requireCheck(JSON.stringify(launch.input.workspacePaths) === JSON.stringify([selected.path]));
		requireCheck(JSON.stringify(parent.toolScope(launch.run)) === JSON.stringify([WORKSPACE_READ]));
		const file = parent.readFile(launch.run, selected.path);
		requireCheck(file?.path === selected.path && file.text === selected.text);
		for (const path of [manifestFile.path, labelFile.path, extraPath]) {
			if (path !== selected.path) {
				requireCheck(parent.readFile(launch.run, path) === undefined);
			}
		}
	};
	expectSelection(manifestTask, manifestFile);
	expectSelection(labelTask, labelFile);
	await parent.finished(manifestTask.run, true, "Manifest checked.");
	await parent.finished(labelTask.run, true, "Label checked.");
	requireCheck(
		reports.size === 1 &&
			parent.status(CONVERSATION, work).every(({ state }) => state === "completed"),
	);

	await workspace.fs.writeFile(labelFile.path, "Replacement parcel label.");
	const followUp = `Check again using ${labelFile.path} and ${extraPath}.`;
	requireCheck(
		(await parent.continueTask(CONVERSATION, "fixture:workspace:2", work, 2, followUp)) ===
			FILE_SELECTION_REJECTED,
	);
	requireCheck(launches.length === 2 && parent.status(CONVERSATION).length === 2);

	const continueManifest = () =>
		parent.continueTask(CONVERSATION, "fixture:workspace:3", work, 1, followUp);
	const continued = await continueManifest();
	const next = launches.at(2);
	const [followUpWork] = parent.status(CONVERSATION).filter(({ id }) => id !== work);
	requireCheck(next && followUpWork?.state === "running" && next.run !== manifestTask.run);
	requireCheck(continued === `Queued continuation ${followUpWork.id}, task 1.`);
	requireCheck((await continueManifest()) === continued && !launches.at(3));
	expectSelection(next, manifestFile);
	requireCheck(
		parent.revokeFiles(CONVERSATION, work) ===
			"Workspace file access revoked for that work and its follow-ups.",
	);
	requireCheck((await continueManifest()) === continued && !launches.at(3));
	requireCheck(parent.readFile(next.run, manifestFile.path) === undefined);
	await parent.finished(next.run, true, "This revoked result must not be delivered.");
	const [refused] = parent.status(CONVERSATION, followUpWork.id);
	requireCheck(refused?.state === "failed" && refused.result === FILE_SELECTION_REJECTED);
	requireCheck(
		reports.get(followUpWork.id)?.split("\n\n").at(-1) ===
			JSON.stringify([{ task: followUp, state: "failed", result: FILE_SELECTION_REJECTED }]),
	);
	await parent.drop(CONVERSATION);
	requireCheck(
		parent.status(CONVERSATION).length === 0 &&
			parent.readFile(next.run, manifestFile.path) === undefined,
	);
}

async function exerciseDelegationCancellation(
	storage: DurableObjectStorage,
	skills: Skills,
	approvals: Approvals,
) {
	const tasks = ["Check the manifest count", "Stop counting parcels", "Check the parcel label"];
	const launches: Array<string> = [];
	const stopAttempts: Array<string> = [];
	const settlements: Array<{ run: string; state: string }> = [];
	const deliveries = new Map<string, string>();
	const interrupted = "Synthetic stop interrupted before acknowledgement";
	const lateResult = "Late cancelled parcel count.";
	const evidence = {
		calls: [
			{ tool: "web_fetch", outcome: "succeeded" },
			{ tool: "web_fetch", outcome: "unfinished" },
		],
		truncated: false,
	} satisfies ToolEvidence;
	const host = syntheticDelegationsHost(storage, skills, approvals);
	const started = (run: string) => launches.includes(run);
	const open = () => {
		const parent = new Delegations(storage.sql, {
			...host,
			start: async (run) => {
				launches.push(run);
				return {};
			},
			cancel: async (run) => {
				requireCheck(run === launches[1]);
				stopAttempts.push(run);
				if (stopAttempts.length === 1) {
					throw new Error(interrupted);
				}
			},
			evidence: async (run) => (run === launches[1] ? evidence : null),
			finish: (run, state) => settlements.push({ run, state }),
			combine: async (conversation, work, prompt, filesSelected) => {
				requireCheck(conversation === CONVERSATION && !filesSelected);
				// The delivery callback uses the work ID as the combining turn's idempotency key.
				const delivered = deliveries.get(work);
				if (delivered === undefined) {
					deliveries.set(work, prompt);
				} else {
					requireCheck(delivered === prompt);
				}
			},
		});
		parent.setUp();
		return parent;
	};
	const parent = open();
	const { id: work } = await parent.start(
		"Review the synthetic parcels",
		tasks,
		{ conversation: CONVERSATION, run: () => OWNER },
		undefined,
	);
	const [successful, cancelled, failed] = launches;
	requireCheck(work && launches.length === tasks.length);
	const expectPositions = (instance: Delegations, states: Array<string>) => {
		const rows = instance.status(CONVERSATION, work);
		requireCheck(rows.map(({ task }) => task).join() === tasks.join());
		const report = instance.ownerReport(CONVERSATION, work).split("\n\n");
		requireCheck(
			report.length === states.length &&
				states.every((state, index) =>
					report[index].startsWith(`Work ${work}, task ${index + 1} (${state})\n`),
				),
		);
	};
	const other = "skill-smoke-cancel-other";
	requireCheck(
		parent.ownerReport(other, work) === "No delegated tasks match in this conversation.",
	);
	requireCheck(
		(await parent.cancelTask(other, work, 2)) ===
			"No delegated task matches in this conversation. Check /status delegates.",
	);
	expectPositions(parent, ["running", "running", "running"]);
	requireCheck(!stopAttempts.at(0));
	const stopRow = () =>
		storage.sql
			.exec<{ cancel_pending: number; result: string | null }>(
				"SELECT cancel_pending, result FROM delegations WHERE run = ?",
				cancelled,
			)
			.one();
	await expectRejection(() => parent.cancelTask(CONVERSATION, work, 2), interrupted);
	expectPositions(parent, ["running", "cancelled", "running"]);
	requireCheck(stopAttempts.join() === cancelled && !settlements.at(0));
	requireCheck(stopRow().cancel_pending === 1 && stopRow().result === null);
	await parent.finished(cancelled, true, lateResult);
	requireCheck(stopRow().result === null && !settlements.at(0) && !deliveries.has(work));

	const recovered = open();
	await recovered.resume(started);
	expectPositions(recovered, ["running", "cancelled", "running"]);
	requireCheck(stopRow().cancel_pending === 0 && stopRow().result === null);
	requireCheck(
		JSON.stringify(recovered.status(CONVERSATION, work)[1]?.toolEvidence) ===
			JSON.stringify(evidence),
	);
	requireCheck(
		recovered.ownerReport(CONVERSATION, work).includes("web_fetch succeeded\nweb_fetch unfinished"),
	);
	requireCheck(
		(await recovered.cancelTask(CONVERSATION, work, 2)) ===
			`Task 2 in work ${work} is already cancelled.`,
	);

	const successResult = "Synthetic parcel manifest checked.";
	const failureResult = "Synthetic parcel label is unreadable.";
	await recovered.finished(successful, true, successResult);
	requireCheck(!deliveries.get(work));
	await recovered.finished(failed, false, failureResult);
	const expected = [
		{ task: tasks[0], state: "completed", result: successResult },
		{ task: tasks[2], state: "failed", result: failureResult },
	];
	requireCheck(deliveries.get(work)?.split("\n\n").at(-1) === JSON.stringify(expected));
	await recovered.finished(cancelled, true, lateResult);
	await recovered.finished(successful, true, "Duplicate parcel callback.");
	await open().resume(started);
	expectPositions(recovered, ["completed", "cancelled", "failed"]);
	requireCheck(stopRow().result === null && stopRow().cancel_pending === 0);
	requireCheck(
		launches.length === tasks.length &&
			stopAttempts.join() === [cancelled, cancelled].join() &&
			deliveries.size === 1 &&
			JSON.stringify(settlements) ===
				JSON.stringify([
					{ run: cancelled, state: "aborted" },
					{ run: successful, state: "completed" },
					{ run: failed, state: "error" },
				]),
	);
	await recovered.drop(CONVERSATION);
	await recovered.finished(cancelled, true, lateResult);
	requireCheck(recovered.status(CONVERSATION, work).length === 0 && deliveries.size === 1);
}

function delegatedBinding(storage: DurableObjectStorage, skills: Skills, approvals: Approvals) {
	const host = syntheticDelegationsHost(storage, skills, approvals);
	const { grants } = host;
	const allowed = "https://owner.invalid/parcels";
	grants.allow([allowed]);
	let launches = 0;
	let run = "";
	let beforeDispatch: (() => void | Promise<void>) | undefined;
	const delegations = new Delegations(storage.sql, {
		...host,
		prepare: async () => beforeDispatch?.(),
		start: async (child, parent, input) => {
			requireCheck(parent === OWNER && input.attachedSkill === true);
			requireCheck(input.urls.length === 1 && input.urls[0] === allowed);
			run = child;
			launches++;
			return {};
		},
		combine: async () => {},
	});
	delegations.setUp();
	const child = new DelegatedSkill(storage.kv, {
		check: async (path) => delegations.checkSkill(run, path),
		context: async (opened) => delegations.skillContext(run, opened),
	});
	return {
		async start(skill: SkillRevision, parent = OWNER, change?: () => void | Promise<void>) {
			const prior = launches;
			beforeDispatch = change;
			try {
				const work = await delegations.start(
					"Check parcels",
					[{ task: `Read ${allowed} and ${ATTACHMENT_URL}`, skill }],
					{ conversation: CONVERSATION, run: () => parent },
					undefined,
				);
				requireCheck("tasks" in work && work.tasks?.length === 1);
				const [task] = work.tasks;
				if (parent !== OWNER || change) {
					requireCheck(task.state === "failed" && task.result === SKILL_REJECTED);
					requireCheck(launches === prior);
				} else {
					requireCheck(task.state === "running" && launches === prior + 1);
					child.attach();
				}
			} finally {
				beforeDispatch = undefined;
			}
		},
		async verify() {
			const prompt = await child.instructions(() => "Check parcels.");
			requireCheck(
				prompt &&
					prompt.includes(draft.body) &&
					prompt.includes(original.path) &&
					prompt.includes(other.path),
			);
			requireCheck(!prompt.includes(original.content) && !prompt.includes(other.content));
			requireCheck(prompt.includes(ATTACHMENT_URL));
			requireCheck((await child.beforeToolCall()) === undefined);
			const reference = child.referenceTool();
			await expectRejection(
				() => reference.execute({ path: "references/missing.md" }, toolsContext),
				"No attached skill reference by that path",
			);
			const opened = await reference.execute({ path: original.path }, toolsContext);
			requireCheck("opened" in opened && opened.opened === original.path);
			const next = await child.instructions(() => "Check parcels.");
			requireCheck(next?.includes(original.content) && !next.includes(other.content));
			requireCheck(!grants.has(ATTACHMENT_URL));
		},
		async verifyRevoked() {
			requireCheck((await child.beforeToolCall())?.reason === SKILL_REJECTED);
			await expectRejection(() => child.instructions(() => "Check parcels."), SKILL_REJECTED);
		},
	};
}

async function exerciseBindings(
	storage: DurableObjectStorage,
	skills: Skills,
	initial: SkillRevision,
	edit: () => Promise<string>,
) {
	const approvals = new Approvals(storage, "", unsupported, unsupported, unsupported);
	approvals.setUp();
	await exerciseStructuredResults(storage, skills, approvals);
	await exerciseDelegationContinuation(storage, skills, approvals, initial);
	await exerciseWorkspaceDelegation(storage, skills, approvals);
	await exerciseDelegationCancellation(storage, skills, approvals);
	await exerciseSavedReport(storage, skills, initial);
	const scheduled = scheduledBinding(storage, skills, approvals);
	const delegated = delegatedBinding(storage, skills, approvals);
	const id = await scheduled.schedule(initial);
	await scheduled.verify(await scheduled.fire(id), initial, id);
	await delegated.start(initial, BACKGROUND);
	await delegated.start(initial);
	await delegated.verify();

	let revision = initial.revision;
	await delegated.start(initial, OWNER, async () => {
		revision = await edit();
		requireCheck(revision !== initial.revision);
	});
	await scheduled.verifyRefused(await scheduled.fire(id), "skill revision is no longer active");
	await delegated.verifyRevoked();

	const edited = { ...initial, revision };
	const next = await scheduled.schedule(edited);
	await delegated.start(edited);
	await delegated.start(edited, OWNER, () => {
		requireCheck(
			skills.ownerCommand(`/skills archive ${revision}`).startsWith(`Archived ${edited.name}.`),
		);
	});
	await scheduled.verifyRefused(await scheduled.fire(next), "skill is archived");
	await delegated.verifyRevoked();
}

export class SkillSmoke extends DurableObject<Pick<Env, "RELEASE_SHA">> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	run(release: string) {
		return this.runFixture(release, (storage) => exerciseSkills(this, storage));
	}

	textAttachments(release: string) {
		return this.runFixture(release, (storage) =>
			exerciseTextAttachment(new Workspace({ storage })),
		);
	}

	private async runFixture(
		release: string,
		exercise: (storage: DurableObjectStorage) => Promise<boolean>,
	): Promise<boolean> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			await storage.deleteAll();
			await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
			try {
				return await exercise(storage);
			} catch {
				return false;
			} finally {
				await storage.deleteAll();
			}
		});
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
	}
}
