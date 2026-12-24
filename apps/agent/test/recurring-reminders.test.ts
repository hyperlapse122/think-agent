import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import type { Reminder } from "../src/reminders.ts";
import {
	command,
	deliver,
	fakeTelegram,
	model,
	resetFakes,
	toolResult,
	update,
} from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const cron = "0 0 1 1 *";
const local = "every day at 08:00";
const legacyId = "recurring-legacy";
const reminder = { mode: "message", text: "Water the seedlings" } as const satisfies Reminder;

async function legacyCron(payload: Reminder = reminder) {
	return runInDurableObject(await main(), (agent) =>
		agent.schedule(cron, "deliverReminder", payload),
	);
}

it("keeps the legacy UTC cron ID and history and skips overdue callbacks after resume", async () => {
	const sent = fakeTelegram();
	const job = await legacyCron();
	const now = Math.floor(Date.now() / 1000);
	const fire = async (time: number, copies = 1) =>
		runInDurableObject(await main(), (agent) =>
			Promise.all(
				Array.from({ length: copies }, () => agent.deliverReminder(reminder, { ...job, time })),
			),
		);
	await fire(now - 120);
	await vi.waitFor(() =>
		expect(sent.filter((text) => text.includes(reminder.text))).toHaveLength(1),
	);

	expect(await command(`/reminders pause ${job.id}`)).toContain("Paused");
	await abortAllDurableObjects();
	await fire(now - 60);
	expect(await command("/reminders")).toContain(`${job.id} · Paused reminder\n${reminder.text}`);
	const paused = await command(`/status jobs ${job.id}`);
	expect(paused).toContain("Paused reminder · UTC cron");
	expect(paused).toContain(`/reminders resume ${job.id}`);
	expect(paused).not.toContain("Next due");
	expect(paused.match(/^Due /gmu)).toHaveLength(1);

	expect(await command(`/reminders resume ${job.id}`)).toContain("Resumed");
	await abortAllDurableObjects();
	await fire(now - 60, 2);
	expect((await command(`/status jobs ${job.id}`)).match(/^Due /gmu)).toHaveLength(1);
	await fire(now + 120, 2);
	await vi.waitFor(() =>
		expect(sent.filter((text) => text.includes(reminder.text))).toHaveLength(2),
	);
	const active = await command(`/status jobs ${job.id}`);
	expect(active).toContain("Active reminder · UTC cron");
	expect(active.match(/^Due /gmu)).toHaveLength(2);
	expect(model.prompts).toHaveLength(0);

	expect(await command(`/reminders pause ${job.id}`)).toContain("Paused");
	expect(await command(`/reminders cancel ${job.id}`)).toContain("Cancelled");
	await fire(now + 180);
	expect(await command(`/reminders resume ${job.id}`)).toContain("No reminder");
	expect((await command(`/status jobs ${job.id}`)).match(/^Due /gmu)).toHaveLength(2);
});

it("keeps a legacy wall-clock report and its skill and conversation while paused", async () => {
	const sent = fakeTelegram();
	const skill = { name: "depot-report", revision: crypto.randomUUID() };
	await runInDurableObject(await main(), async (agent, { storage }) => {
		storage.kv.put("recurring:v1", {
			[legacyId]: {
				schedule: local,
				mode: "report",
				text: "Check the depot",
				conversation: "rail",
				skill,
			},
		});
		await agent.internal_reconcileScheduledTasks();
	});
	expect(await command(`/reminders pause ${legacyId}`)).toContain("Paused");
	await abortAllDurableObjects();
	const listed = await toolResult("list_reminders", {}, sent);
	expect(listed).toContain(`"id":"${legacyId}"`);
	expect(listed).toContain('"status":"paused"');
	expect(listed).toContain('"conversation":"rail"');
	expect(listed).toContain(`"skill":${JSON.stringify(skill)}`);

	expect(await command(`/reminders resume ${legacyId}`)).toContain("Resumed");
	await abortAllDurableObjects();
	const old = Date.now() - 60_000;
	await runInDurableObject(await main(), async (agent) => {
		const handler = agent.getScheduledTasks()[legacyId]?.handler;
		expect(handler).toBeDefined();
		await handler?.({
			taskId: legacyId,
			scheduledFor: old,
			scheduledForDate: new Date(old),
			occurrenceKey: `${legacyId}:${old}`,
			idempotencyKey: `test:${old}`,
			schedule: local,
			scheduleKind: "wall-clock",
		});
	});
	expect(await command(`/status jobs ${legacyId}`)).toContain("No recorded occurrences.");
	expect(await command(`/reminders pause ${legacyId}`)).toContain("Paused");
	expect(await toolResult("cancel_reminder", { id: legacyId }, sent)).toContain('"cancelled":true');
	expect(await toolResult("list_reminders", {}, sent)).not.toContain(legacyId);
});

it.each(["cron", "wall-clock"] as const)(
	"runs only the future occurrence of a resumed %s job from SDK alarms",
	async (timing) => {
		const sent = fakeTelegram();
		const text = `Water the ${timing} seedlings`;
		const midnight = Math.ceil((Date.now() + 86_400_000) / 86_400_000) * 86_400_000;
		const due = timing === "cron" ? midnight : midnight + 18 * 3_600_000;
		const pace = timing === "cron" ? 60_000 : 86_400_000;
		vi.useFakeTimers({ toFake: ["Date"], now: due - 1000 });
		try {
			const when = timing === "cron" ? "* * * * *" : local;
			const result = await toolResult("schedule_reminder", { ...reminder, text, when }, sent);
			const id = /"id":"([^"]+)"/u.exec(result)?.[1];
			expect(id).toBeDefined();
			expect(await command(`/reminders pause ${id}`)).toContain("Paused");
			vi.setSystemTime(due + 1000);
			expect(await command(`/reminders resume ${id}`)).toContain("Resumed");
			await abortAllDurableObjects();
			const agent = await main();
			expect(await runDurableObjectAlarm(agent)).toBe(true);
			expect(await command(`/status jobs ${id}`)).toContain("No recorded occurrences.");
			expect(sent.filter((body) => body.includes(text))).toHaveLength(0);

			vi.setSystemTime(due + pace);
			expect(await runDurableObjectAlarm(agent)).toBe(true);
			await runDurableObjectAlarm(agent);
			await vi.waitFor(() => {
				expect(sent.filter((body) => body.includes(text))).toHaveLength(1);
			});
			expect(await command(`/status jobs ${id}`)).toContain(
				`Due ${new Date(due + pace).toISOString()}`,
			);
			expect(await command(`/reminders cancel ${id}`)).toContain("Cancelled");
		} finally {
			vi.useRealTimers();
		}
	},
);

it("lets an admitted delivery finish when the owner pauses its job", async () => {
	const ack = Promise.withResolvers<void>();
	const sent = fakeTelegram(undefined, ack.promise);
	const payload = { ...reminder, text: "pong from an admitted delivery" };
	const job = await legacyCron(payload);
	try {
		await runInDurableObject(await main(), (agent) =>
			agent.deliverReminder(payload, { ...job, time: Math.floor(Date.now() / 1000) }),
		);
		await vi.waitFor(() =>
			expect(sent.filter((body) => body.includes(payload.text))).toHaveLength(1),
		);
		expect(await command(`/reminders pause ${job.id}`)).toContain("Paused");
	} finally {
		ack.resolve();
	}
	await vi.waitFor(async () =>
		expect(await command(`/status jobs ${job.id}`)).toContain("accepted by Telegram"),
	);
	expect(sent.filter((body) => body.includes(payload.text))).toHaveLength(1);
});

it("limits changes to direct owner commands and ignores superseded command retries", async () => {
	fakeTelegram();
	const job = await legacyCron();
	const single = await runInDurableObject(await main(), (agent) =>
		agent.schedule(new Date(Date.now() + 86_400_000), "deliverReminder", reminder),
	);
	const pause = `/reminders pause ${job.id}`;
	for (const [sender, chat, secret, status] of [
		[99, "private", "test-secret", 200],
		[42, "group", "test-secret", 200],
		[42, "private", "wrong", 401],
	] as const) {
		const response = await deliver(update(80, pause, sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	const forwarded = update(81, pause);
	const reply = await deliver({ ...forwarded, message: { ...forwarded.message, forward_date: 1 } });
	expect(await reply.text()).toContain("Type /reminders");
	expect(await command("/reminders")).toContain("Active");
	expect(await command(`/reminders pause ${single.id}`)).toContain("Only recurring");
	expect(await command("/reminders resume invalid:id")).toContain("/reminders resume ID");
	expect(await command("/reminders pause constructor")).toContain("No reminder");

	await Promise.all([
		deliver(update(82, pause)),
		deliver(update(83, `/reminders resume ${job.id}`)),
	]);
	await abortAllDurableObjects();
	const replay = await deliver(update(82, pause));
	expect(await replay.text()).toContain("newer command");
	expect(await command(`/status jobs ${job.id}`)).toContain("Active reminder · UTC cron");
	expect(model.prompts).toHaveLength(0);
});
