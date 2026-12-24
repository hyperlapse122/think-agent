import { parseSkill } from "agents/skills";
import { tool } from "ai";
import { z } from "zod";
import {
	containsCredential,
	containsCredentialFields,
	CREDENTIAL_BLOCKED,
} from "./credential-filter.ts";
import {
	blockedInstruction,
	blockedInstructionFields,
	INSTRUCTION_BLOCKED,
} from "./instruction-scan.ts";
import { boundedBody } from "./owner-media.ts";

const KEY = "skills:v1";
const LEGACY_UNDO_KEY = "skills:legacy-undo:v1";
const MAX_FILE_CHARS = 20_000;
// Skill content and pending proposals share one KV value.
const MAX_STATE_CHARS = 600_000;
const MAX_APPROVAL_RECORDS = 64;
const MAX_REVISION_RECORDS = 128;
const UUID_LENGTH = 36;
const MAX_SKILL_NAME_LENGTH = 64;
const skillName = z
	.string()
	.max(MAX_SKILL_NAME_LENGTH)
	.regex(/^[a-z][a-z0-9-]*$/u);
const referencePath = z
	.string()
	.max(120)
	.regex(/^references\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:md|txt)$/u);
const referencesSchema = z
	.array(
		z.object({
			path: referencePath,
			content: z
				.string()
				.max(4000)
				.refine((text) => text.trim().length > 0),
		}),
	)
	.max(4)
	.refine((files) => new Set(files.map(({ path }) => path)).size === files.length, {
		message: "Reference paths must be unique.",
	});
const procedure = z.string().max(MAX_FILE_CHARS).trim().min(1);
const draftSchema = z.object({
	name: skillName,
	description: z.string().trim().min(1).max(120),
	body: procedure,
	reason: z.string().trim().min(1).max(240),
	references: referencesSchema.optional(),
});
// The SDK advertises the pipe input on every turn. Validate each operation with the full union.
const skillRequest = z
	.object({
		operation: z.enum(["list", "read", "read_reference", "propose"]),
		name: z.string().optional(),
		description: z.string().optional(),
		body: z.string().optional(),
		reason: z.string().optional(),
		references: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
		revision: z.string().optional(),
		path: z.string().optional(),
	})
	.pipe(
		z.union([
			z.object({ operation: z.literal("list") }),
			z.object({ operation: z.literal("read"), name: skillName }),
			z.object({
				operation: z.literal("read_reference"),
				name: skillName,
				revision: z.uuid(),
				path: referencePath,
			}),
			draftSchema.extend({ operation: z.literal("propose") }),
		]),
	);

type Draft = z.infer<typeof draftSchema>;
type Revision = { id: string; name: string; parent?: string; draft?: Draft; restoredFrom?: string };
type Pending = { id: string; base?: string; draft: Draft };
type State = { revisions: Array<Revision>; pending: Array<Pending> };

// Reserve one serialized record and its array separator per remaining undo.
const MAX_UNDO_RECORD_CHARS =
	JSON.stringify({
		id: "a".repeat(UUID_LENGTH),
		name: "a".repeat(MAX_SKILL_NAME_LENGTH),
		parent: "a".repeat(UUID_LENGTH),
		restoredFrom: "a".repeat(UUID_LENGTH),
	} satisfies Revision).length + 1;

function draftRefusal(draft: Draft) {
	if (
		!procedure.safeParse(draft.body).success ||
		!referencesSchema.optional().safeParse(draft.references).success
	) {
		return "Skill instructions or references exceed the limits or have invalid paths.";
	}
	if (containsCredentialFields(draft)) {
		return CREDENTIAL_BLOCKED;
	}
	const { name, description, body } = draft;
	if (blockedInstruction([name, description, body].join("\n")) || blockedInstructionFields(draft)) {
		return INSTRUCTION_BLOCKED;
	}
}

function credentialFreeName(name: string) {
	return containsCredential(name) ? "[blocked skill]" : name;
}

function current(state: State, name: string) {
	return state.revisions.findLast((revision) => revision.name === name);
}

function contentRevision(state: State, revision?: Revision) {
	if (!revision?.restoredFrom) {
		return revision;
	}
	return state.revisions.find(
		(entry) => entry.id === revision.restoredFrom && entry.name === revision.name,
	);
}

export class Skills {
	constructor(private kv: SyncKvStorage) {}

	private state(): State {
		const state = this.kv.get<State>(KEY) ?? { revisions: [], pending: [] };
		const undo = this.kv.get<Array<Revision>>(LEGACY_UNDO_KEY);
		if (undo?.length) {
			const saved = new Set(state.revisions.map(({ id }) => id));
			state.revisions.push(...undo.filter(({ id }) => !saved.has(id)));
		}
		return state;
	}

	menu() {
		return {
			pending: this.state().pending.map(({ id, draft }) => ({
				id,
				name: credentialFreeName(draft.name),
			})),
			active: this.active().map(({ id, name }) => ({ id, name: credentialFreeName(name) })),
		};
	}
	private active() {
		const state = this.state();
		const latest = new Map(state.revisions.map((revision) => [revision.name, revision]));
		return Array.from(latest.values()).flatMap((revision) => {
			const draft = contentRevision(state, revision)?.draft;
			return draft ? [{ ...draft, id: revision.id }] : [];
		});
	}

	/** Names the active skills in the prompt, so that the model reads one when a task fits. */
	catalog() {
		const lines = this.active()
			.filter((draft) => !draftRefusal(draft))
			.map(({ name, description }) => `- ${name}: ${description}`);
		return lines.length > 0
			? [
					"The owner approved these skills. Read one with `skills` before a task it fits.",
					...lines,
				].join("\n")
			: "";
	}

	tool() {
		return tool({
			description:
				"List approved skills or read by name. Use read_reference with name and the revision and path from read. Propose a full replacement with name, description, body, reason for owner review. Optional references use references/*.md or .txt. Keep personal facts and preferences in Second Brain.",
			inputSchema: z.object({
				request: skillRequest,
			}),
			execute: ({ request }) => {
				const state = this.state();
				if (request.operation === "list") {
					return this.active()
						.filter((draft) => !draftRefusal(draft))
						.map(({ name, description, id }) => ({
							name,
							description,
							revision: id,
						}));
				}
				if (request.operation === "read" || request.operation === "read_reference") {
					const revision = current(state, request.name);
					const draft = contentRevision(state, revision)?.draft;
					if (!revision || !draft) {
						return { error: "No active skill by that name." };
					}
					const refusal = draftRefusal(draft);
					if (refusal) {
						return { error: refusal };
					}
					if (request.operation === "read_reference") {
						if (revision.id !== request.revision) {
							return { error: "The skill revision is no longer active. Read the skill again." };
						}
						const file = draft.references?.find(({ path }) => path === request.path);
						return file
							? { revision: revision.id, path: file.path, content: file.content }
							: { error: "No reference by that path in this skill." };
					}
					const paths = draft.references?.map(({ path }) => path);
					return {
						revision: revision.id,
						procedure: draft.body,
						...(paths?.length ? { references: paths } : null),
					};
				}
				const { name, description, body, reason, references } = request;
				const draft = { name, description, body, reason, references };
				const refusal = draftRefusal(draft);
				if (refusal) {
					return { error: refusal };
				}
				const id = this.propose(state, draft);
				return id
					? { pending: id, review: `/skills review ${id}` }
					: { error: "Skill proposal or revision capacity reached." };
			},
		});
	}

	/** Proposes the skill in a `SKILL.md` file. It takes effect only after the owner approves it. */
	async add(address: string) {
		const url = URL.parse(address);
		if (url?.protocol !== "https:" || url.username || url.password) {
			return "Use /skills add URL, with the https address of a raw SKILL.md file.";
		}
		if (
			containsCredential(address) ||
			Array.from(url.searchParams).some(([key, value]) =>
				containsCredentialFields({ [key]: value }),
			)
		) {
			return CREDENTIAL_BLOCKED;
		}
		let text: string;
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
			text = new TextDecoder().decode(await boundedBody(response, MAX_FILE_CHARS * 4));
		} catch {
			return "I couldn't read that file. It may be missing or too large.";
		}
		if (containsCredential(text)) {
			return CREDENTIAL_BLOCKED;
		}
		if (blockedInstruction(text)) {
			return INSTRUCTION_BLOCKED;
		}
		const parsed = parseSkill(text);
		if (!parsed.ok) {
			return "That isn't a skill with valid frontmatter.";
		}
		const { name, description, body } = parsed.value;
		if (!skillName.safeParse(name).success || text.length > MAX_FILE_CHARS || !body.trim()) {
			return `A skill needs instructions, at most ${MAX_FILE_CHARS} characters, and a name of lowercase letters, digits and hyphens.`;
		}
		const draft = {
			name,
			description,
			body: body.trim(),
			reason: `The owner added ${url.href}. Only this file is imported, not files it refers to.`,
		};
		const refusal = draftRefusal(draft);
		if (refusal) {
			return refusal;
		}
		// Read after the download, during which another proposal can arrive.
		const state = this.state();
		const id = this.propose(state, draft);
		return id
			? this.ownerCommand(`/skills review ${id}`)
			: "Skill proposal or revision capacity reached.";
	}

	private save(state: State, reserveUndo = true) {
		const reserve = reserveUndo
			? (MAX_REVISION_RECORDS - state.revisions.length) * MAX_UNDO_RECORD_CHARS
			: 0;
		if (JSON.stringify(state).length + reserve > MAX_STATE_CHARS) {
			return false;
		}
		this.kv.put(KEY, state);
		this.kv.delete(LEGACY_UNDO_KEY);
		return true;
	}

	private propose(state: State, draft: Draft) {
		if (state.pending.length >= 10 || state.revisions.length >= MAX_APPROVAL_RECORDS) {
			return;
		}
		const id = crypto.randomUUID();
		state.pending.push({ id, base: current(state, draft.name)?.id, draft });
		return this.save(state) ? id : undefined;
	}

	ownerCommand(command: string) {
		const [, action, id, extra] = command.trim().split(/\s+/);
		const state = this.state();
		if (action === "pending" && !id) {
			return (
				state.pending
					.map(({ id, draft }) => `${credentialFreeName(draft.name)} ${id}`)
					.join("\n") || "No pending proposals."
			);
		}
		if (!id || extra) {
			return "Use /skills pending, /skills add URL, /skills review ID, /skills approve ID, /skills reject ID, or /skills undo REVISION.";
		}

		if (action === "undo") {
			const revision = state.revisions.find((revision) => revision.id === id);
			if (
				!revision ||
				current(state, revision.name)?.id !== id ||
				!contentRevision(state, revision)?.draft
			) {
				return "Use the active revision ID to undo that skill.";
			}
			if (state.revisions.length >= MAX_REVISION_RECORDS) {
				return "Skill revision capacity reached.";
			}
			const previous = state.revisions.find((entry) => entry.id === revision.parent);
			const source = contentRevision(state, previous);
			const refusal = source?.draft && draftRefusal(source.draft);
			if (refusal) {
				return refusal;
			}
			const restored = {
				id: crypto.randomUUID(),
				name: revision.name,
				parent: previous?.parent,
				restoredFrom: source?.draft ? source.id : undefined,
			};
			state.revisions.push(restored);
			if (!this.save(state, false)) {
				// Old stores could fill before space for undo was reserved.
				const undo = this.kv.get<Array<Revision>>(LEGACY_UNDO_KEY) ?? [];
				undo.push(restored);
				this.kv.put(LEGACY_UNDO_KEY, undo);
			}
			return restored.restoredFrom
				? `Restored ${credentialFreeName(revision.name)} as revision ${restored.id}.`
				: `Deactivated ${credentialFreeName(revision.name)}.`;
		}

		const proposal = state.pending.find((proposal) => proposal.id === id);
		if (!proposal) {
			return "That proposal is no longer pending.";
		}
		const { draft, base } = proposal;
		if (action === "review" || action === "approve") {
			const refusal = draftRefusal(draft);
			if (refusal) {
				return `${refusal} Use /skills reject ${id}.`;
			}
		}
		if (action === "review") {
			return [
				`Proposal ${id}`,
				draft.name,
				draft.description,
				draft.reason,
				draft.body,
				...(draft.references ?? []).flatMap(({ path, content }) => [path, content]),
				`/skills approve ${id}`,
				`/skills reject ${id}`,
			].join("\n\n");
		}
		if (action === "approve") {
			if (current(state, draft.name)?.id !== base) {
				return "The skill changed since this proposal. Reject it and request a new proposal.";
			}
			if (state.revisions.length >= MAX_APPROVAL_RECORDS) {
				return "Skill revision capacity reached.";
			}
			state.revisions.push({ id, name: draft.name, parent: base, draft });
		} else if (action !== "reject") {
			return "Use /skills review ID, /skills approve ID, or /skills reject ID.";
		}
		state.pending = state.pending.filter((proposal) => proposal.id !== id);
		if (action === "reject") {
			const primary = this.kv.get<State>(KEY) ?? { revisions: [], pending: [] };
			this.kv.put(KEY, { revisions: primary.revisions, pending: state.pending });
			return "Rejected proposal.";
		}
		return this.save(state)
			? `Activated ${draft.name} as revision ${id}.`
			: "Skill revision capacity reached.";
	}
}
