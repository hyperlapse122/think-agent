import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import type { Assistant } from "../src/assistant.ts";
import { Conversation } from "../src/conversation.ts";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();
const main = () => getAgentByName(exports.Assistant, "main");

async function inMain<T>(read: (chat: Assistant) => T | Promise<T>) {
	return runInDurableObject(await main(), read);
}

async function inShipments<T>(
	read: (
		chat: Pick<Conversation, "size" | "contextUsage"> & { exportText(): Promise<string> },
	) => T | Promise<T>,
) {
	return runInDurableObject(await main(), async (instance) =>
		read(await instance.dynamicAgents.get(Conversation, "shipments")),
	);
}

async function seedMain() {
	await inMain(async ({ session }) => {
		for (let index = 0; index < 8; index++) {
			await session.appendMessage({
				id: crypto.randomUUID(),
				role: index % 2 ? "assistant" : "user",
				parts: [
					{
						type: "text",
						text: index === 7 ? "Recent messages. ".repeat(6000) : "main older shipments.",
					},
				],
			});
		}
	});
}

let lastId = 300;

async function command(text: string, id = ++lastId) {
	return (await (await deliver(update(id, text))).json<{ text: string }>()).text;
}

it("compacts the open named conversation and retains its searchable transcript", async () => {
	const sent = fakeTelegram();
	await seedMain();
	await command("/new shipments");
	for (let index = 0; index < 4; index++) {
		await ask(
			++lastId,
			index === 3 ? "Recent messages. ".repeat(6000) : "shipments older shipments",
			sent,
		);
	}
	await vi.waitFor(async () => expect((await inShipments((chat) => chat.size())).turns).toBe(0));
	const before = await inShipments((chat) => chat.contextUsage());
	const transcript = await inShipments((chat) => chat.exportText());
	const turns = model.prompts.length;
	model.backgroundAnswer = "The shipments arrived.";

	const request = ++lastId;
	const reply = await command("/compact", request);
	expect(reply).toMatch(/Compacted shipments\. Estimated history: [\d,]+ to [\d,]+ tokens/u);
	expect(reply).not.toContain("The shipments arrived");
	expect(model.background).toHaveLength(1);
	expect(model.background[0]?.prompt).toContain("shipments older shipments");
	expect(model.background[0]?.prompt).not.toContain("main older shipments");
	expect(model.prompts).toHaveLength(turns);

	await abortAllDurableObjects();
	const after = await inShipments((chat) => chat.contextUsage());
	expect(after.retained).toBeLessThan(before.retained ?? 0);
	expect(await inShipments((chat) => chat.exportText())).toBe(transcript);
	await inMain(async ({ session }) => expect(await session.getCompactions()).toEqual([]));
	const matches = await command("/search --in shipments older shipments");
	expect(matches).toContain("shipments older shipments");
	expect(matches).not.toContain("The shipments arrived");
	const stale = ++lastId;
	await command("/resume main");
	expect(await command("/compact", request)).toMatch(/already handled|expired/u);
	expect(await command("/compact", stale)).toMatch(/already handled|expired/u);
	expect(model.background).toHaveLength(1);
});

it("discards an in-flight result after a switch and refuses concurrent compaction", async () => {
	fakeTelegram();
	await command("/resume main");
	await seedMain();
	const holding = Promise.withResolvers<void>();
	model.backgroundHold = holding.promise;
	const pending = command("/compact");
	try {
		await vi.waitFor(() => expect(model.background).toHaveLength(1));
		expect(await command("/compact")).toContain("already in progress");
		await command("/new switched");
	} finally {
		holding.resolve();
	}
	expect(await pending).toContain("conversation changed");
	await inMain(async ({ session }) => expect(await session.getCompactions()).toEqual([]));
	expect(model.background).toHaveLength(1);
});

it("requires a typed command from the authenticated private owner and skips short history", async () => {
	const sent = fakeTelegram();
	for (const [sender, chat, secret, status] of [
		[99, "private", "test-secret", 200],
		[42, "group", "test-secret", 200],
		[42, "private", "wrong", 401],
	] as const) {
		const response = await deliver(update(++lastId, "/compact", sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	expect(sent).toEqual([]);
	const forwarded = update(++lastId, "/compact");
	expect(
		await (
			await deliver({ ...forwarded, message: { ...forwarded.message, forward_date: 1 } })
		).json<{ text: string }>(),
	).toMatchObject({ text: "Type /compact in your private chat." });
	expect(await command("/help")).toContain("/compact");
	await command("/resume main");
	await command("/reset main confirm");
	expect(await command("/compact")).toContain("no older history");
	await ask(++lastId, "A short conversation.", sent);
	await vi.waitFor(async () => expect((await inMain((chat) => chat.size())).turns).toBe(0));
	expect(await command("/compact")).toContain("no older history");
	expect(model.background).toHaveLength(0);
});

it("leaves running, queued, and waiting turns intact", async () => {
	const sent = fakeTelegram();
	await command("/resume main");
	await command("/reset main confirm");
	await seedMain();
	const holding = Promise.withResolvers<void>();
	model.hold = holding.promise;
	model.respond = (prompt) =>
		prompt.includes("A queued reply") ? "Queued reply finished" : "Running reply finished";
	try {
		await deliver(update(++lastId, "A running reply"));
		await vi.waitFor(() => expect(model.prompts.at(-1)).toContain("A running reply"));
		await deliver(update(++lastId, "A queued reply"));
		expect(await command("/compact")).toContain("Wait for replies and approvals");
	} finally {
		holding.resolve();
	}
	await vi.waitFor(
		async () => {
			expect(sent.filter((body) => body.includes("reply finished"))).toEqual([
				expect.stringContaining("Running reply finished"),
				expect.stringContaining("Queued reply finished"),
			]);
			expect((await inMain((chat) => chat.size())).turns).toBe(0);
		},
		{ timeout: 10_000 },
	);
	model.respond = undefined;
	const note = /n_\d+/u.exec(
		(await env.SECOND_BRAIN?.call("remember", { content: "old shipments" }))?.text ?? "",
	)?.[0];
	model.toolCalls.push({
		toolName: "memory_admin",
		input: { operation: "forget", input: { id: note } },
	});
	await deliver(update(++lastId, "Forget the old shipments note"));
	await vi.waitFor(() => expect(sent.join()).toContain("Approval needed"), { timeout: 8000 });
	expect(await command("/compact")).toContain("Wait for approvals");
	expect(await command("/approvals")).toContain("memory_admin");
	expect(model.background).toHaveLength(0);
});

it("discards an in-flight summary when the owner resets the conversation", async () => {
	fakeTelegram();
	await command("/resume main");
	await command("/reset main confirm");
	await seedMain();
	const holding = Promise.withResolvers<void>();
	model.backgroundHold = holding.promise;
	const pending = command("/compact");
	try {
		await vi.waitFor(() => expect(model.background).toHaveLength(1));
		expect(await command("/reset main confirm")).toBe("main is empty now.");
	} finally {
		holding.resolve();
	}
	expect(await pending).toContain("conversation changed");
	expect(await command("/context")).toContain("Retained history estimate: 0 tokens");
	await inMain(async ({ session }) => expect(await session.getCompactions()).toEqual([]));
});

it("reports provider failure without revealing provider text or retrying generation", async () => {
	fakeTelegram();
	await command("/resume main");
	await command("/reset main confirm");
	await seedMain();
	model.backgroundError = new Error("private provider error");
	const before = await inMain((chat) => chat.exportText());
	const reply = await command("/compact");
	expect(reply).toContain("Couldn't summarize main");
	expect(reply).not.toContain("private provider error");
	expect(model.background).toHaveLength(1);
	expect(await inMain((chat) => chat.exportText())).toBe(before);
	await inMain(async ({ session }) => expect(await session.getCompactions()).toEqual([]));
});

it("does not replay a command interrupted by a restart", async () => {
	fakeTelegram();
	await command("/resume main");
	await command("/reset main confirm");
	await seedMain();
	const holding = Promise.withResolvers<void>();
	model.backgroundHold = holding.promise;
	const request = ++lastId;
	const pending = deliver(update(request, "/compact")).catch(() => undefined);
	try {
		await vi.waitFor(() => expect(model.background).toHaveLength(1));
		await abortAllDurableObjects();
	} finally {
		holding.resolve();
	}
	await pending;
	expect(await command("/compact", request)).toMatch(/already handled|expired/u);
	expect(model.background).toHaveLength(1);
	await inMain(async ({ session }) => expect(await session.getCompactions()).toEqual([]));
});
