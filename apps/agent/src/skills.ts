import { parseSkill } from "agents/skills";
import { tool } from "ai";
import { z } from "zod";
import { blockedInstruction, INSTRUCTION_BLOCKED } from "./instruction-scan.ts";
import { boundedBody } from "./owner-media.ts";

const KEY = "skills:v1";
const skillName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const MAX_FILE_CHARS = 20_000;
// All skills share one stored value, which must stay below 2 MB.
const MAX_STATE_CHARS = 600_000;
const draftSchema = z.object({
	name: skillName,
	description: z.string().trim().min(1).max(120),
	body: z.string().trim().min(1).max(1200),
	reason: z.string().trim().min(1).max(240),
});
type Draft = z.infer<typeof draftSchema>;
type Revision = { id: string; name: string; parent?: string; draft?: Draft };
type Pending = { id: string; base?: string; draft: Draft };
type State = { revisions: Array<Revision>; pending: Array<Pending> };

function blockedDraft({ name, description, body }: Draft) {
	return blockedInstruction([name, description, body].join("\n"));
}

function current(state: State, name: string) {
	return state.revisions.findLast((revision) => revision.name === name);
}

export class Skills {
	constructor(private kv: SyncKvStorage) {}

	private state(): State {
		return this.kv.get<State>(KEY) ?? { revisions: [], pending: [] };
	}

	menu() {
		return { pending: this.state().pending, active: this.active() };
	}
	private active() {
		const latest = new Map(this.state().revisions.map((revision) => [revision.name, revision]));
		return Array.from(latest.values()).flatMap(({ draft, id }) =>
			draft ? [{ ...draft, id }] : [],
		);
	}

	/** Names the active skills in the prompt, so that the model reads one when a task fits. */
	catalog() {
		const lines = this.active()
			.filter((draft) => !blockedDraft(draft))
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
				"List or read active owner-approved procedures. Propose a complete procedure or improvement for owner review. Store personal facts and preferences in Second Brain.",
			inputSchema: z.object({
				request: z.union([
					z.object({ operation: z.literal("list") }),
					z.object({ operation: z.literal("read"), name: skillName }),
					draftSchema.extend({ operation: z.literal("propose") }),
				]),
			}),
			execute: ({ request }) => {
				const state = this.state();
				if (request.operation === "list") {
					return this.active()
						.filter((draft) => !blockedDraft(draft))
						.map(({ name, description, id }) => ({
							name,
							description,
							revision: id,
						}));
				}
				if (request.operation === "read") {
					const revision = current(state, request.name);
					if (revision?.draft && blockedDraft(revision.draft)) {
						return { error: INSTRUCTION_BLOCKED };
					}
					return revision?.draft
						? { revision: revision.id, procedure: revision.draft.body }
						: { error: "No active skill by that name." };
				}
				if (this.isFull(state)) {
					return { error: "Skill proposal or revision capacity reached." };
				}
				const { name, description, body, reason } = request;
				const draft = { name, description, body, reason };
				if (blockedDraft(draft) || blockedInstruction(reason)) {
					return { error: INSTRUCTION_BLOCKED };
				}
				const id = this.propose(state, draft);
				return { pending: id, review: `/skills review ${id}` };
			},
		});
	}

	/** Proposes the skill in a `SKILL.md` file. It takes effect only after the owner approves it. */
	async add(address: string) {
		const url = URL.parse(address);
		if (url?.protocol !== "https:" || url.username || url.password) {
			return "Use /skills add URL, with the https address of a raw SKILL.md file.";
		}
		let text: string;
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
			text = new TextDecoder().decode(await boundedBody(response, MAX_FILE_CHARS * 4));
		} catch {
			return "I couldn't read that file. It may be missing or too large.";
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
		if (blockedDraft(draft)) {
			return INSTRUCTION_BLOCKED;
		}
		// Read after the download, during which another proposal can arrive.
		const state = this.state();
		if (this.isFull(state, text.length)) {
			return "Skill proposal or revision capacity reached.";
		}
		const id = this.propose(state, draft);
		return this.ownerCommand(`/skills review ${id}`);
	}

	private isFull(state: State, extra = 0) {
		return (
			state.pending.length >= 10 ||
			state.revisions.length >= 64 ||
			JSON.stringify(state).length + extra > MAX_STATE_CHARS
		);
	}

	private propose(state: State, draft: Draft) {
		const id = crypto.randomUUID();
		state.pending.push({ id, base: current(state, draft.name)?.id, draft });
		this.kv.put(KEY, state);
		return id;
	}

	ownerCommand(command: string) {
		const [, action, id, extra] = command.trim().split(/\s+/);
		const state = this.state();
		if (action === "pending" && !id) {
			return (
				state.pending.map(({ id, draft }) => `${draft.name} ${id}`).join("\n") ||
				"No pending proposals."
			);
		}
		if (!id || extra) {
			return "Use /skills pending, /skills add URL, /skills review ID, /skills approve ID, /skills reject ID, or /skills undo REVISION.";
		}

		if (action === "undo") {
			const revision = state.revisions.find((revision) => revision.id === id);
			if (!revision || current(state, revision.name)?.id !== id || !revision.draft) {
				return "Use the active revision ID to undo that skill.";
			}
			if (state.revisions.length >= 128) {
				return "Skill revision capacity reached.";
			}
			const previous = state.revisions.find((entry) => entry.id === revision.parent);
			if (previous?.draft && blockedDraft(previous.draft)) {
				return INSTRUCTION_BLOCKED;
			}
			const restored = {
				id: crypto.randomUUID(),
				name: revision.name,
				parent: previous?.parent,
				draft: previous?.draft,
			};
			state.revisions.push(restored);
			this.kv.put(KEY, state);
			return restored.draft
				? `Restored ${revision.name} as revision ${restored.id}.`
				: `Deactivated ${revision.name}.`;
		}

		const proposal = state.pending.find((proposal) => proposal.id === id);
		if (!proposal) {
			return "That proposal is no longer pending.";
		}
		const { draft, base } = proposal;
		if (
			(action === "review" || action === "approve") &&
			(blockedDraft(draft) || blockedInstruction(draft.reason))
		) {
			return `${INSTRUCTION_BLOCKED} Use /skills reject ${id}.`;
		}
		if (action === "review") {
			return [
				`Proposal ${id}`,
				draft.name,
				draft.description,
				draft.reason,
				draft.body,
				`/skills approve ${id}`,
				`/skills reject ${id}`,
			].join("\n\n");
		}
		if (action === "approve") {
			if (current(state, draft.name)?.id !== base) {
				return "The skill changed since this proposal. Reject it and request a new proposal.";
			}
			if (state.revisions.length >= 64) {
				return "Skill revision capacity reached.";
			}
			state.revisions.push({ id, name: draft.name, parent: base, draft });
		} else if (action !== "reject") {
			return "Use /skills review ID, /skills approve ID, or /skills reject ID.";
		}
		state.pending = state.pending.filter((proposal) => proposal.id !== id);
		this.kv.put(KEY, state);
		return action === "approve"
			? `Activated ${draft.name} as revision ${id}.`
			: "Rejected proposal.";
	}
}
