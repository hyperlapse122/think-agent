export const OPERATIONS_KEY = "owner-operations:v1";
const EVENT_LIMIT = 100;

export type AuditEvent =
	| { kind: "webhook"; outcome: "accepted" | "failed" }
	| { kind: "status" }
	| { kind: "model"; inputTokens: number; outputTokens: number };

type Entry = AuditEvent & { at: number };

function tokenCount(value: number | undefined) {
	return value !== undefined && Number.isSafeInteger(value) && value > 0
		? Math.min(value, 1_000_000_000)
		: 0;
}

export class Operations {
	constructor(private storage: DurableObjectStorage) {}

	record(event: AuditEvent) {
		try {
			this.storage.transactionSync(() => {
				const kv = this.storage.kv;
				const recent = kv.get<Array<Entry>>(OPERATIONS_KEY) ?? [];
				recent.push({ ...event, at: Date.now() });
				kv.put(OPERATIONS_KEY, recent.slice(-EVENT_LIMIT));
			});
		} catch {
			console.warn("Owner operations audit write failed");
		}
	}

	recordUsage(input: number | undefined, output: number | undefined) {
		this.record({
			kind: "model",
			inputTokens: tokenCount(input),
			outputTokens: tokenCount(output),
		});
	}

	status() {
		const recent = this.storage.kv.get<Array<Entry>>(OPERATIONS_KEY) ?? [];
		const usage = recent.filter((entry) => entry.kind === "model");
		const failed = recent.filter((entry) => entry.kind === "webhook" && entry.outcome === "failed");
		return [
			"Agent operations",
			`Retained events: ${recent.length}/${EVENT_LIMIT}`,
			`Webhook failures: ${failed.length}`,
			`Model completions: ${usage.length}`,
			`Reported input tokens: ${usage.reduce((total, entry) => total + entry.inputTokens, 0)}`,
			`Reported output tokens: ${usage.reduce((total, entry) => total + entry.outputTokens, 0)}`,
		].join("\n");
	}
}
