import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import type { Reply } from "../src/telegram.ts";
import { deliver, fakeTelegram, resetFakes, update } from "./harness.ts";
vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();
const main = () => getAgentByName(exports.Assistant, "main");
let id = 1;
async function input(text: string, message = String(id++)) {
	return (await main()).ownerInput(text, "https://agent.test", message);
}
function button(reply: Reply | undefined, label: string) {
	const found =
		typeof reply === "object" && reply.buttons.flat().find((b) => b.text.includes(label));
	if (!found) {
		throw new Error("No button " + label);
	}
	expect(new TextEncoder().encode(found.callback_data).length).toBeLessThanOrEqual(64);
	return found.callback_data;
}
async function press(data: string) {
	return (await main()).menuPress(data, "https://agent.test");
}

it("separates creation and selection, remembers titles and consumes each menu once", async () => {
	fakeTelegram();
	expect(await input("/new", "same")).toContain("which is new");
	expect(await input("/new", "same")).toContain("Already started");
	await input("The first message");
	await input("Later");
	expect(await input("/new")).toContain("which is new");
	const select = button(await input("/resume missing"), "The first message");
	await abortAllDurableObjects();
	expect(await press(select)).toContain("You are in chat-");
	expect(await press(select)).toBeUndefined();
	expect(await input("/new main")).toContain("already exists");
	expect(await input("/chat typo")).toContain("/resume");
	expect(await input("/chats")).toContain("/new");
	expect(JSON.stringify(await input("/resume"))).not.toContain("typo");
});
it("pages the list and refuses to create beyond the limit", async () => {
	for (let i = 0; i < 50; i++) {
		await input("/new test" + i);
	}
	expect(await input("/new")).toContain("50");
	const next = button(await input("/resume"), "Next");
	expect(button(await press(next), "Previous")).toBeTruthy();
});
it("offers commands, cancels prompts and ignores a non-owner", async () => {
	const sent = fakeTelegram();
	const skills = await input("/skills");
	const add = button(skills, "Add skill");
	await deliver({
		callback_query: { id: "x", from: { id: 43 }, message: update(9, "x", 43).message, data: add },
	});
	expect(sent).toHaveLength(0);
	expect(button(await press(add), "Cancel")).toBeTruthy();
	expect(await input("/cancel")).toBe("Cancelled.");
	expect(await input("normal message")).toBeUndefined();
	expect(button(await input("/help"), "/resume")).toBeTruthy();
	expect(button(await input("/mcp"), "Add server")).toBeTruthy();
});

it("offers a choice before a reset and expires unanswered prompts", async () => {
	fakeTelegram();
	await input("/resume main");
	const select = await input("/reset");
	const warning = await press(button(select, "main, used"));
	expect(button(warning, "Reset main")).toMatch(/^reset:/u);
	const add = button(await input("/mcp"), "Add server");
	await press(add);
	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now + 600_001);
	try {
		expect(await input("ordinary")).toBeUndefined();
	} finally {
		clock.mockRestore();
	}
});
