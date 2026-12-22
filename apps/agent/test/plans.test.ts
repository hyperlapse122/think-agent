import "../src/index.ts";
import type { Plan } from "@h82/plans";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, fakeTelegram, model, resetFakes } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("replaces unfinished work and cancels before a scheduled callback can launch it", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({
		toolName: "start_plan",
		input: { goal: "Draft options", tasks: ["Original task"] },
	});
	await ask(420, "Start my draft plan", sent);
	const assistant = await getAgentByName(exports.Assistant, "main");
	const schedule = await runInDurableObject(assistant, async (instance) => {
		const job = (await instance.listSchedules()).find((item) => item.callback === "advancePlan");
		if (!job || typeof job.payload !== "string") {
			throw new Error("Plan schedule missing");
		}
		return { ...job, payload: job.payload };
	});

	model.toolCalls.push(
		{ toolName: "replan", input: { id: schedule.payload, tasks: ["Replacement task"] } },
		{ toolName: "control_plan", input: { id: schedule.payload, action: "cancel" } },
	);
	await ask(421, "Replace the draft task, then cancel the plan", sent);
	expect(model.prompts.at(-1)).toContain("Replacement task");
	expect(model.prompts.at(-1)).toContain('"status":"cancelled","calls":0');
	await runInDurableObject(assistant, async (instance) => {
		await instance.advancePlan(schedule.payload, schedule);
		expect(await instance.getScheduleById(schedule.id)).toBeUndefined();
	});
	expect(model.background).toHaveLength(0);
});

it("runs a paused plan after resume and recovers a reserved call after restart", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({
		toolName: "start_plan",
		input: { goal: "Compare notes", tasks: ["Draft A", "Draft B", "Draft C"] },
	});
	await ask(410, "Start my background plan", sent);

	const assistant = await getAgentByName(exports.Assistant, "main");
	const schedule = await runInDurableObject(assistant, async (instance, state) => {
		const job = (await instance.listSchedules()).find((item) => item.callback === "advancePlan");
		if (!job || typeof job.payload !== "string") {
			throw new Error("Plan schedule missing");
		}
		const tools = await instance.getTools();
		model.toolCalls.push({ toolName: "control_plan", input: { id: job.payload, action: "pause" } });
		expect(tools).toHaveProperty("replan");
		expect(state.storage.kv.get("active-background-plan")).toBe(job.payload);
		return { ...job, payload: job.payload };
	});
	await ask(411, "Pause the plan", sent);
	await runInDurableObject(assistant, async (instance) => {
		await instance.advancePlan(schedule.payload, schedule);
	});
	expect(model.background).toHaveLength(0);

	model.toolCalls.push({
		toolName: "control_plan",
		input: { id: schedule.payload, action: "resume" },
	});
	await ask(412, "Resume the plan", sent);
	await runInDurableObject(assistant, async (instance, state) => {
		await instance.advancePlan(schedule.payload, schedule);
		const key = `background-plan:${schedule.payload}`;
		const plan = state.storage.kv.get<Plan>(key);
		if (!plan || !plan.tasks[2]) {
			throw new Error("Plan checkpoint missing");
		}
		expect(plan.tasks.map((task) => task.status)).toEqual(["completed", "completed", "pending"]);
		plan.tasks[2].status = "running";
		plan.calls++;
		state.storage.kv.put(key, plan);
	});
	expect(model.background).toHaveLength(2);

	await abortAllDurableObjects();
	const restarted = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(restarted, async (instance, state) => {
		await instance.advancePlan(schedule.payload, schedule);
		await instance.advancePlan(schedule.payload, schedule);
		expect(await instance.getScheduleById(schedule.id)).toBeUndefined();
		const status = state.storage.kv.get<Plan>(`background-plan:${schedule.payload}`);
		expect(status).toMatchObject({ status: "completed", calls: 4 });
		expect(JSON.stringify(status)).toContain("background result");
	});
	expect(model.background).toHaveLength(3);
	expect(
		model.background.every(({ tools, maxOutputTokens }) => tools === 0 && maxOutputTokens === 1000),
	).toBe(true);
});
