import { tool } from "ai";
import { z } from "zod";

const KEY = "skills:v1";
const skillName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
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

function current(state: State, name: string) {
	return state.revisions.findLast((revision) => revision.name === name);
}

export class Skills {
	constructor(private kv: SyncKvStorage) {}

	private state(): State {
		return this.kv.get<State>(KEY) ?? { revisions: [], pending: [] };
	}

	private active() {
		const latest = new Map(this.state().revisions.map((revision) => [revision.name, revision]));
		return Array.from(latest.values()).flatMap(({ draft, id }) =>
			draft ? [{ ...draft, id }] : [],
		);
	}

	/** Names the active skills in the prompt, so that the model reads one when a task fits. */
	catalog() {
		const lines = this.active().map(({ name, description }) => `- ${name}: ${description}`);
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
					return this.active().map(({ name, description, id }) => ({
						name,
						description,
						revision: id,
					}));
				}
				if (request.operation === "read") {
					const revision = current(state, request.name);
					return revision?.draft
						? { revision: revision.id, procedure: revision.draft.body }
						: { error: "No active skill by that name." };
				}
				if (state.pending.length >= 10 || state.revisions.length >= 64) {
					return { error: "Skill proposal or revision capacity reached." };
				}
				const { name, description, body, reason } = request;
				const id = crypto.randomUUID();
				state.pending.push({
					id,
					base: current(state, name)?.id,
					draft: { name, description, body, reason },
				});
				this.kv.put(KEY, state);
				return { pending: id, review: `/skills review ${id}` };
			},
		});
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
			return "Use /skills pending, /skills review ID, /skills approve ID, /skills reject ID, or /skills undo REVISION.";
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
