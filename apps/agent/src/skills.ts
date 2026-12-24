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
const LIFECYCLE_KEY = "skills:lifecycle:v1";
const USAGE_KEY_PREFIX = "skills:usage:v1:";
const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_CHARS = 20_000;
// Skill content and pending proposals share one KV value.
const MAX_STATE_CHARS = 600_000;
const MAX_APPROVAL_RECORDS = 64;
const MAX_REVISION_RECORDS = 128;
const MAX_OVERLAPS = 8;
const UUID_LENGTH = 36;
const MAX_SKILL_NAME_LENGTH = 64;
const staleRevision = "The skill revision is no longer active. Read the skill again.";
const archivedName =
	"That skill name is archived. Restore it from /skills archived before editing.";
const skillName = z
	.string()
	.max(MAX_SKILL_NAME_LENGTH)
	.regex(/^[a-z][a-z0-9-]*$/u);
export const skillRevisionSchema = z.object({
	name: skillName.refine((name) => !containsCredential(name)),
	revision: z.uuid(),
});
export type SkillRevision = z.infer<typeof skillRevisionSchema>;
export const skillReferencePath = z
	.string()
	.max(120)
	.regex(/^references\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:md|txt)$/u);
const referencesSchema = z
	.array(
		z.object({
			path: skillReferencePath,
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
const proposalReason = z.string().trim().min(1).max(240);
const draftSchema = z.object({
	name: skillName,
	description: z.string().trim().min(1).max(120),
	body: procedure,
	reason: proposalReason,
	references: referencesSchema.optional(),
});
// The SDK advertises the pipe input on every turn. Validate each operation with the full union.
const skillRequest = z
	.object({
		operation: z.enum(["list", "read", "read_reference", "propose", "patch"]),
		name: z.string().optional(),
		description: z.string().optional(),
		body: z.string().optional(),
		reason: z.string().optional(),
		references: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
		revision: z.string().optional(),
		path: z.string().optional(),
		match: z.string().optional(),
		replacement: z.string().optional(),
	})
	.pipe(
		z.union([
			z.object({ operation: z.literal("list") }),
			z.object({ operation: z.literal("read"), name: skillName, revision: z.uuid().optional() }),
			z.object({
				operation: z.literal("read_reference"),
				name: skillName,
				revision: z.uuid(),
				path: skillReferencePath,
			}),
			draftSchema.extend({ operation: z.literal("propose"), revision: z.uuid().optional() }),
			z.object({
				operation: z.literal("patch"),
				name: skillName,
				revision: z.uuid(),
				path: skillReferencePath.optional(),
				match: z.string().min(1).max(MAX_FILE_CHARS),
				replacement: z.string().max(MAX_FILE_CHARS),
				reason: proposalReason,
			}),
		]),
	);
const skillToolSchema = z.object({ request: skillRequest });

export function pinReportSkillRead(input: unknown, skill: SkillRevision) {
	const { data } = skillToolSchema.safeParse(input);
	const request = data?.request;
	if (
		(request?.operation === "read" || request?.operation === "read_reference") &&
		request.name === skill.name
	) {
		if (request.revision !== undefined && request.revision !== skill.revision) {
			return {
				action: "substitute" as const,
				output: { error: "Use the revision attached to this scheduled report." },
			};
		}
		return { action: "allow" as const, input: { request: { ...request, ...skill } } };
	}
}

type Draft = z.infer<typeof draftSchema>;
type Patch = Extract<z.infer<typeof skillRequest>, { operation: "patch" }>;
type SkillVersion = { name: string; id: string };
type SkillPair = [SkillVersion, SkillVersion];
export type SkillRepositorySource = { url: string; fingerprint: string };
export type RepositorySkillRevision = SkillVersion & { repository: SkillRepositorySource };
type ImportedSkill = { text: string; reason: string; repository?: SkillRepositorySource };
type Revision = {
	id: string;
	name: string;
	parent?: string;
	draft?: Draft;
	restoredFrom?: string;
	archived?: true;
	archivedSources?: SkillPair;
	repository?: SkillRepositorySource;
};
type Pending = {
	id: string;
	base?: string;
	draft: Draft;
	editTarget?: string;
	sources?: SkillPair;
	repository?: SkillRepositorySource;
};
type LoadedSkill = { revision: Revision; contentId: string; draft: Draft };
type State = { revisions: Array<Revision>; pending: Array<Pending> };
type Lifecycle = { from: string; id: string; archived: boolean };
type Usage = { useCount: number; lastUsedAt?: number; pinned: boolean };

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

function latest(state: State) {
	return Array.from(new Map(state.revisions.map((revision) => [revision.name, revision])).values());
}

function archivedSkills(state: State) {
	return latest(state)
		.filter(({ archived }) => archived)
		.map(({ id, name }) => ({ id, name: credentialFreeName(name) }));
}

function contentRevision(state: State, revision?: Revision) {
	if (!revision?.restoredFrom) {
		return revision;
	}
	return state.revisions.find(
		(entry) => entry.id === revision.restoredFrom && entry.name === revision.name,
	);
}

function activeDraft(state: State, revision?: Revision) {
	return revision?.archived ? undefined : contentRevision(state, revision)?.draft;
}

function archivedSource({ revision, contentId }: LoadedSkill): Revision {
	return {
		id: crypto.randomUUID(),
		name: revision.name,
		parent: revision.id,
		restoredFrom: contentId,
		archived: true,
	};
}

function skillTerms({ name, description }: Draft) {
	return new Set(
		`${name} ${description}`
			.normalize("NFKC")
			.toLowerCase()
			.match(/[\p{L}\p{N}]{3,}/gu),
	);
}

function overlaps(left: Set<string>, right: Set<string>) {
	const shared = [...left].filter((term) => right.has(term)).length;
	return shared >= 2 && shared * 2 >= left.size + right.size - shared;
}

function combinedDraft(name: string, left: Draft, right: Draft): Draft | { error: string } {
	const references = new Map<string, string>();
	for (const { path, content } of [...(left.references ?? []), ...(right.references ?? [])]) {
		if (references.has(path) && references.get(path) !== content) {
			return {
				error: `The reference ${path} differs between the skills. Resolve it in a source skill before consolidating.`,
			};
		}
		references.set(path, content);
	}
	if (references.size > 4) {
		return { error: "A combined skill can contain at most four references." };
	}
	const description =
		left.description === right.description
			? left.description.slice(0, 120)
			: `${left.description.slice(0, 58)} / ${right.description.slice(0, 58)}`;
	return {
		name,
		description,
		body:
			left.body === right.body
				? left.body
				: `## ${left.name}\n\n${left.body}\n\n## ${right.name}\n\n${right.body}`,
		reason: `Consolidate ${left.name} and ${right.name}.`,
		references: Array.from(references, ([path, content]) => ({ path, content })),
	};
}

function patchedDraft(state: State, { name, revision, path, match, replacement, reason }: Patch) {
	const active = current(state, name);
	const draft = activeDraft(state, active);
	if (!draft) {
		return { error: "No active skill by that name." };
	}
	if (active?.id !== revision) {
		return { error: staleRevision };
	}
	const reference = path && draft.references?.find((file) => file.path === path);
	if (path && !reference) {
		return { error: "No reference by that path in this skill." };
	}
	const text = reference ? reference.content : draft.body;
	const start = text.indexOf(match);
	if (start < 0 || text.indexOf(match, start + 1) >= 0) {
		return { error: "The match must occur exactly once in the target." };
	}
	if (match === replacement) {
		return { error: "The edit does not change the target." };
	}
	const updated = text.slice(0, start) + replacement + text.slice(start + match.length);
	return reference
		? {
				...draft,
				reason,
				references: draft.references?.map((file) =>
					file === reference ? { ...file, content: updated } : file,
				),
			}
		: { ...draft, reason, body: updated };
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
		const lifecycle = this.kv.get<Array<Lifecycle>>(LIFECYCLE_KEY);
		if (lifecycle?.length) {
			const changes = new Map(lifecycle.map((entry) => [entry.from, entry]));
			const changed = new Set<string>();
			state.revisions = state.revisions.map((revision) => {
				const change = changes.get(revision.id);
				if (!change) {
					return revision;
				}
				changed.add(revision.name);
				return {
					...revision,
					id: change.id,
					parent: undefined,
					archived: change.archived ? true : undefined,
				};
			});
			state.pending = state.pending.filter(({ draft }) => !changed.has(draft.name));
		}
		return state;
	}

	menu() {
		const state = this.state();
		return {
			pending: state.pending.map(({ id, draft }) => ({
				id,
				name: credentialFreeName(draft.name),
			})),
			active: this.active(state).map(({ id, name }) => ({ id, name: credentialFreeName(name) })),
			archived: archivedSkills(state),
		};
	}

	private usage(name: string): Usage {
		return this.kv.get<Usage>(USAGE_KEY_PREFIX + name) ?? { useCount: 0, pinned: false };
	}

	recordUse(name: string) {
		const usage = this.usage(name);
		this.kv.put(USAGE_KEY_PREFIX + name, {
			...usage,
			useCount: usage.useCount + 1,
			lastUsedAt: Date.now(),
		} satisfies Usage);
	}

	usageMenu() {
		const now = Date.now();
		return this.active(this.state())
			.filter((draft) => !draftRefusal(draft))
			.map(({ id, name }) => {
				const usage = this.usage(name);
				return {
					id,
					name,
					...usage,
					stale:
						!usage.pinned &&
						usage.lastUsedAt !== undefined &&
						now - usage.lastUsedAt >= STALE_AFTER_MS,
				};
			});
	}

	private active(state: State) {
		return latest(state).flatMap((revision) => {
			const draft = activeDraft(state, revision);
			return draft ? [{ ...draft, id: revision.id }] : [];
		});
	}

	/** Names the active skills in the prompt, so that the model reads one when a task fits. */
	catalog() {
		const lines = this.active(this.state())
			.filter((draft) => !draftRefusal(draft))
			.map(({ name, description }) => `- ${name}: ${description}`);
		return lines.length > 0
			? [
					"The owner approved these skills. Read one with `skills` before a task it fits.",
					...lines,
				].join("\n")
			: "";
	}

	readBoundSkill({ name, revision: id }: SkillRevision) {
		const state = this.state();
		const revision = current(state, name);
		if (revision?.archived) {
			return { error: "The attached skill is archived." };
		}
		const draft = activeDraft(state, revision);
		if (!draft) {
			return { error: "The attached skill is missing." };
		}
		if (revision?.id !== id) {
			return { error: "The attached skill revision is no longer active." };
		}
		if (draft.name !== name || !draftSchema.safeParse(draft).success || draftRefusal(draft)) {
			return { error: "The attached skill failed its safety check." };
		}
		return { name, procedure: draft.body, references: draft.references ?? [] };
	}

	readReportSkill(binding: SkillRevision) {
		const skill = this.readBoundSkill(binding);
		return skill.error !== undefined
			? { error: skill.error }
			: { procedure: skill.procedure, references: skill.references.map(({ path }) => path) };
	}

	tool() {
		return tool({
			description:
				"Read by name or require a specific revision. read_reference uses revision and path from read. propose replaces the skill. patch uses name, revision, exact match, replacement, reason and optional path. Owner approval required. Store personal facts and preferences in Second Brain.",
			inputSchema: skillToolSchema,
			execute: ({ request }) => {
				const state = this.state();
				if (request.operation === "list") {
					return this.active(state)
						.filter((draft) => !draftRefusal(draft))
						.map(({ name, description, id }) => ({
							name,
							description,
							revision: id,
						}));
				}
				if (request.operation === "read" || request.operation === "read_reference") {
					const revision = current(state, request.name);
					const draft = activeDraft(state, revision);
					if (!revision || !draft) {
						return { error: "No active skill by that name." };
					}
					const refusal = draftRefusal(draft);
					if (refusal) {
						return { error: refusal };
					}
					if (request.revision !== undefined && revision.id !== request.revision) {
						return { error: staleRevision };
					}
					if (request.operation === "read_reference") {
						const file = draft.references?.find(({ path }) => path === request.path);
						return file
							? { revision: revision.id, path: file.path, content: file.content }
							: { error: "No reference by that path in this skill." };
					}
					const paths = draft.references?.map(({ path }) => path);
					this.recordUse(request.name);
					return {
						revision: revision.id,
						procedure: draft.body,
						...(paths?.length ? { references: paths } : null),
					};
				}
				if (request.operation === "propose") {
					const revision = current(state, request.name);
					if (revision?.archived) {
						return { error: archivedName };
					}
					if (request.revision !== undefined && revision?.id !== request.revision) {
						return { error: staleRevision };
					}
				}
				const draft =
					request.operation === "patch"
						? patchedDraft(state, request)
						: {
								name: request.name,
								description: request.description,
								body: request.body,
								reason: request.reason,
								references: request.references,
							};
				if ("error" in draft) {
					return { error: draft.error };
				}
				const refusal = draftRefusal(draft);
				if (refusal) {
					return { error: refusal };
				}
				const editTarget =
					request.operation === "patch" ? (request.path ?? "instructions") : undefined;
				const id = this.propose(state, draft, { editTarget });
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
		return this.importProposal(
			async () => {
				try {
					const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
					const text = new TextDecoder().decode(await boundedBody(response, MAX_FILE_CHARS * 4));
					return {
						text,
						reason: `The owner added ${url.href}. Only this file is imported, not files it refers to.`,
					};
				} catch {
					return { error: "I couldn't read that file. It may be missing or too large." };
				}
			},
			{ stale: "The skill changed during the download. Run /skills add again." },
		);
	}

	repositorySkill(name: string): RepositorySkillRevision | { error: string } {
		const state = this.state();
		const revision = skillName.safeParse(name).success ? current(state, name) : undefined;
		const content = contentRevision(state, revision);
		if (!revision || revision.archived || !content?.draft || draftRefusal(content.draft)) {
			return { error: "Use /learn refresh NAME with an active skill from /skills usage." };
		}
		if (!content.repository) {
			return {
				error: "This revision has no repository source. Use /learn with a raw GitHub SKILL.md URL.",
			};
		}
		return { name, id: revision.id, repository: content.repository };
	}

	async importProposal(
		load: () => Promise<ImportedSkill | { error: string }>,
		options: {
			stale: string;
			sourceChanged?: () => boolean;
			scan?: (text: string) => string | undefined;
			backgroundReview?: boolean;
			refresh?: RepositorySkillRevision;
		},
	) {
		const beforeImport = new Map(latest(this.state()).map(({ name, id }) => [name, id]));
		const source = await load();
		if (options.sourceChanged?.()) {
			return "The learning source changed. Run /learn again.";
		}
		if ("error" in source) {
			return source.error;
		}
		const { text, reason, repository } = source;
		const sourceRefused = options.scan?.(text);
		if (sourceRefused) {
			return sourceRefused;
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
		const { refresh } = options;
		if (refresh && name !== refresh.name) {
			return "The repository skill name changed. Use /learn with the raw URL to review it as a separate skill.";
		}
		if (!skillName.safeParse(name).success || text.length > MAX_FILE_CHARS || !body.trim()) {
			return `A skill needs instructions, at most ${MAX_FILE_CHARS} characters, and a name of lowercase letters, digits and hyphens.`;
		}
		const draft = {
			name,
			description,
			body: body.trim(),
			reason: refresh ? "Repository update requested with /learn refresh." : reason,
		};
		const refusal =
			draftRefusal(draft) ?? options.scan?.([name, description, body, reason].join("\n"));
		if (refusal) {
			return refusal;
		}
		const state = this.state();
		const revision = current(state, name);
		if (beforeImport.get(name) !== revision?.id || (refresh && refresh.id !== revision?.id)) {
			return options.stale;
		}
		if (revision?.archived) {
			return archivedName;
		}
		if (refresh) {
			if (repository?.url !== refresh.repository.url) {
				return "The repository source is unavailable. Check the raw GitHub SKILL.md URL.";
			}
			if (repository.fingerprint === refresh.repository.fingerprint) {
				return `The repository file for ${name} is unchanged.`;
			}
		}
		const reviewKey = "skill-review:proposed";
		const reviewed = options.backgroundReview ? (this.kv.get<Array<string>>(reviewKey) ?? []) : [];
		if (options.backgroundReview) {
			const terms = skillTerms(draft);
			const existing = [...this.active(state), ...state.pending.map((entry) => entry.draft)];
			if (
				revision ||
				reviewed.includes(name) ||
				existing.some(
					(other) =>
						other.name === name || other.body === draft.body || overlaps(terms, skillTerms(other)),
				)
			) {
				return "A similar skill was already proposed.";
			}
		}
		const id = this.propose(state, draft, repository ? { repository } : undefined);
		if (id && options.backgroundReview) {
			this.kv.put(reviewKey, [...reviewed.slice(-127), name]);
		}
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
		this.kv.delete(LIFECYCLE_KEY);
		return true;
	}

	private propose(
		state: State,
		draft: Draft,
		details?: Pick<Pending, "editTarget" | "sources" | "repository">,
	) {
		const revisionsNeeded = details?.sources ? 3 : 1;
		if (
			state.pending.length >= 10 ||
			state.revisions.length + revisionsNeeded > MAX_APPROVAL_RECORDS
		) {
			return;
		}
		const id = crypto.randomUUID();
		state.pending.push({ id, base: current(state, draft.name)?.id, draft, ...details });
		return this.save(state) ? id : undefined;
	}

	private findOverlaps(state: State) {
		const eligible = this.active(state)
			.filter((draft) => !this.usage(draft.name).pinned && !draftRefusal(draft))
			.toSorted((left, right) => left.name.localeCompare(right.name, "en"))
			.map((draft) => ({ ...draft, terms: skillTerms(draft) }));
		const pairs: Array<string> = [];
		for (const [index, left] of eligible.entries()) {
			for (const right of eligible.slice(index + 1)) {
				if (overlaps(left.terms, right.terms)) {
					pairs.push(
						`${left.name} + ${right.name}\n/skills consolidate ${left.id} ${right.id} NEW_NAME`,
					);
				}
				if (pairs.length === MAX_OVERLAPS) {
					break;
				}
			}
			if (pairs.length === MAX_OVERLAPS) {
				break;
			}
		}
		return pairs.length
			? [
					"Potential overlaps. Replace NEW_NAME with the name of the combined skill.",
					...pairs,
				].join("\n\n")
			: "No overlapping active skills found among unpinned skills.";
	}

	private consolidationSources(state: State, sources: SkillPair) {
		const load = ({ name, id }: SkillVersion): LoadedSkill | { error: string } => {
			const revision = current(state, name);
			const content = contentRevision(state, revision);
			if (revision?.id !== id || revision.archived || !content?.draft) {
				return { error: "A source skill changed. Run /skills overlaps to find current revisions." };
			}
			if (this.usage(name).pinned) {
				return { error: "A source skill is pinned. Choose two unpinned skills." };
			}
			const refusal = draftRefusal(content.draft);
			return refusal
				? { error: refusal }
				: { revision, contentId: content.id, draft: content.draft };
		};
		const left = load(sources[0]);
		if ("error" in left) {
			return left;
		}
		const right = load(sources[1]);
		return "error" in right ? right : { left, right };
	}

	private proposeConsolidation(state: State, first?: string, second?: string, name?: string) {
		if (!first || !second || !name) {
			return "Use /skills consolidate FIRST_REVISION SECOND_REVISION NEW_NAME. Find revisions with /skills overlaps.";
		}
		if (!skillName.safeParse(name).success) {
			return "Choose a new skill name using lowercase letters, digits, and hyphens. Start with a letter and use at most 64 characters.";
		}
		if (first === second) {
			return "Choose two different active skill revisions.";
		}
		if (current(state, name) || state.pending.some(({ draft }) => draft.name === name)) {
			return "That skill name is already in use. Choose a new name.";
		}
		const active = latest(state);
		const left = active.find(({ id, archived }) => id === first && !archived);
		const right = active.find(({ id, archived }) => id === second && !archived);
		if (!left || !right) {
			return "Use two active revision IDs from /skills overlaps or /skills usage.";
		}
		const sources: SkillPair = [
			{ name: left.name, id: first },
			{ name: right.name, id: second },
		];
		const loaded = this.consolidationSources(state, sources);
		if ("error" in loaded) {
			return loaded.error;
		}
		const draft = combinedDraft(name, loaded.left.draft, loaded.right.draft);
		if ("error" in draft) {
			return draft.error;
		}
		const refusal = draftRefusal(draft);
		if (refusal) {
			return refusal;
		}
		const id = this.propose(state, draft, { sources });
		return id
			? `Consolidation proposed. Use /skills review ${id}.`
			: "Skill proposal or revision capacity reached.";
	}

	private approveConsolidation(state: State, proposal: Pending, sources: SkillPair) {
		const loaded = this.consolidationSources(state, sources);
		if ("error" in loaded) {
			return `${loaded.error} Use /skills reject ${proposal.id}.`;
		}
		if (state.revisions.length + 3 > MAX_APPROVAL_RECORDS) {
			return "Skill revision capacity reached.";
		}
		const left = archivedSource(loaded.left);
		const right = archivedSource(loaded.right);
		const { id, draft } = proposal;
		state.revisions.push(left, right, {
			id,
			name: draft.name,
			draft,
			archivedSources: [
				{ name: left.name, id: left.id },
				{ name: right.name, id: right.id },
			],
		});
		state.pending = state.pending.filter(
			(entry) =>
				entry.id !== id && entry.draft.name !== left.name && entry.draft.name !== right.name,
		);
		return this.save(state)
			? `Activated ${draft.name} and archived ${left.name} and ${right.name}. Use /skills undo ${id} to restore both originals.`
			: "Skill revision capacity reached.";
	}

	private undoConsolidation(state: State, revision: Revision, sources: SkillPair) {
		if (this.usage(revision.name).pinned) {
			return "The combined skill is pinned. Unpin it in /skills usage before undoing consolidation.";
		}
		if (state.revisions.length + 3 > MAX_REVISION_RECORDS) {
			return "Skill revision capacity reached.";
		}
		const restored: Array<Revision> = [];
		for (const { name, id } of sources) {
			const archived = current(state, name);
			const content = contentRevision(state, archived);
			if (archived?.id !== id || !archived.archived || !content?.draft) {
				return "One of the original skills changed after consolidation. Undo would overwrite that change.";
			}
			const refusal = draftRefusal(content.draft);
			if (refusal) {
				return refusal;
			}
			const original = state.revisions.find(({ id }) => id === archived.parent);
			restored.push({
				id: crypto.randomUUID(),
				name,
				parent: original?.parent,
				restoredFrom: content.id,
			});
		}
		state.revisions.push(...restored, { id: crypto.randomUUID(), name: revision.name });
		return this.save(state, false)
			? `Restored ${sources[0].name} and ${sources[1].name}. Deactivated ${revision.name}.`
			: "Skill revision capacity reached.";
	}

	private changeLifecycle(state: State, action: "archive" | "restore", id: string) {
		const revision = latest(state).find((entry) => entry.id === id);
		const draft = contentRevision(state, revision)?.draft;
		const archive = action === "archive";
		if (!revision || !draft || Boolean(revision.archived) === archive) {
			return archive
				? "Use the active revision ID to archive that skill."
				: "Use an archived revision ID from /skills archived.";
		}
		const refusal = !archive && draftRefusal(draft);
		if (refusal) {
			return refusal;
		}
		// Replace the same revision slot so archiving cannot consume reserved undo space.
		const lifecycle = this.kv.get<Array<Lifecycle>>(LIFECYCLE_KEY) ?? [];
		const previous = lifecycle.find((entry) => entry.id === id);
		if (!previous && lifecycle.length >= MAX_REVISION_RECORDS) {
			return "Skill revision capacity reached.";
		}
		const change = { from: previous?.from ?? id, id: crypto.randomUUID(), archived: archive };
		this.kv.put(LIFECYCLE_KEY, [...lifecycle.filter((entry) => entry !== previous), change]);
		const name = credentialFreeName(revision.name);
		return archive
			? `Archived ${name}. Use /skills restore ${change.id} to restore it.`
			: `Restored ${name} as revision ${change.id}.`;
	}

	ownerCommand(command: string): string {
		const [, action, id, extra, name, trailing] = command.trim().split(/\s+/u);
		if (action === "usage" && !id) {
			return (
				this.usageMenu()
					.map(({ id, name, useCount, lastUsedAt, pinned, stale }) =>
						[
							name,
							`Uses ${useCount}`,
							lastUsedAt === undefined
								? "No recorded use"
								: `Last used ${new Date(lastUsedAt).toISOString().slice(0, 19).replace("T", " ")} UTC`,
							...(pinned ? ["Pinned"] : stale ? ["Stale"] : []),
							`/skills ${pinned ? "unpin" : "pin"} ${id}`,
						].join("\n"),
					)
					.join("\n\n") || "No active skills."
			);
		}
		const state = this.state();
		if (action === "overlaps" && !id) {
			return this.findOverlaps(state);
		}
		if (action === "consolidate" && !trailing) {
			return this.proposeConsolidation(state, id, extra, name);
		}
		if (action === "archived" && !id) {
			return (
				archivedSkills(state)
					.map(({ id, name }) => `${name} ${id}`)
					.join("\n") || "No archived skills."
			);
		}
		if (action === "pending" && !id) {
			return (
				state.pending
					.map(({ id, draft }) => `${credentialFreeName(draft.name)} ${id}`)
					.join("\n") || "No pending proposals."
			);
		}
		if (!id || extra) {
			return "Use /skills overlaps, /skills usage, /skills pin REVISION, /skills unpin REVISION, /skills pending, /skills add URL, /skills review ID, /skills approve ID, /skills reject ID, /skills undo REVISION, /skills archive REVISION, /skills archived, or /skills restore REVISION.";
		}

		if (action === "pin" || action === "unpin") {
			const revision = latest(state).find((entry) => entry.id === id);
			const draft = activeDraft(state, revision);
			if (!draft || draftRefusal(draft)) {
				return "Use an active revision ID from /skills usage.";
			}
			const pinned = action === "pin";
			this.kv.put(USAGE_KEY_PREFIX + draft.name, { ...this.usage(draft.name), pinned });
			return `${pinned ? "Pinned" : "Unpinned"} ${draft.name}.`;
		}

		if (action === "archive" || action === "restore") {
			return this.changeLifecycle(state, action, id);
		}

		if (action === "undo") {
			const revision = state.revisions.find((revision) => revision.id === id);
			if (!revision || current(state, revision.name)?.id !== id || !activeDraft(state, revision)) {
				return "Use the active revision ID to undo that skill.";
			}
			const sources = contentRevision(state, revision)?.archivedSources;
			if (sources) {
				return this.undoConsolidation(state, revision, sources);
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
		const { draft, base, editTarget, sources, repository } = proposal;
		if (action === "review" || action === "approve") {
			const refusal = draftRefusal(draft);
			if (refusal) {
				return `${refusal} Use /skills reject ${id}.`;
			}
			if (action === "review" && sources) {
				const loaded = this.consolidationSources(state, sources);
				if ("error" in loaded) {
					return `${loaded.error} Use /skills reject ${id}.`;
				}
			}
		}
		if (action === "review") {
			return [
				`Proposal ${id}`,
				draft.name,
				draft.description,
				draft.reason,
				...(repository ? [repository.url, `SHA-256 ${repository.fingerprint}`] : []),
				...(sources
					? [
							"Approval activates the combined skill and archives these two originals. Undo restores both originals.",
							...sources.map(({ name, id }) => `${name} ${id}`),
						]
					: []),
				...(editTarget ? [`Edit target: ${editTarget}`] : []),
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
			if (sources) {
				return this.approveConsolidation(state, proposal, sources);
			}
			if (state.revisions.length >= MAX_APPROVAL_RECORDS) {
				return "Skill revision capacity reached.";
			}
			state.revisions.push({ id, name: draft.name, parent: base, draft, repository });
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
