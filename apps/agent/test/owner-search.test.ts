import "../src/index.ts";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Conversation } from "../src/conversation.ts";
import { OwnerSearch } from "../src/owner-search.ts";
import { ask, command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

async function seed(name: string, messages: Array<UIMessage>) {
	const main = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(main, async (assistant) => {
		if (name !== "main") {
			const chat = await assistant.dynamicAgents.get(Conversation, name);
			await chat.saveMessages(messages);
			return;
		}
		for (const message of messages) {
			await assistant.session.appendMessage(message);
		}
	});
}

function message(id: string, text: string, role: "user" | "assistant" | "system" = "user") {
	return { id, role, parts: [{ type: "text" as const, text }] };
}

it("finds Korean and English across conversations and opens nearby messages without changing chats", async () => {
	const sent = fakeTelegram();
	await seed("main", [message("main-match", "배포를 위한 Blue FOLDER")]);
	await command("/new shipments");
	await seed("shipments", [
		message("older", "An older note"),
		message("before", "A note just before"),
		message("named-match", "BLUE folder의 배포 안내", "assistant"),
		message("after", "A note just after"),
		message("newer", "A newer note"),
		message("farther", "A much newer note"),
	]);
	await command("/new current");
	const turns = model.prompts.length;
	const matches = await command("/search blue folder");
	expect(matches).toContain("BLUE folder의 배포 안내");
	expect(matches).toContain("배포를 위한 Blue FOLDER");
	expect(matches.indexOf("shipments")).toBeLessThan(matches.indexOf("main"));
	expect(await command("/search --in main blue folder")).not.toContain("shipments");
	const korean = await command("/search 배포");
	const view = /\/search_view [a-f\d]+/u.exec(korean)?.[0];
	expect(view).toBeDefined();
	await abortAllDurableObjects();
	const context = await command(view + " 1");
	expect(context).toContain("A note just before");
	expect(context).toContain("A note just after");
	expect(context).toContain("BLUE folder의 배포 안내");
	expect(await command(view + " 1 1")).toContain("A much newer note");
	expect(model.prompts).toHaveLength(turns);
	expect(model.background).toHaveLength(0);
	await ask(210, "Where am I?", sent);
	expect(await command("/resume")).toMatch(/current, used .+ \(open\)/u);
	expect(model.prompts.at(-1)).not.toMatch(/BLUE folder|Blue FOLDER/u);
});

it("requires the authenticated private origin and expires results after reset or a new search", async () => {
	fakeTelegram();
	await command("/new private-history");
	await seed("private-history", [message("private", "a unique private match")]);
	for (const [sender, chat, secret, status] of [
		[99, "private", "test-secret", 200],
		[42, "group", "test-secret", 200],
		[42, "private", "wrong", 401],
	] as const) {
		const response = await deliver(update(220, "/search private match", sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	const forwarded = update(221, "/search private match");
	const result = await deliver({
		...forwarded,
		message: { ...forwarded.message, forward_date: 1 },
	});
	expect(await result.json()).toMatchObject({ text: "Type /search in your private chat." });
	const fakeChat = update(222, "/search private match");
	const mismatched = await deliver({
		...fakeChat,
		message: { ...fakeChat.message, chat: { ...fakeChat.message.chat, id: 99 } },
	});
	expect(await mismatched.text()).not.toContain("unique private match");
	const view = /\/search_view [a-f\d]+/u.exec(await command("/search private match"))?.[0];
	expect(view).toBeDefined();
	const forwardedView = update(223, view + " 1");
	expect(
		await (
			await deliver({
				...forwardedView,
				message: { ...forwardedView.message, forward_date: 1 },
			})
		).text(),
	).not.toContain("unique private match");
	const old = await deliver(update(224, "/search private match"));
	expect(await old.text()).toContain("already handled or expired");
	await command("/reset private-history confirm");
	expect(await command(view + " 1")).toContain("no longer available");
	await seed("private-history", [message("replacement", "a replacement private match")]);
	const turns = model.prompts.length;
	const next = /\/search_view [a-f\d]+/u.exec(await command("/search private match"))?.[0];
	expect(next).toBeDefined();
	expect(await command("/search nowhere")).toContain("No matches");
	expect(await command(next + " 1")).toContain("expired");
	expect(model.prompts).toHaveLength(turns);
});

it("omits tool parts, reasoning, system text and background prompts and scans credentials before clipping", async () => {
	fakeTelegram();
	await seed("main", [
		message("system", "internal instruction", "system"),
		message("scheduled:input", "internal instruction"),
		{
			id: "trace",
			role: "assistant",
			parts: [
				{ type: "reasoning", text: "internal instruction" },
				{
					type: "dynamic-tool",
					toolName: "fixture",
					toolCallId: "trace-id",
					state: "output-available",
					input: {},
					output: "internal instruction",
				},
				{ type: "text", text: "visible first" },
			],
		},
		message("credential", "needle " + "x".repeat(500) + " password=local-secret-1234"),
		message("hit", "needle visible match", "assistant"),
		message("long", "한글😀".repeat(2000), "assistant"),
	]);
	expect(await command("/search internal instruction")).toContain("No matches");
	const matches = await command("/search --in main needle");
	expect(matches).toContain("needle visible match");
	expect(matches).not.toContain("xxxx");
	const view = /\/search_view [a-f\d]+/u.exec(matches)?.[0];
	expect(view).toBeDefined();
	const context = await command(view + " 1");
	expect(context).toContain("Content blocked by the credential scan.");
	expect(context).not.toMatch(/password=|internal instruction/u);
	expect(context.length).toBeLessThan(4096);
	expect(context.isWellFormed()).toBe(true);
});

it("keeps successful hits when a conversation fails and can search beyond the default scope", async () => {
	await runInDurableObject(await getAgentByName(exports.Assistant, "main"), async (_, state) => {
		const names = ["main", ...Array.from({ length: 13 }, (_, index) => `chat-${index}`)];
		const opened: Array<string> = [];
		const search = new OwnerSearch(state.storage.kv, "4242", {
			names: () => names,
			has: (name) => names.includes(name),
			epoch: () => "current",
			find: (name) => {
				opened.push(name);
				return name === "chat-0"
					? Promise.reject(new Error("private failure details"))
					: Promise.resolve([{ id: "hit", seq: 1, at: 0, time: 1, role: "user", text: "found" }]);
			},
			view: () => Promise.resolve(undefined),
			displayName: (name) => name,
		});
		const partial = await search.find("found", 1);
		expect(partial).toMatchObject({
			text: expect.stringContaining("Searched 11 of 12 conversations."),
		});
		expect(partial).toMatchObject({ text: expect.stringContaining("found") });
		expect(partial).not.toMatchObject({ text: expect.stringContaining("private failure details") });
		expect(opened).toEqual(names.slice(0, 12));
		const scoped = await search.find("--in chat-12 found", 2);
		expect(scoped).toMatchObject({ text: expect.stringContaining("chat-12") });
		expect(opened.at(-1)).toBe("chat-12");
	});
});

it("keeps a full page of long Unicode matches below Telegram's message limit", async () => {
	fakeTelegram();
	const query = "İ".repeat(200);
	await seed(
		"main",
		Array.from({ length: 9 }, (_, index) =>
			message(`unicode-${index}`, `Message ${index} ${"😀".repeat(30)}${query}${"😀".repeat(150)}`),
		),
	);
	const result = await command("/search --in main " + query);
	expect(result.match(/\/search_view [a-f\d]+ \d/gu)).toHaveLength(8);
	expect(result.length).toBeLessThan(4096);
	expect(result.isWellFormed()).toBe(true);
});
