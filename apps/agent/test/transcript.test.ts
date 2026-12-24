import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Transcript } from "../src/transcript.ts";
import { ask, command, fakeTelegram, model, resetFakes, toolResult } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

it("finds old text by a part of a word after a compaction and a restart", async () => {
	const sent = fakeTelegram();
	await ask(1101, "금요일에 배포를 진행하자", sent);
	await ask(1102, 'The "Blue" folder holds the contract with Émile', sent);
	const assistant = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(assistant, async (instance) => {
		for (let index = 0; index < 6; index++) {
			await instance.saveMessages([
				{
					id: `filler-${index}`,
					role: "user",
					parts: [{ type: "text", text: `filler ${"word ".repeat(12_000)}` }],
				},
			]);
		}
	});
	expect(model.background.length).toBeGreaterThan(0);
	await abortAllDurableObjects();
	expect(await command("/status")).toContain("compaction · mock-model-id: 0.0% cache hit");
	await runInDurableObject(await getAgentByName(exports.Assistant, "main"), (_instance, state) => {
		const transcript = new Transcript(state.storage.sql);
		expect(transcript.search("배포", 5)).toMatchObject([
			{ role: "user", text: "금요일에 배포를 진행하자", after: "assistant: pong" },
		]);
		expect(transcript.search('"blue" FOLDER', 5)).toHaveLength(1);
		expect(transcript.search("émile", 5)).toHaveLength(1);
		expect(transcript.search("nowhere", 5)).toEqual([]);
		expect(transcript.search("filler", 2)).toHaveLength(2);
	});
});

it("checks full transcript text before clipping search results and their neighbors", async () => {
	const sent = fakeTelegram();
	const credential = "ghp_" + "a".repeat(36);
	await runInDurableObject(await getAgentByName(exports.Assistant, "main"), async (instance) => {
		for (const [index, body] of [
			"safe search neighbor",
			"unique transcript match " + "x".repeat(258) + " " + credential,
			"x".repeat(286) + " " + credential,
		].entries()) {
			await instance.session.appendMessage({
				id: "credential-search-" + index,
				role: index === 1 ? "user" : "assistant",
				parts: [{ type: "text", text: body }],
			});
		}
	});
	const result = await toolResult(
		"search_conversation",
		{ query: "unique transcript match", limit: 1 },
		sent,
	);
	expect(result).toContain("safe search neighbor");
	expect(result).toContain("Content blocked by the credential scan.");
	expect(result).not.toContain("ghp_");
});
