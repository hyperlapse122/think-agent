import "../src/index.ts";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { Checkpoints } from "../src/checkpoints.ts";
import { resetFakes } from "./harness.ts";

resetFakes();

it("puts back text, binary, deleted and added files, and can undo that too", async () => {
	const assistant = await getAgentByName(exports.Assistant, "checkpoints");
	await runInDurableObject(assistant, async ({ workspace: { fs, git }, workspace }) => {
		const checkpoints = new Checkpoints(workspace);
		const bytes = async (path: string) =>
			Array.from(await new Response(await fs.readFile(`/workspace/${path}`)).bytes());
		const text = async (path: string) =>
			new Response(await fs.readFile(`/workspace/${path}`)).text();
		await fs.mkdir("/workspace/docs", { recursive: true });
		await fs.writeFile("/workspace/docs/a.md", "first");
		await fs.writeFile("/workspace/deleted.txt", "keep me");
		await fs.writeFile("/workspace/image.bin", new Uint8Array([0, 200, 255, 10]));
		const { name } = await checkpoints.create("start");
		expect(name).toBe("checkpoint-1");

		await fs.writeFile("/workspace/docs/a.md", "broken");
		await fs.writeFile("/workspace/image.bin", new Uint8Array([1]));
		await fs.rm("/workspace/deleted.txt");
		await fs.writeFile("/workspace/new.txt", "added");
		expect(await checkpoints.diff(name)).toContain("+broken");
		const head = await git.currentBranch({ dir: "/workspace" });

		const { undoThisWith } = await checkpoints.undo(name);
		expect(await text("docs/a.md")).toBe("first");
		expect(await text("deleted.txt")).toBe("keep me");
		expect(await bytes("image.bin")).toEqual([0, 200, 255, 10]);
		await expect(text("new.txt")).rejects.toThrow();
		expect(await git.currentBranch({ dir: "/workspace" })).toBe(head);

		await checkpoints.undo(undoThisWith);
		expect(await text("docs/a.md")).toBe("broken");
		expect(await text("new.txt")).toBe("added");
		await expect(text("deleted.txt")).rejects.toThrow();
		expect((await checkpoints.list()).map((entry) => entry.name)).toEqual([
			"checkpoint-1",
			"checkpoint-2",
			"checkpoint-3",
		]);
		await expect(checkpoints.undo("checkpoint-9")).rejects.toThrow("No checkpoint");
	});
});
