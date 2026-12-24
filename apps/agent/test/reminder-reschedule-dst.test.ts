import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { command, fakeTelegram, resetFakes, toolResult } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("runs the new New York wall-clock time on both sides of the DST transition", async () => {
	const sent = fakeTelegram();
	const text = "Water the New York seedlings";
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-13T12:55:00Z") });
	try {
		const created = await toolResult(
			"schedule_reminder",
			{
				mode: "message",
				text,
				when: "every day at 08:00",
			},
			sent,
		);
		const id = /"id":"([^"]+)"/u.exec(created)?.[1] ?? "";
		expect(id).toMatch(/^recurring-/u);
		const stub = await getAgentByName(exports.Assistant, "main");
		const old = await runInDurableObject(stub, (agent) =>
			Boolean(agent.getScheduledTasks()[id]?.handler),
		);
		expect(old).toBe(true);
		expect(await command(`/reminders reschedule ${id} every day at 09:00`)).toContain(
			`Rescheduled ${id} for every day at 09:00 · America/New_York`,
		);
		await abortAllDurableObjects();
		const agent = await getAgentByName(exports.Assistant, "main");
		expect(await command("/reminders")).toContain(
			`${id} · Active reminder\n${text}\nevery day at 09:00 · America/New_York`,
		);
		vi.setSystemTime(new Date("2027-03-13T13:00:00Z"));
		await runDurableObjectAlarm(agent);
		expect(await command(`/status jobs ${id}`)).toContain("No recorded occurrences");

		for (const [index, due] of ["2027-03-13T14:00:00Z", "2027-03-14T13:00:00Z"].entries()) {
			vi.setSystemTime(new Date(due));
			expect(await runDurableObjectAlarm(agent)).toBe(true);
			await vi.waitFor(() =>
				expect(sent.filter((body) => body.includes(text))).toHaveLength(index + 1),
			);
			expect(await command(`/status jobs ${id}`)).toContain(`Due ${new Date(due).toISOString()}`);
		}
	} finally {
		vi.useRealTimers();
	}
});
