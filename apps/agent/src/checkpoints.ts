import type { Workspace } from "@cloudflare/computer";
import { tool } from "ai";
import { z } from "zod";
import { checkToolOutput } from "./tool-output.ts";

const DIR = "/workspace";
const PREFIX = "checkpoint-";
const MAX_DIFF_CHARS = 20_000;

/** Snapshots of the workspace, kept as commits and tags in its own Git repository. */
export class Checkpoints {
	constructor(private workspace: Workspace) {}

	private get git() {
		return this.workspace.git;
	}

	private async names() {
		const tags = await this.git.tagList({ dir: DIR }).catch(() => []);
		return tags
			.filter((tag) => tag.startsWith(PREFIX))
			.sort((a, b) => Number(a.slice(PREFIX.length)) - Number(b.slice(PREFIX.length)));
	}

	async create(label: string) {
		await this.workspace.fs.mkdir(DIR, { recursive: true });
		const started = await this.git.revParse({ dir: DIR, ref: "HEAD" }).then(
			() => true,
			() => false,
		);
		if (!started) {
			await this.git.init({ dir: DIR });
		}
		const changes = await this.git.status({ dir: DIR });
		const removed = changes.filter(({ worktree }) => worktree === "D").map(({ path }) => path);
		// Git has recorded a deletion in the index already.
		const changed = changes
			.filter(({ index, worktree }) => worktree !== "D" && !(index === "D" && worktree === " "))
			.map(({ path }) => path);
		if (removed.length > 0) {
			await this.git.rm({ dir: DIR, paths: removed });
		}
		if (changed.length > 0) {
			await this.git.add({ dir: DIR, paths: changed });
		}
		if (changes.length > 0 || !started) {
			await this.git.commit({ dir: DIR, message: `Checkpoint: ${label}` });
		}
		const last = (await this.names()).at(-1);
		const name = `${PREFIX}${Number(last?.slice(PREFIX.length) ?? 0) + 1}`;
		await this.git.tag({ dir: DIR, name });
		return { name, files: changes.length };
	}

	async list() {
		return Promise.all(
			(await this.names()).slice(-20).map(async (name) => {
				const { message, committer } = await this.git.show({ dir: DIR, ref: name });
				return {
					name,
					message: message.trim(),
					created: new Date(committer.timestamp * 1000).toISOString(),
				};
			}),
		);
	}

	async diff(name: string) {
		await this.find(name);
		const text = checkToolOutput(await this.git.diff({ dir: DIR, ref: name }));
		return text.length > MAX_DIFF_CHARS
			? `${text.slice(0, MAX_DIFF_CHARS).toWellFormed()}\n[The diff is cut here.]`
			: text || "No tracked file changed.";
	}

	/** Puts the files back. The branch stays, and a checkpoint of the current files comes first. */
	async undo(name: string) {
		await this.find(name);
		const before = await this.create(`before undo to ${name}`);
		const target = await this.git.lsFiles({ dir: DIR, ref: name });
		const wanted = new Set(target);
		const extra = (await this.git.lsFiles({ dir: DIR, ref: before.name })).filter(
			(path) => !wanted.has(path),
		);
		if (extra.length > 0) {
			for (const path of extra) {
				await this.workspace.fs.rm(`${DIR}/${path}`);
			}
			// This only updates the index, which otherwise blocks a file and a folder of one name.
			await this.git.rm({ dir: DIR, paths: extra });
		}
		// A file can come back where a folder is now.
		for (const path of target.filter((file) => extra.some((old) => old.startsWith(`${file}/`)))) {
			await this.workspace.fs.rm(`${DIR}/${path}`, { recursive: true, force: true });
		}
		if (target.length > 0) {
			await this.git.checkout({ dir: DIR, ref: name, paths: target, force: true });
		}
		return { restored: name, undoThisWith: before.name };
	}

	private async find(name: string) {
		if (!(await this.names()).includes(name)) {
			throw new Error(`No checkpoint named ${name}.`);
		}
	}

	tool() {
		return tool({
			description:
				"Save all files under /workspace before a risky change, compare them with a saved state, or put that state back. It commits to the Git repository in /workspace and skips ignored files.",
			inputSchema: z.object({
				request: z.union([
					z.object({
						operation: z.literal("create"),
						label: z.string().trim().min(1).max(100),
					}),
					z.object({ operation: z.literal("list") }),
					z.object({ operation: z.enum(["diff", "undo"]), name: z.string() }),
				]),
			}),
			execute: async ({ request }) => {
				switch (request.operation) {
					case "create":
						return this.create(request.label);
					case "list":
						return this.list();
					case "diff":
						return this.diff(request.name);
					case "undo":
						return this.undo(request.name);
				}
			},
		});
	}
}
