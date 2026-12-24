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
		{ path: "references/packing/count.md", content: "Count each parcel once." },
		{ path: "references/labels.txt", content: "Keep labels beside the cartons." },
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
	const propose = async (proposal: typeof draft) => {
		const result = await invoke({ ...proposal, operation: "propose" });
		requireCheck("pending" in result && result.pending);
		return result.pending;
	};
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
	};

	const first = await propose(draft);
	const inactive = "No active skill by that name.";
	await expectError(read, inactive);
	await expectError(reference(first), inactive);
	requireCheck(skills.catalog() === "");
	const review = skills.ownerCommand(`/skills review ${first}`).split("\n\n");
	for (const part of [
		draft.name,
		draft.description,
		draft.body,
		draft.reason,
		original.path,
		original.content,
		other.path,
		other.content,
		`/skills approve ${first}`,
		`/skills reject ${first}`,
	]) {
		requireCheck(review.includes(part));
	}
	approve(first);
	await expectProcedure(first, draft);
	await expectReference(first, original);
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
	const next = { ...draft, body: "Recount the parcels.", references: [replacement] };
	const second = await propose(next);
	const staleProposal = await propose(draft);
	await expectReference(first, original);
	approve(second);
	const stale = "The skill revision is no longer active. Read the skill again.";
	await expectError(reference(first), stale);
	requireCheck(
		skills.ownerCommand(`/skills approve ${staleProposal}`) ===
			"The skill changed since this proposal. Reject it and request a new proposal.",
	);
	await expectProcedure(second, next);
	await expectReference(second, replacement);

	const undo = skills.ownerCommand(`/skills undo ${second}`);
	const [active, extra] = skills.menu().active;
	requireCheck(active && !extra && active.id !== first && active.id !== second);
	requireCheck(undo === `Restored ${draft.name} as revision ${active.id}.`);
	await expectProcedure(active.id, draft);
	await expectReference(active.id, original);
	await expectReference(active.id, other);
	await expectError(reference(first), stale);
	await expectError(reference(second), stale);
	return true;
}

export class SkillSmoke extends DurableObject<Pick<Env, "RELEASE_SHA">> {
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
