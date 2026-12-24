import { asSchema } from "ai";
import { DurableObject } from "cloudflare:workers";
import { Skills } from "./skills.ts";

const CLEANUP_DELAY_MS = 60_000;
const draft = {
	name: "release-fixture",
	description: "Check a synthetic packing list.",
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

async function exerciseSkills(skills: Skills) {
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
	const expectReference = async (revision: string, expected: typeof original) => {
		const result = await invoke(reference(revision, expected.path));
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
		const result = await invoke(read);
		requireCheck(
			"procedure" in result &&
				result.procedure === expected.body &&
				result.revision === revision &&
				JSON.stringify(result.references) ===
					JSON.stringify(expected.references.map(({ path }) => path)) &&
				Object.keys(result).length === 3,
		);
		uses += 1;
	};
	const expectPackage = async (revision: string, expected: typeof draft) => {
		await expectProcedure(revision, expected);
		for (const file of expected.references) {
			await expectReference(revision, file);
		}
	};
	const expectReview = (id: string, expected: typeof draft, target?: string) => {
		const review = [
			`Proposal ${id}`,
			expected.name,
			expected.description,
			expected.reason,
			...(target ? [`Edit target: ${target}`] : []),
			expected.body,
			...expected.references.flatMap(({ path, content }) => [path, content]),
			`/skills approve ${id}`,
			`/skills reject ${id}`,
		].join("\n\n");
		requireCheck(skills.ownerCommand(`/skills review ${id}`) === review);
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
	expectReview(edited, editedPackage, original.path);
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
	return true;
}

export class SkillSmoke extends DurableObject<Pick<Env, "RELEASE_SHA">> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	async run(release: string): Promise<boolean> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return false;
		}
		return this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			await storage.deleteAll();
			await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
			try {
				return await exerciseSkills(new Skills(storage.kv));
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
