import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Assistant } from "../src/assistant.ts";
import { ask, fakeTelegram, model, resetFakes } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("gives a conversation from before this memory the new instructions", async () => {
	const sent = fakeTelegram();
	const oldBlock = "Lasting facts and preferences about the user";
	// What an earlier deployment left: its own block in the recorded prompt, and no prompt shape.
	const earlier = vi
		.spyOn(Assistant.prototype, "configureContext")
		.mockReturnValue([
			{ label: "memory", whenChanged: "remind", provider: { get: async () => oldBlock } },
		]);
	const assistant = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(assistant, async (instance, state) => {
		// A turn records the prompt. This one bypasses Telegram, which would still hold its lock at
		// the restart.
		await instance.saveMessages([
			{ id: "earlier", role: "user", parts: [{ type: "text", text: "Hi" }] },
		]);
		await instance.workspace.fs.mkdir("/workspace", { recursive: true });
		await instance.workspace.fs.writeFile(
			"/workspace/restore.bin",
			new Uint8Array([0, 42, 128, 255]),
		);
		state.storage.kv.delete("prompt-shape");
	});
	expect(model.prompts[0]).toContain(oldBlock);
	earlier.mockRestore();
	await abortAllDurableObjects();
	const restarted = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(restarted, async (instance) => {
		const stream = await instance.workspace.fs.readFile("/workspace/restore.bin");
		expect(await new Response(stream).bytes()).toEqual(new Uint8Array([0, 42, 128, 255]));
	});

	model.prompts.length = 0;
	await ask(300, "Hello", sent);

	expect(model.prompts[0]).not.toContain(oldBlock);
	expect(model.prompts[0]).toContain("- second_brain: This is the user's second brain");
});
