import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ModelSettings } from "../src/model-settings.ts";
import type { Reply } from "../src/telegram.ts";
import { model, resetFakes, spyOnGateway } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();

function button(reply: Reply | undefined, label: string) {
	const found =
		typeof reply === "object" && reply.buttons.flat().find((b) => b.text.includes(label));
	if (!found) {
		throw new Error("No button " + label);
	}
	expect(new TextEncoder().encode(found.callback_data).length).toBeLessThanOrEqual(64);
	return found.callback_data;
}
function modelMenu() {
	spyOnGateway().mockImplementation(async () =>
		Response.json({
			data: [env.ASSISTANT_MODEL, "claude-other"].map((id) => ({
				id,
				display_name: id,
				capabilities: { effort: { supported: true, high: { supported: true } } },
			})),
			has_more: false,
		}),
	);
	vi.spyOn(env.AI, "models").mockResolvedValue([]);
	const name = crypto.randomUUID();
	const owner = () => getAgentByName(exports.Assistant, name);
	return {
		owner,
		input: async (text: string) =>
			(await owner()).ownerInput(text, "https://agent.test", crypto.randomUUID()),
		press: async (data: string) => (await owner()).menuPress(data, "https://agent.test"),
	};
}

const changed = { text: expect.stringMatching(/changed.*Open \/model/u) };

it("rejects legacy unversioned reset buttons even on fresh settings", async () => {
	const { owner, press } = modelMenu();
	await runInDurableObject(await owner(), (_, state) => {
		state.storage.sql.exec(
			"INSERT INTO owner_menus VALUES (?,?,?)",
			"legacy",
			JSON.stringify([{ command: "/model set reset" }]),
			Date.now() + 60_000,
		);
	});
	expect(await press("menu:legacy:0")).toMatchObject(changed);
});

it("rejects a reset opened before a dedicated choice even after restart", async () => {
	const { input, press } = modelMenu();
	const reset = button(await input("/model"), "Restore deployment defaults");
	await press(button(await input("/model compaction"), "claude-other"));
	await abortAllDurableObjects();
	expect(await press(reset)).toMatchObject(changed);
	expect(await input("/model")).toMatchObject({
		text: expect.stringContaining("Compaction: claude-other"),
	});
	expect(model.prompts).toHaveLength(0);
	expect(model.background).toHaveLength(0);
});

it("rejects a primary choice when a newer choice wins during catalog lookup", async () => {
	const { input, press, owner } = modelMenu();
	const old = button(await input("/model primary"), "claude-other");
	const newer = button(await input("/model primary"), env.ASSISTANT_MODEL);
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const catalog = ModelSettings.prototype.catalog;
	const lookup = vi
		.spyOn(ModelSettings.prototype, "catalog")
		.mockImplementationOnce(async function (this: ModelSettings, provider) {
			started.resolve();
			await resume.promise;
			return catalog.call(this, provider);
		});
	const pending = press(old);
	try {
		await started.promise;
		await press(newer);
	} finally {
		resume.resolve();
		lookup.mockRestore();
	}
	expect(await pending).toMatchObject(changed);
	expect((await (await owner()).resolveModels()).primary).toBe(env.ASSISTANT_MODEL);
});

it("shares revisions between primary and effort while keeping fallback independent", async () => {
	const { input, press, owner } = modelMenu();
	const primary = button(await input("/model primary"), "claude-other");
	const effort = button(await input("/model effort"), "Model default");
	const fallback = button(await input("/model fallback"), "Turn fallback off");
	const reset = button(await input("/model"), "Restore deployment defaults");
	await press(button(await input("/model effort"), "high"));
	expect(await press(primary)).toMatchObject(changed);
	expect(await press(effort)).toMatchObject(changed);
	expect(await press(reset)).toMatchObject(changed);
	expect(await press(fallback)).toMatchObject({ text: expect.stringContaining("Fallback: Off") });
	expect((await (await owner()).resolveModels()).effort).toBe("high");
});

it("expires old choices after changing back or restoring defaults", async () => {
	const { input, press } = modelMenu();
	const effort = button(await input("/model effort"), "high");
	const fallback = button(await input("/model fallback"), "Turn fallback off");
	await press(button(await input("/model primary"), "claude-other"));
	await press(button(await input("/model primary"), "Use deployment default"));
	await press(button(await input("/model fallback"), "Turn fallback off"));
	await press(button(await input("/model fallback"), "Use deployment default"));
	expect(await press(effort)).toMatchObject(changed);
	expect(await press(fallback)).toMatchObject(changed);
	const old = button(await input("/model primary"), "claude-other");
	await press(button(await input("/model"), "Restore deployment defaults"));
	expect(await press(old)).toMatchObject(changed);
});
