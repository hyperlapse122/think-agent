import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { BACKUP_PATH, RECOVERY_PREFIX } from "../src/backup.ts";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();

const endpoint = `https://agent.test${BACKUP_PATH}`;
const headers = { authorization: "Bearer backup-secret" };
const restore = (body: string, query = "") =>
	exports.default.fetch(endpoint + query, { headers, method: "POST", body });
const bytes = new Uint8Array([0, 42, 128, 255]);

it("restores the conversation, files and schedules, and stays silent until enabled", async () => {
	const sent = fakeTelegram();
	await ask(1201, "The boat is called Mirabel", sent);
	const assistant = await getAgentByName(exports.Assistant, "main");
	const schedule = await runInDurableObject(assistant, async (instance, { storage }) => {
		const { fs, git } = instance.workspace;
		await fs.mkdir("/workspace", { recursive: true });
		await fs.writeFile("/workspace/sample", bytes);
		await fs.writeFile("/workspace/large", new Uint8Array(3_000_000).fill(7));
		await git.init({ dir: "/workspace" });
		storage.kv.put("unlisted", "do-not-archive");
		storage.kv.put("recurring:v1", {
			"recurring-1": { schedule: "every day at 09:00", text: "Stretch", mode: "message" },
		});
		await instance.tell({
			key: "waiting",
			kind: "alert",
			text: "Waiting text",
			notBefore: Date.now() + 3_600_000,
		});
		return instance.schedule(10_000, "deliverReminder", { mode: "message", text: "Future" });
	});

	expect((await exports.default.fetch(endpoint)).status).toBe(404);
	const exported = await exports.default.fetch(endpoint, { headers });
	expect(exported.status).toBe(200);
	const body = await exported.text();
	// Larger than one stored part.
	expect(body.length).toBeGreaterThan(1024 * 1024);
	for (const secret of [
		"do-not-archive",
		env.TELEGRAM_BOT_TOKEN,
		env.TELEGRAM_WEBHOOK_SECRET,
		env.OWNER_EVENT_SECRET,
		"backup-secret",
	]) {
		expect(body).not.toContain(secret);
	}

	const lines = body.trimEnd().split("\n");
	const without = (index: number) => `${lines.toSpliced(index, 1).join("\n")}\n`;
	for (const damaged of [
		body.replace("Mirabel", "Miracle"),
		body.slice(0, -10),
		without(5),
		without(lines.length - 1),
		"",
		"{}\n",
	]) {
		expect((await restore(damaged)).status).toBe(400);
	}
	expect(await (await restore(body, "?into=main")).json()).toEqual({
		error: expect.stringContaining("already has a conversation"),
	});

	const restored = await restore(body);
	expect(restored.status).toBe(201);
	const { id } = await restored.json<{ id: string }>();
	const messages = sent.length;
	await abortAllDurableObjects();
	const recovery = await getAgentByName(exports.Assistant, RECOVERY_PREFIX + id);
	await runInDurableObject(recovery, async (instance, { storage }) => {
		expect(JSON.stringify(instance.messages)).toContain("Mirabel");
		const actual = await instance.workspace.fs.readFile("/workspace/sample");
		expect(await new Response(actual).bytes()).toEqual(bytes);
		expect(await instance.workspace.git.currentBranch({ dir: "/workspace" })).toBe("main");
		expect(await instance.getScheduleById(schedule.id)).toMatchObject({ time: schedule.time });
		expect(Object.keys(instance.getScheduledTasks())).toEqual(["recurring-1"]);

		storage.sql.exec("UPDATE cf_agents_jobs SET time = 1 WHERE id = ?", schedule.id);
		await instance.alarm();
		expect(await instance.getScheduleById(schedule.id)).toBeDefined();
		await instance.tell({ key: "quiet", kind: "alert", text: "Not yet" });
		expect(await instance.ownerCommand("/deliveries", "https://agent.test")).toContain(
			"/deliveries enable",
		);
		expect(sent).toHaveLength(messages);

		await instance.saveMessages([
			{ id: "q", role: "user", parts: [{ type: "text", text: "What is the boat called?" }] },
		]);
		expect(model.prompts.at(-1)).toContain("Mirabel");

		await instance.ownerCommand("/deliveries enable", "https://agent.test");
		expect(await instance.ownerCommand("/deliveries", "https://agent.test")).toContain(
			"uncertain alert: Waiting text",
		);
	});
	await vi.waitFor(() => expect(sent.slice(messages).join()).toContain("Not yet"), {
		timeout: 5000,
	});
	expect(sent.slice(messages).join()).not.toContain("Waiting text");
});

it("restores into an empty main agent, which then answers from the old conversation", async () => {
	fakeTelegram();
	const source = await getAgentByName(exports.Assistant, `${RECOVERY_PREFIX}source`);
	const body = await runInDurableObject(source, async (instance, { storage }) => {
		await instance.saveMessages([
			{ id: "old", role: "user", parts: [{ type: "text", text: "The cat is called Pixel" }] },
		]);
		storage.kv.put("deliveries-disabled", true);
		return new Response(await instance.backupExport()).text();
	});
	await runInDurableObject(await getAgentByName(exports.Assistant, "main"), (_instance, state) =>
		state.storage.deleteAll(),
	);
	await abortAllDurableObjects();
	expect((await restore(body, "?into=main")).status).toBe(201);
	await scheduler.wait(300);
	await deliver(update(1210, "What is the cat called?"));
	await vi.waitFor(() => expect(model.prompts.at(-1)).toContain("Pixel"), { timeout: 8000 });
});
