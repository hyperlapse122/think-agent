import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { EventLog } from "../src/events.ts";
import { migrate } from "../src/migrate.ts";
import { fakeTelegram, resetFakes } from "./harness.ts";

resetFakes();

it("moves the first releases' events and plans, and can run twice", async () => {
	const sent = fakeTelegram();
	const assistant = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(assistant, async (instance, { storage }) => {
		const { kv } = storage;
		const events = new EventLog(storage.sql);
		const expires = Date.now() + 1000;
		for (let run = 0; run < 2; run++) {
			kv.delete("migrated:background-v1");
			kv.put("owner-event-receipts", [
				{ id: "waiting", expires, text: "Backup done" },
				{ id: "sent", expires },
			]);
			kv.put("background-plan:1", { id: "1", goal: "Plan a trip", status: "active", tasks: [] });
			kv.put("active-background-plan", "1");
			kv.put("reminder-delivery:1", { time: 1, claimed: true });
			await migrate(instance, storage, events);
		}
		expect(Array.from(kv.list({ prefix: "background-plan:" }))).toEqual([]);
		expect(kv.get("owner-event-receipts")).toBeUndefined();
		const file = await instance.workspace.fs.readFile("/workspace/background-plans.json");
		expect(await new Response(file).text()).toContain("Plan a trip");
	});
	expect(await assistant.enqueueOwnerEvent({ id: "sent", text: "x", mode: "notify" })).toBe(200);
	await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5000 });
	expect(sent.join()).toContain("Event: Backup done");
	expect(sent.join()).toContain("Plan a trip");
});
