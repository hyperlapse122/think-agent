import { z } from "zod";

export const MAX_EXECUTIONS = 32;
const EVIDENCE_KEY = "delegated-tool-evidence";

export const evidenceSchema = z.object({
	calls: z
		.array(
			z.object({
				tool: z.string().regex(/^[a-z_]{1,64}$/u),
				outcome: z.enum(["succeeded", "failed", "unfinished"]),
			}),
		)
		.max(MAX_EXECUTIONS),
	truncated: z.boolean(),
});
export type ToolEvidence = z.infer<typeof evidenceSchema>;

export class DelegatedToolEvidence {
	constructor(
		private kv: DurableObjectStorage["kv"],
		private key = EVIDENCE_KEY,
	) {}

	reset() {
		this.kv.put<ToolEvidence>(this.key, { calls: [], truncated: false });
	}

	read() {
		return this.kv.get<ToolEvidence>(this.key) ?? null;
	}

	record = (tool: string) => {
		const evidence = this.read();
		if (!evidence) {
			return;
		}
		const index = evidence.calls.length;
		if (index >= MAX_EXECUTIONS) {
			if (!evidence.truncated) {
				this.kv.put(this.key, { ...evidence, truncated: true });
			}
			return;
		}
		evidence.calls.push({ tool, outcome: "unfinished" });
		this.kv.put(this.key, evidence);
		return (succeeded: boolean) => {
			const current = this.read();
			if (current?.calls[index]?.tool === tool) {
				current.calls[index].outcome = succeeded ? "succeeded" : "failed";
				this.kv.put(this.key, current);
			}
		};
	};
}
