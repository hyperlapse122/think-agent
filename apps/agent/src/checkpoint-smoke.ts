import { Workspace } from "@cloudflare/computer";
import { createGitClient } from "@cloudflare/computer/git";
import { DurableObject } from "cloudflare:workers";
import { Checkpoints } from "./checkpoints.ts";

const DIR = "/workspace";
const CLEANUP_DELAY_MS = 60_000;
const original = {
	"note.txt": "original checkpoint text\n",
	"removed.txt": "restore this file\n",
	"sample.bin": new Uint8Array([0, 200, 255, 10]),
};
const edited = {
	"note.txt": "edited checkpoint text\n",
	"added.txt": "keep this addition\n",
	"sample.bin": new Uint8Array([1, 0, 128]),
};

async function matchesFiles(workspace: Workspace, expected: Record<string, string | Uint8Array>) {
	const entries = (await workspace.fs.readdir(DIR)).filter(({ name }) => name !== ".git");
	if (entries.length !== Object.keys(expected).length) {
		return false;
	}
	for (const { name } of entries) {
		if (!Object.hasOwn(expected, name)) {
			return false;
		}
		const content = expected[name];
		const path = `${DIR}/${name}`;
		if (typeof content === "string") {
			if ((await workspace.fs.readFile(path, "utf8")) !== content) {
				return false;
			}
		} else {
			const bytes = await new Response(await workspace.fs.readFile(path)).bytes();
			if (
				bytes.length !== content.length ||
				!bytes.every((byte, index) => byte === content[index])
			) {
				return false;
			}
		}
	}
	return true;
}

export const checkpointStages = [
	"release",
	"reset",
	"alarm",
	"setup",
	"create",
	"edit",
	"diff",
	"undo",
	"inverse",
	"cleanup",
] as const;
type CheckpointStage = (typeof checkpointStages)[number];

async function exerciseCheckpoints(storage: DurableObjectStorage): Promise<true | CheckpointStage> {
	let stage: CheckpointStage = "setup";
	try {
		const workspace = new Workspace({
			storage,
			git: createGitClient(),
			defaultGitIdentity: { name: "Checkpoint smoke", email: "smoke@example.invalid" },
		});
		const { fs, git } = workspace;
		const checkpoints = new Checkpoints(workspace);
		await fs.mkdir(DIR, { recursive: true });
		for (const [name, content] of Object.entries(original)) {
			await fs.writeFile(`${DIR}/${name}`, content);
		}
		stage = "create";
		const start = await checkpoints.create("synthetic original");
		const branch = await git.currentBranch({ dir: DIR });
		if (!branch) {
			return stage;
		}

		stage = "edit";
		await fs.rm(`${DIR}/removed.txt`);
		for (const [name, content] of Object.entries(edited)) {
			await fs.writeFile(`${DIR}/${name}`, content);
		}
		stage = "diff";
		const diff = await checkpoints.diff(start.name);
		if (
			![
				"-original checkpoint text",
				"+edited checkpoint text",
				"-restore this file",
				"+keep this addition",
				"sample.bin",
			].every((marker) => diff.includes(marker))
		) {
			return stage;
		}

		stage = "undo";
		const undo = await checkpoints.undo(start.name);
		if (
			undo.restored !== start.name ||
			!(await matchesFiles(workspace, original)) ||
			(await git.currentBranch({ dir: DIR })) !== branch
		) {
			return stage;
		}

		stage = "inverse";
		const inverse = await checkpoints.undo(undo.undoThisWith);
		return inverse.restored === undo.undoThisWith &&
			(await matchesFiles(workspace, edited)) &&
			(await git.currentBranch({ dir: DIR })) === branch
			? true
			: stage;
	} catch {
		return stage;
	}
}

export class CheckpointSmoke extends DurableObject<Pick<Env, "RELEASE_SHA">> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	async run(release: string, diagnose = false) {
		if (!release || release !== this.env.RELEASE_SHA) {
			return diagnose ? "release" : false;
		}
		const result = await this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			let stage: CheckpointStage = "reset";
			try {
				await storage.deleteAll();
				// Arm recovery before creating any files, in case the object resets mid-run.
				stage = "alarm";
				await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
				try {
					return await exerciseCheckpoints(storage);
				} finally {
					stage = "cleanup";
					await storage.deleteAll();
				}
			} catch {
				return stage;
			}
		});
		return diagnose ? result : result === true;
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
	}
}
