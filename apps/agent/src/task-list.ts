import { tool } from "ai";
import { z } from "zod";
import { containsCredential } from "./credential-filter.ts";
import { blockedInstruction } from "./instruction-scan.ts";

const KEY = "conversation:task-list";
const MAX_ITEMS = 12;
const MAX_TEXT = 160;
const labels = { pending: "Pending", in_progress: "In progress", done: "Done" };
const item = z.strictObject({
	text: z
		.string()
		.trim()
		.min(1)
		.max(MAX_TEXT)
		.refine((text) => !/[\p{Cc}\u2028\u2029]/u.test(text), "Use a single-line task label."),
	status: z.enum(["pending", "in_progress", "done"]),
});
const inputSchema = z.strictObject({
	update: z.strictObject({ revision: z.uuid(), items: z.array(item).max(MAX_ITEMS) }).optional(),
});

type Snapshot = {
	generation: string;
	revision: string;
	items: Array<z.infer<typeof item>>;
};

export function requestsTaskList(text: string) {
	return /\b(?:checklist|task list)\b|작업 목록|체크리스트/iu.test(text);
}

export class TaskList {
	constructor(private readonly kv: DurableObjectStorage["kv"]) {}

	private read() {
		return this.kv.get<Snapshot>(KEY);
	}

	hasOpenItems() {
		return this.read()?.items.some(({ status }) => status !== "done") ?? false;
	}

	progress() {
		const items = this.read()?.items ?? [];
		if (items.length === 0) {
			return "No task list. Ask me to keep a checklist for your work.";
		}
		const done = items.filter(({ status }) => status === "done").length;
		return [
			`${done} of ${items.length} done`,
			...items.map(({ status, text }) => `${labels[status]} · ${text}`),
		].join("\n");
	}

	clear() {
		this.kv.delete(KEY);
	}

	tool(allowed: () => Promise<boolean>) {
		const existing = this.read();
		const generation = existing?.generation ?? crypto.randomUUID();
		if (!existing) {
			this.kv.put<Snapshot>(KEY, { generation, revision: generation, items: [] });
		}
		return tool({
			description:
				"Keep this conversation's checklist. Read with {}. Replace items with update using the revision you read. Mark finished items done.",
			inputSchema,
			execute: async ({ update }, { abortSignal }) => {
				if (!(await allowed()) || abortSignal?.aborted) {
					return { error: "The task list is unavailable for this turn." };
				}
				// Read, compare and write synchronously after authorization.
				const current = this.read();
				if (current?.generation !== generation) {
					return { error: "The conversation was reset." };
				}
				if (!update) {
					return { revision: current.revision, items: current.items };
				}
				if (update.revision !== current.revision) {
					return { error: "The task list changed. Read it before updating." };
				}
				if (update.items.some(({ text }) => containsCredential(text) || blockedInstruction(text))) {
					return { error: "Use short task labels without credentials or instructions." };
				}
				const revision = crypto.randomUUID();
				this.kv.put<Snapshot>(KEY, { generation, revision, items: update.items });
				return { revision };
			},
		});
	}
}
