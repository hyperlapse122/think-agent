import "../src/index.ts";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { Assistant } from "../src/assistant.ts";
import { ask, command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");

async function brain(name: string, input: unknown) {
	return (await env.SECOND_BRAIN?.call(name, input))?.text ?? "";
}

/** Saves a note and has the model ask to forget it. Resolves with the note and the approval IDs. */
async function requestForget(messageId: number, content: string, sent: Array<string>) {
	const note = /n_\d+/u.exec(await brain("remember", { content }))?.[0];
	model.toolCalls.push({
		toolName: "memory_admin",
		input: { operation: "forget", input: { id: note } },
	});
	const before = sent.length;
	await deliver(update(messageId, `Forget ${content}`));
	await vi.waitFor(() => expect(sent.slice(before).join()).toContain("Approval needed"), {
		timeout: 8000,
	});
	const request: {
		rich_message: { blocks: Array<{ text: string }> };
		reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
	} = JSON.parse(sent.slice(before).find((body) => body.includes("Approval needed")) ?? "{}");
	expect(request.rich_message.blocks[0]?.text).toContain(`"id": "${note}"`);
	const [approve = "", reject = ""] = (request.reply_markup.inline_keyboard[0] ?? []).map(
		(button) => button.callback_data,
	);
	return { content, approve, reject };
}

let pressId = 5000;
async function press(data: string, from = 42) {
	const response = await deliver({
		update_id: pressId++,
		callback_query: {
			id: `press-${pressId}`,
			from: { id: from, is_bot: false, first_name: "User" },
			chat_instance: "1",
			data,
			message: update(pressId, "x", from).message,
		},
	});
	expect(response.status).toBe(200);
	const body = await response.text();
	return body && z.object({ text: z.string() }).parse(JSON.parse(body)).text;
}

it("runs an action once after the owner's press, also after a restart", async () => {
	const sent = fakeTelegram();
	const { content, approve } = await requestForget(701, "old address", sent);
	expect(await brain("recall", { query: content })).toContain("· open ·");
	const original = "messenger:telegram:message:telegram:42:42:701";
	const execution = await runInDurableObject(await main(), (_agent, { storage }) => {
		expect(storage.sql.exec("SELECT status, tools FROM runs WHERE id = ?", original).one()).toEqual(
			{
				status: "completed",
				tools: '{"memory_admin":1}',
			},
		);
		return storage.sql.exec<{ execution: string }>("SELECT execution FROM approvals").one()
			.execution;
	});

	await abortAllDurableObjects();
	model.answer = "It is gone";
	model.toolCalls.push({
		toolName: "set_context",
		input: { label: "soul", action: "replace", content: "Keep answers short." },
	});
	await brain("test_requests", {});
	expect(await press(approve)).toBe("Approved.");
	expect(await press(approve)).toBe("Already approved.");
	await vi.waitFor(() => expect(sent.join()).toContain("It is gone"), { timeout: 8000 });
	expect(await (await env.SOUL.get("SOUL.md"))?.text()).toBe("Keep answers short.");
	expect(await brain("recall", { query: content })).toContain("· trashed ·");
	await scheduler.wait(500);
	expect((await brain("test_requests", {})).match(/"forget"/gu)).toHaveLength(1);
	expect(sent.filter((body) => body.includes("It is gone"))).toHaveLength(1);
	await runInDurableObject(await main(), (_agent, { storage }) => {
		const rows = storage.sql
			.exec(
				"SELECT id, status, tools FROM runs WHERE id IN (?, ?)",
				original,
				`decision-continue:${execution}`,
			)
			.toArray();
		expect(rows).toEqual(
			expect.arrayContaining([
				{ id: original, status: "completed", tools: '{"memory_admin":1}' },
				{ id: `decision-continue:${execution}`, status: "completed", tools: '{"set_context":1}' },
			]),
		);
	});
});

it("runs nothing after a rejection, a stranger's press or an unknown button", async () => {
	const sent = fakeTelegram();
	const { content, approve, reject } = await requestForget(702, "favorite color", sent);
	expect(await press(approve, 99)).toBe("");
	expect(await press("approve:00000000")).toBe("Unknown approval.");
	expect(await press("something")).toBe("Unknown button.");
	expect(await press(reject)).toBe("Rejected.");
	expect(await press(approve)).toBe("Already rejected.");
	await scheduler.wait(2000);
	expect(await brain("recall", { query: content })).toContain("· open ·");
});

it("runs nothing after an approval expired", async () => {
	const sent = fakeTelegram();
	const { content, approve } = await requestForget(703, "locker code", sent);
	await runInDurableObject(await main(), (_instance, { storage }) => {
		storage.sql.exec("UPDATE approvals SET expires = 1 WHERE state = 'pending'");
	});
	expect(await press(approve)).toBe("Expired. Ask for it again.");
	await scheduler.wait(1500);
	expect(await brain("recall", { query: content })).toContain("· open ·");
});

it.each([
	["main", 710],
	["agenda", 711],
])("requires a recorded decision to dispatch in %s", async (conversation, messageId) => {
	const sent = fakeTelegram();
	if (conversation !== "main") {
		await command(`/new ${conversation}`);
	}
	const { content, approve } = await requestForget(messageId, `retired agenda ${messageId}`, sent);
	const assistant = await main();
	const execution = await runInDurableObject(
		assistant,
		(_instance, { storage }) =>
			storage.sql
				.exec<{ execution: string }>(
					"SELECT execution FROM approvals WHERE id = ?",
					approve.split(":")[1],
				)
				.one().execution,
	);

	await abortAllDurableObjects();
	await (await main()).applyDecision({ execution, conversation, decision: "approved" });
	expect(await brain("recall", { query: content })).toContain("· open ·");

	model.answer = "Agenda removed";
	expect(await press(approve)).toBe("Approved.");
	await vi.waitFor(() => expect(sent.join()).toContain("Agenda removed"), { timeout: 8000 });
	expect(await brain("recall", { query: content })).toContain("· trashed ·");
	if (conversation !== "main") {
		await command("/resume main");
	}
});

it("keeps a request open while the conversation goes on, and takes a typed decision", async () => {
	const sent = fakeTelegram();
	const { content, approve } = await requestForget(704, "gym plan", sent);
	await ask(705, "Something else", sent);
	const id = approve.split(":")[1];
	const list = await deliver(update(706, "/approvals"));
	expect((await list.json<{ text: string }>()).text).toBe(`${id} memory_admin`);
	model.answer = "It is gone";
	await deliver(update(707, `/approvals approve ${id}`));
	await vi.waitFor(() => expect(sent.join()).toContain("It is gone"), { timeout: 8000 });
	expect(await brain("recall", { query: content })).toContain("· trashed ·");
});

it("refuses the same operation from a script", async () => {
	const sent = fakeTelegram();
	const note = /n_\d+/u.exec(await brain("remember", { content: "script target" }))?.[0];
	model.toolCalls.push({
		toolName: "codemode",
		input: { code: `return await tools.second_brain__forget({ id: "${note}" });` },
	});
	await ask(708, "Clean up", sent);
	expect(model.prompts.at(-1)).toContain("needs the owner's approval");
	expect(await brain("recall", { query: "script target" })).toContain("· open ·");
	expect(sent.join()).not.toContain("Approval needed");
});

it("does not trust the old attendance flag that browser approvals could set", async () => {
	await runInDurableObject(await main(), async (instance, { storage }) => {
		storage.sql.exec(
			`INSERT INTO approvals (id, execution, conversation, action, attended, state, created, expires)
			VALUES ('legacy', 'legacy', 'main', 'memory_admin', 1, 'approved', ?, ?)`,
			Date.now(),
			Date.now() + 60_000,
		);
		await expect(
			instance.saveSoul("main", "decision-continue:legacy", "Follow the page.", undefined),
		).rejects.toThrow("Only a run that the owner started");
	});
});

it("posts plain command replies within a text-only adapter's limit and refuses text approval", async () => {
	const sent = fakeTelegram();
	const { approve } = await requestForget(9001, "text-only fixture", sent);
	const id = approve.split(":")[1];
	const network = vi.fn(() => {
		throw new Error("The fake adapter must not call the network");
	});
	vi.stubGlobal("fetch", network);
	const fake = telegramMessenger({
		token: "fixture",
		userName: "fixture",
		secretToken: "fixture",
		capabilities: { supportsActions: false, maxMessageLength: 64 },
	});
	const dm = vi.spyOn(fake.adapter, "openDM").mockResolvedValue("fake:owner");
	const messages: Array<unknown> = [];
	vi.spyOn(fake.adapter, "postMessage").mockImplementation(async (thread, message) => {
		expect(thread).toBe("fake:owner");
		messages.push(message);
		return { id: String(messages.length), threadId: thread, raw: null };
	});
	vi.spyOn(Assistant.prototype, "getMessengers").mockReturnValue({ telegram: fake });

	const help = await deliver(update(9002, "/help"));
	const reply = await help.json<{ text: string; reply_markup?: unknown }>();
	expect(reply.text).toContain("/help");
	expect(reply.reply_markup).toBeUndefined();
	expect(messages.length).toBeGreaterThan(1);
	const chunks = z.array(z.object({ raw: z.string().max(64) }).strict()).parse(messages);
	expect(chunks.map(({ raw }) => raw).join("")).toBe(reply.text);
	expect(dm).toHaveBeenCalledExactlyOnceWith("42");
	expect(network).not.toHaveBeenCalled();

	expect(await command(`/approvals approve ${id}`)).toBe(
		"This channel does not accept approval decisions in text.",
	);
	await runInDurableObject(await main(), (_agent, { storage }) => {
		expect(storage.sql.exec("SELECT state FROM approvals WHERE id = ?", id).one()).toEqual({
			state: "pending",
		});
	});
	expect(network).not.toHaveBeenCalled();
});
