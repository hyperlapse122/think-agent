import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { TaskList } from "../src/task-list.ts";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const empty = "No task list. Ask me to keep a checklist for your work.";
let nextId = 3700;

async function command(text: string) {
	const reply = await deliver(update(nextId++, text));
	return (await reply.json<{ text: string }>()).text;
}

const read = { toolName: "task_list", input: {} };

function revisionIn(prompt: string) {
	return Array.from(prompt.matchAll(/"revision":"([^"]+)"/gu)).at(-1)?.[1];
}

function change(status: "pending" | "in_progress" | "done") {
	let first = true;
	model.respond = (prompt) => {
		if (first) {
			first = false;
			return read;
		}
		const revision = revisionIn(prompt);
		if (revision) {
			model.respond = undefined;
			return {
				toolName: "task_list",
				input: { update: { revision, items: [{ text: "Check report totals", status }] } },
			};
		}
		return "pong";
	};
}

it("shows owner progress, survives compaction and restart, and clears with the conversation", async () => {
	const sent = fakeTelegram();
	await ask(nextId++, "Hello", sent);
	expect(model.tools.at(-1)).not.toContain("task_list");

	change("in_progress");
	await ask(nextId++, "Keep a checklist for this work", sent);
	expect(model.tools.at(-1)).toContain("task_list");
	const requests = model.prompts.length;
	expect(await command("/tasks")).toBe("0 of 1 done\nIn progress · Check report totals");
	expect(model.prompts).toHaveLength(requests);
	for (let i = 0; i < 4; i++) {
		await ask(nextId++, `A separate detail ${i}`, sent);
	}
	await runInDurableObject(await main(), async (instance) => {
		const history = await instance.session.getHistory();
		const [first] = history;
		const last = history.at(-1);
		if (!first || !last) {
			throw new Error("Missing history");
		}
		await instance.session.addCompaction("Earlier turns", first.id, last.id);
	});
	await abortAllDurableObjects();
	change("done");
	await ask(nextId++, "Finish the last item", sent);
	expect(model.prompts.at(-1)).toContain("Earlier turns");
	expect(await command("/tasks")).toBe("1 of 1 done\nDone · Check report totals");

	expect(await command("/new separate")).toContain("new");
	expect(await command("/tasks")).toBe(empty);
	change("pending");
	await ask(nextId++, "Keep a task list for this conversation", sent);
	expect(await command("/tasks")).toBe("0 of 1 done\nPending · Check report totals");
	expect(await command("/reset separate confirm")).toContain("is empty");
	expect(await command("/tasks")).toBe(empty);
	await command("/resume main");
	expect(await command("/tasks")).toBe("1 of 1 done\nDone · Check report totals");
	expect(await command("/reset main confirm")).toContain("is empty");
	expect(await command("/tasks")).toBe(empty);
});

it("does not offer the task list to a background turn, even with an open list", async () => {
	const sent = fakeTelegram();
	change("pending");
	await ask(nextId++, "Keep a checklist", sent);
	model.answer = "Background check complete";
	const assistant = await main();
	await assistant.startTurn("event:tasks", "Read and change the checklist");
	await vi.waitFor(() => expect(sent.join()).toContain("Background check complete"), {
		timeout: 10_000,
	});
	expect(model.tools.at(-1)).not.toContain("task_list");
	await runInDurableObject(assistant, async (instance) => {
		await expect(
			instance.callSharedTool({
				id: "check",
				conversation: "main",
				run: "event:tasks",
				name: "task_list",
				input: {},
			}),
		).rejects.toThrow("There is no tool task_list.");
	});
	expect(await command("/tasks")).toBe("0 of 1 done\nPending · Check report totals");
});

it("refuses concurrent stale writes and cannot revive a reset task list", async () => {
	await runInDurableObject(await main(), async (_instance, { storage }) => {
		const list = new TaskList(storage.kv);
		const stalled = Promise.withResolvers<boolean>();
		const write = list.tool(() => Promise.resolve(true)).execute;
		const slowWrite = list.tool(() => stalled.promise).execute;
		const options = { toolCallId: "check", messages: [], context: {} };
		const first = await write({}, options);
		if (!("revision" in first) || !first.revision) {
			throw new Error("No task list revision");
		}
		const pending = { text: "Check report totals", status: "pending" } as const;
		const input = { update: { revision: first.revision, items: [pending] } };
		const stale = slowWrite(input, options);
		expect(await write(input, options)).toHaveProperty("revision");
		stalled.resolve(true);
		expect(await stale).toEqual({ error: "The task list changed. Read it before updating." });
		expect(await list.tool(() => Promise.resolve(false)).execute({}, options)).toEqual({
			error: "The task list is unavailable for this turn.",
		});
		list.clear();
		const reopened = list.tool(() => Promise.resolve(true));
		expect(await write({}, options)).toEqual({ error: "The conversation was reset." });
		expect(await reopened.execute(input, options)).toHaveProperty("error");
		expect(list.progress()).toBe(empty);
	});
});

it("rejects oversized and malformed lists at the model tool boundary", async () => {
	const sent = fakeTelegram();
	const item = { text: "Check a total", status: "pending" };
	for (const items of [
		Array.from({ length: 13 }, () => item),
		[{ text: "x".repeat(161), status: "pending" }],
		[{ ...item, status: "scheduled" }],
	]) {
		let first = true;
		model.respond = (prompt) => {
			if (first) {
				first = false;
				return read;
			}
			model.respond = undefined;
			return { toolName: "task_list", input: { update: { revision: revisionIn(prompt), items } } };
		};
		await ask(nextId++, "Keep a checklist", sent);
		expect(model.prompts.at(-1)).toMatch(/tool-input-error|invalid input/iu);
		expect(await command("/tasks")).toBe(empty);
	}
});
