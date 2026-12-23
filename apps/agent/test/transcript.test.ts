import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Transcript } from "../src/transcript.ts";
import { ask, fakeTelegram, model, resetFakes } from "./harness.ts";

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
