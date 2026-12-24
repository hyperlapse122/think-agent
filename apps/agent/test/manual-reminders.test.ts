import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const reminder = { mode: "message", text: "Water the seedlings" } as const;
const cron = "0 0 1 1 *";

it("runs edited text from a paused job once per private request across a restart", async () => {
	const sent = fakeTelegram();
	const agent = await main();
	const start = Math.floor(Date.now() / 1000) + 120;
	vi.useFakeTimers({ toFake: ["Date"], now: start * 1000 });
	try {
		const job = await runInDurableObject(agent, (instance) =>
			instance.schedule(cron, "deliverReminder", reminder),
		);
		await deliver(update(80, `/reminders edit ${job.id} Water the mint`));
		await deliver(update(81, `/reminders pause ${job.id}`));
		const before = await command("/reminders");
		const startOfSends = sent.length;
		const text = `/reminders run ${job.id}`;
		const first = update(200_001, text);
		const second = update(200_002, text);
		expect(await (await deliver(first)).text()).toContain("Queued a manual run");
		expect(await (await deliver(first)).text()).toContain("already queued");
		expect(await (await deliver(second)).text()).toContain("Queued a manual run");

		await runDurableObjectAlarm(agent);
		await vi.waitFor(() =>
			expect(
				sent.slice(startOfSends).filter((body) => body.includes("Water the mint")),
			).toHaveLength(2),
		);
		expect(model.prompts).toHaveLength(0);
		expect(await command("/reminders")).toBe(before);
		const history = await command(`/status jobs ${job.id}`);
		expect(history.match(/^Requested /gmu)).toHaveLength(2);
		expect(history.match(/^Due /gmu)).toBeNull();
		expect(history.match(/accepted by Telegram/gu)).toHaveLength(2);
		const deliveries = sent.filter((body) => body.includes("Water the mint")).length;
		await abortAllDurableObjects();
		await deliver(first);
		await runDurableObjectAlarm(await main());
		expect(sent.filter((body) => body.includes("Water the mint"))).toHaveLength(deliveries);
	} finally {
		vi.useRealTimers();
	}
});

it("requires a direct owner message and declines stale, malformed and cancelled requests", async () => {
	fakeTelegram();
	const agent = await main();
	const job = await runInDurableObject(agent, (instance) =>
		instance.schedule(cron, "deliverReminder", { ...reminder, text: "Unauthorized run marker" }),
	);
	const text = `/reminders run ${job.id}`;
	for (const [sender, chat, secret, status] of [
		[99, "private", "test-secret", 200],
		[42, "group", "test-secret", 200],
		[42, "private", "wrong", 401],
	] as const) {
		const response = await deliver(update(80, text, sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	const forwarded = update(81, text);
	expect(
		await (
			await deliver({ ...forwarded, message: { ...forwarded.message, forward_date: 1 } })
		).text(),
	).toContain("private chat");
	const wrongChat = update(82, text);
	expect(
		await (
			await deliver({
				...wrongChat,
				message: { ...wrongChat.message, chat: { ...wrongChat.message.chat, id: 99 } },
			})
		).text(),
	).toContain("private chat");
	expect(await command(`${text} extra`)).toContain("Use /reminders run ID");
	expect(await (await deliver(update(83, text))).text()).toContain("expired");
	expect(await command(`/reminders cancel ${job.id}`)).toContain("Cancelled");
	expect(await (await deliver(update(300_001, text))).text()).toContain("No reminder");
	expect(await command(`/status jobs ${job.id}`)).toContain("No active job or retained history");
	expect(model.prompts).toHaveLength(0);
});

it("keeps a one-shot armed when an admitted run dispatches in the same second", async () => {
	const sent = fakeTelegram();
	const agent = await main();
	const now = Math.floor(Date.now() / 1000) * 1000 + 120_000;
	const payload = { ...reminder, text: "Same-second reminder" };
	vi.useFakeTimers({ toFake: ["Date"], now });
	try {
		const job = await runInDurableObject(agent, (instance) =>
			instance.schedule(new Date(now + 60_000), "deliverReminder", payload),
		);
		const run = update(400_001, `/reminders run ${job.id}`);
		expect(await (await deliver(run)).text()).toContain("Queued a manual run");
		const queued = await command(`/status jobs ${job.id}`);
		expect(queued).toContain(`Next due ${new Date(now + 60_000).toISOString()}`);
		await runInDurableObject(agent, async (instance) => {
			await instance.deliverReminder(payload, { ...job, time: now / 1000 });
			await instance.deliverManualReminder(400_001);
			await instance.deliverManualReminder(400_001);
		});
		await vi.waitFor(() =>
			expect(sent.filter((body) => body.includes(payload.text))).toHaveLength(2),
		);
		const history = await command(`/status jobs ${job.id}`);
		expect(history).toContain(`Due ${new Date(now).toISOString()}`);
		expect(history).toContain(`Requested ${new Date(now).toISOString()}`);
		expect(model.prompts).toHaveLength(0);
	} finally {
		vi.useRealTimers();
	}
});

it("recovers a dispatch failure and does not resend an uncertain delivery on replay", async () => {
	const sent = fakeTelegram();
	const baseFetch = globalThis.fetch;
	const payload = { ...reminder, text: "Uncertain manual delivery" };
	const agent = await main();
	const now = Date.now() + 120_000;
	vi.useFakeTimers({ toFake: ["Date"], now });
	try {
		const job = await runInDurableObject(agent, (instance) =>
			instance.schedule(cron, "deliverReminder", payload),
		);
		const request = 500_001;
		const run = update(request, `/reminders run ${job.id}`);
		const start = await (await deliver(run)).text();
		expect(start).toContain("Queued a manual run");
		await runInDurableObject(agent, async (instance) => {
			const launch = vi
				.spyOn(instance.tasks, "run")
				.mockRejectedValueOnce(new Error("launcher unavailable"));
			try {
				await expect(instance.deliverManualReminder(request)).rejects.toThrow(
					"launcher unavailable",
				);
			} finally {
				launch.mockRestore();
			}
		});
		expect(await command(`/status jobs ${job.id}`)).toContain("dispatch attempt failed");

		let attempts = 0;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if ((await request.clone().text()).includes(payload.text)) {
				attempts++;
				throw new Error("connection reset before receipt");
			}
			return baseFetch(request);
		});
		await runDurableObjectAlarm(agent);
		await vi.waitFor(async () =>
			expect(await command(`/status jobs ${job.id}`)).toContain("Delivery: uncertain"),
		);
		await abortAllDurableObjects();
		expect(await (await deliver(run)).text()).toContain("already queued");
		await runInDurableObject(await main(), (instance) => instance.deliverManualReminder(request));
		expect(attempts).toBe(1);
		expect(sent.some((body) => body.includes(payload.text))).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

it("accepts redelivery after an admission write fails and uses the snapshot after cancellation", async () => {
	const sent = fakeTelegram();
	const agent = await main();
	const now = Date.now() + 120_000;
	vi.useFakeTimers({ toFake: ["Date"], now });
	try {
		const payload = { ...reminder, text: "The original checklist" };
		const job = await runInDurableObject(agent, async (instance, { storage }) => {
			storage.sql.exec(`CREATE TRIGGER fail_manual_run BEFORE INSERT ON job_manual_runs
				BEGIN SELECT RAISE(ABORT, 'simulated admission failure'); END`);
			return instance.schedule(cron, "deliverReminder", payload);
		});
		const run = update(600_001, `/reminders run ${job.id}`);
		expect((await deliver(run)).status).toBe(500);
		await runInDurableObject(agent, (instance, { storage }) => {
			storage.sql.exec("DROP TRIGGER fail_manual_run");
			return instance.deliverManualReminder(600_001);
		});
		expect(sent.some((body) => body.includes(payload.text))).toBe(false);

		const edited = "The admitted checklist";
		const edit = (request: number, text: string) =>
			deliver(update(request, `/reminders edit ${job.id} ${text}`));
		expect(await (await edit(600_000, edited)).text()).toContain("Updated");
		expect(await (await deliver(run)).text()).toContain("Queued a manual run");
		expect(await (await edit(600_002, "The later checklist")).text()).toContain("Updated");
		expect(await (await deliver(update(600_003, `/reminders cancel ${job.id}`))).text()).toContain(
			"Cancelled",
		);

		await runDurableObjectAlarm(agent);
		await vi.waitFor(() => expect(sent.filter((body) => body.includes(edited))).toHaveLength(1));
		const history = await command(`/status jobs ${job.id}`);
		expect(history).toContain("No active schedule.");
		expect(history.match(/^Requested /gmu)).toHaveLength(1);
		expect(sent.some((body) => body.includes("The later checklist"))).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});
