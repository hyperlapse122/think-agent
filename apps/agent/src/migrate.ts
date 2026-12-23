import type { Assistant } from "./assistant.ts";
import type { EventLog } from "./events.ts";

const MIGRATED_KEY = "migrated:background-v1";
const EVENT_RECEIPTS_KEY = "owner-event-receipts";
const PLAN_PREFIX = "background-plan:";
const EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;

type OldReceipt = { id: string; expires: number; text?: string };
type OldPlan = { id: string; goal: string; status: string };

/**
 * Moves what the first releases kept in single keys: queued events go to the deliveries, and plans
 * become files. Every step can run again after a restart.
 */
export async function migrate(
	assistant: Pick<Assistant, "tell" | "workspace" | "listSchedules" | "cancelSchedule">,
	{ kv }: DurableObjectStorage,
	events: EventLog,
) {
	if (kv.get(MIGRATED_KEY)) {
		return;
	}
	for (const { id, expires, text } of kv.get<Array<OldReceipt>>(EVENT_RECEIPTS_KEY) ?? []) {
		if (text) {
			await assistant.tell({ key: `event:${id}`, kind: "event", text: `Event: ${text}` });
		}
		events.add(id, expires - EVENT_WINDOW_MS);
	}
	const plans = Array.from(kv.list<OldPlan>({ prefix: PLAN_PREFIX }), ([, plan]) => plan);
	if (plans.length > 0) {
		const path = "/workspace/background-plans.json";
		await assistant.workspace.fs.mkdir("/workspace", { recursive: true });
		await assistant.workspace.fs.writeFile(path, JSON.stringify(plans, null, 2));
		const open = plans.filter(({ status }) => status === "active" || status === "paused");
		if (open.length > 0) {
			await assistant.tell({
				key: "migration:plans",
				kind: "alert",
				text: `Background plans were replaced by delegated agents, so this plan stopped: ${open.map(({ goal }) => goal).join(", ")}. Its results are in ${path}.`,
			});
		}
	}
	for (const schedule of await assistant.listSchedules()) {
		if (schedule.callback === "deliverOwnerEvent" || schedule.callback === "advancePlan") {
			await assistant.cancelSchedule(schedule.id);
		}
	}
	for (const prefix of [PLAN_PREFIX, "reminder-delivery:"]) {
		for (const [key] of kv.list({ prefix })) {
			kv.delete(key);
		}
	}
	for (const key of [EVENT_RECEIPTS_KEY, "active-background-plan", "owner-operations:v1"]) {
		kv.delete(key);
	}
	kv.put(MIGRATED_KEY, true);
}
