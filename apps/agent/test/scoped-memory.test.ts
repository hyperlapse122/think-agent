import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";
import { Memory, readSecondBrain } from "../src/second-brain.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

function secondBrain() {
	const brain = env.SECOND_BRAIN;
	if (!brain) {
		throw new Error("Missing fake Second Brain");
	}
	return brain;
}

function messagesOf(prompt = "[]") {
	const messages: Array<{ role: string; content: unknown }> = JSON.parse(prompt);
	return messages;
}

async function requests() {
	const all: Array<{ name: string; input: { query?: string; workspace?: string } }> = JSON.parse(
		(await secondBrain().call("test_requests", {})).text,
	);
	return all;
}

const topic = (index: number) => `topic-${String.fromCodePoint(97 + index)}`;

afterEach(async () => {
	await secondBrain().call("test_outage", { unavailable: false });
});

// This test comes first: the others leave notes and messages behind.
it("shows standing preferences and what fits the message, from the configured workspace only", async () => {
	const brain = secondBrain();
	const sent = fakeTelegram();
	const query = "budget".repeat(100);
	const preference = { kind: "preference", status: "canonical" };
	await brain.call("remember", { content: `${query} scoped-hit`, status: "canonical" });
	await brain.call("remember", { content: `${query} foreign-hit`, workspace: "work" });
	await brain.call("remember", { ...preference, content: "owner-preference" });
	await brain.call("remember", { ...preference, content: "foreign-preference", workspace: "work" });
	await brain.call("remember", { ...preference, content: "draft-preference", status: "draft" });
	await requests();

	await ask(210, `${query} omitted-query-tail`, sent);

	expect(model.prompts[0]).toContain("scoped-hit");
	expect(model.prompts[0]).toContain("owner-preference");
	expect(model.prompts[0]).not.toMatch(/foreign-hit|foreign-preference|draft-preference/);
	const made = await requests();
	expect(made.map(({ name }) => name)).toEqual(["list_recent", "recall"]);
	expect(made.every(({ input }) => input.workspace === "personal")).toBe(true);
	expect(made.map(({ input }) => input.query)).toContain(query);
});

it("adds to the prompt without changing what the model was already sent", async () => {
	const sent = fakeTelegram();
	await ask(220, "First topic", sent);
	await secondBrain().call("remember", { content: "Second topic is a new note" });
	await ask(221, "Second topic", sent);

	const [first, second] = [messagesOf(model.prompts[0]), messagesOf(model.prompts[1])];
	expect(second.slice(0, first.length)).toEqual(first);
	expect(JSON.stringify(second.slice(first.length))).toContain("Second topic is a new note");
});

it("asks Second Brain once for a message, however many steps the answer takes", async () => {
	const sent = fakeTelegram();
	await requests();
	model.toolCalls.push(
		{ toolName: "ls", input: { path: "/workspace" } },
		{ toolName: "ls", input: { path: "/workspace" } },
	);
	await ask(222, "Look at the files", sent);

	expect(model.prompts).toHaveLength(3);
	expect((await requests()).map(({ name }) => name)).toEqual(["list_recent", "recall"]);
});

it("shows a note once, and adds nothing to a message that brings no new note", async () => {
	const sent = fakeTelegram();
	await secondBrain().call("remember", { content: "Aurora trip starts in Tromso" });
	await ask(230, "Hello there", sent);
	await ask(231, "Aurora", sent);
	await ask(232, "aurora", sent);

	const [, second, third] = model.prompts.map((prompt) => messagesOf(prompt));
	expect(JSON.stringify(second)).toContain("Aurora trip starts in Tromso");
	const added = JSON.stringify(third.slice(second.length));
	expect(added).toContain("aurora");
	expect(added).not.toContain("RECALLED (");
	expect(JSON.stringify(third)).toContain("Aurora trip starts in Tromso");
});

it("shows a note again when its text changed", async () => {
	const sent = fakeTelegram();
	const brain = secondBrain();
	const { text } = await brain.call("remember", {
		content: "The quarterly parking permit request is waiting for approval",
	});
	await ask(240, "parking permit", sent);
	await brain.call("append", { id: /n_\d+/u.exec(text)?.[0], text: "It was APPROVED." });
	await ask(241, "Parking permit", sent);
	expect(model.prompts[1]).toContain("It was APPROVED.");
});

it("forgets what it showed when the conversation is reset", async () => {
	const sent = fakeTelegram();
	await secondBrain().call("remember", { content: "Kayak is stored in the garage" });
	await ask(242, "kayak", sent);
	expect(model.prompts[0]).toContain("Kayak is stored");
	await deliver(update(243, "/reset main confirm"));
	await ask(244, "What is two plus two?", sent);
	expect(model.prompts[1]).toContain("two plus two");
	expect(model.prompts[1]).not.toContain("Kayak is stored");
});

it("lists every standing preference, and says when some don't fit", async () => {
	const sent = fakeTelegram();
	const brain = secondBrain();
	for (let index = 0; index < 80; index++) {
		await brain.call("remember", {
			content: `Preference number ${index}.`,
			kind: "preference",
			status: "canonical",
		});
	}
	await ask(233, "Hello preferences", sent);
	expect(model.prompts[0]).toContain("Preference number 79.");
	expect(model.prompts[0]).toMatch(/\d+ older ones are not listed/u);
});

it("keeps what the notes add to a long conversation bounded, and can show them again", async () => {
	const sent = fakeTelegram();
	const brain = secondBrain();
	for (let index = 0; index < 20; index++) {
		await brain.call("remember", { content: `${topic(index)} ${"detail ".repeat(320)}` });
		await ask(300 + index, topic(index), sent);
	}
	const sizes = model.prompts.map(({ length }) => length);
	expect(Math.max(...sizes)).toBeLessThan((sizes[0] ?? 0) + 50_000);
	const drops = sizes.filter((size, index) => size < (sizes[index - 1] ?? 0) - 20_000);
	expect(drops).toHaveLength(1);

	expect(model.prompts.at(-1)).not.toContain(`${topic(0)} detail`);
	await ask(330, topic(0), sent);
	expect(model.prompts.at(-1)).toContain(`${topic(0)} detail`);
}, 60_000);

it("keeps the standing preferences while Second Brain's search fails", async () => {
	const sent = fakeTelegram();
	await secondBrain().call("remember", {
		content: "Prefers tea",
		kind: "preference",
		status: "canonical",
	});
	await ask(223, "Hello", sent);
	await secondBrain().call("test_outage", { recall: true });
	await ask(224, "Hello again", sent);

	// A changed block would come with the new message.
	const added = messagesOf(model.prompts[1]).slice(messagesOf(model.prompts[0]).length);
	expect(JSON.stringify(added)).not.toContain("MEMORY (");
	expect(model.prompts[1]).toContain("Prefers tea");
});

it("does not serve credential-bearing legacy cache entries", async () => {
	const brain = secondBrain();
	await runInDurableObject(
		await getAgentByName(exports.Assistant, "main"),
		async (_instance, state) => {
			const { kv } = state.storage;
			const standing = "- [n_old] password: syntheticcachecredential — personal/Inbox";
			const recalled = "- [n_old] Old note\n   password: syntheticcachecredential";
			kv.put("memory:standing", standing);
			kv.put("memory:recalled", recalled);
			const memory = new Memory(
				brain,
				"personal",
				kv,
				() => undefined,
				async () => "",
			);
			const cached = () => Promise.all(memory.blocks().map(({ provider }) => provider?.get()));
			expect(await cached()).toEqual(["", ""]);
			expect(kv.get("memory:standing")).toBe(standing);
			expect(kv.get("memory:recalled")).toBe(recalled);

			kv.put("memory:standing", "- [n_safe] password: [redacted] — personal/Inbox");
			kv.put("memory:recalled", "- [n_safe] Prefers tea");
			expect(await cached()).toEqual([
				"- [n_safe] password: [redacted] — personal/Inbox",
				"- [n_safe] Prefers tea",
			]);
		},
	);
});

it("retries a marked transient read once", async () => {
	const failure = Object.assign(new Error("interrupted"), { retryable: true });
	const read = vi
		.fn<() => Promise<string>>()
		.mockRejectedValueOnce(failure)
		.mockResolvedValue("ok");
	expect(await readSecondBrain(read)).toBe("ok");
	expect(read).toHaveBeenCalledTimes(2);
});

it("does not replay a write when the binding fails after saving", async () => {
	const brain = env.SECOND_BRAIN;
	if (!brain) {
		throw new Error("Missing fake Second Brain");
	}
	const sent = fakeTelegram();
	await brain.call("test_requests", {});
	model.toolCalls.push({
		toolName: "second_brain__remember",
		input: { content: "ambiguous write" },
	});
	await ask(211, "Save this", sent);

	const requests: Array<{ name: string }> = JSON.parse(
		(await brain.call("test_requests", {})).text,
	);
	expect(requests.filter(({ name }) => name === "remember")).toHaveLength(1);
	expect((await brain.call("recall", { query: "ambiguous write" })).text).toContain(
		"ambiguous write",
	);
});
