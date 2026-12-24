import type { Workspace } from "@cloudflare/computer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { workspaceCheck } from "./delegate-check.ts";
import { learningRefusal } from "./learn.ts";

export const WORKSPACE_READ = "workspace_read";
export const FILE_SELECTION_REJECTED =
	"The workspace file selection is unavailable. Send a new private /delegate_files command with current files.";
const MAX_FILE_BYTES = 8192;

export const FILE_EDIT_REFUSED = "No workspace file changed. The edit is unavailable or stale.";
export const FILE_EDIT_ACTION = "apply_delegated_edit";
export const FILE_EDIT_TURN = "delegate-edit:";
export const fileEditActionInput = z.strictObject({ run: z.string() });
export const fileEditOutput = z.strictObject({ replacement: z.string() });
export type FileEditBinding = { run: string; call: string; digest: string };

export function validFileEditText(text: string, env: Parameters<typeof learningRefusal>[1]) {
	return (
		text.isWellFormed() &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replaceAll(/[\t\r\n]/gu, "")) &&
		new TextEncoder().encode(text).byteLength <= MAX_FILE_BYTES &&
		!learningRefusal(text, env)
	);
}

export function workspaceEditWrites(
	storage: DurableObjectStorage,
	workspace: () => Workspace,
	env: Parameters<typeof learningRefusal>[1],
) {
	return {
		validText: (text: string) => validFileEditText(text, env),
		transaction: <T>(apply: () => T) => storage.transactionSync(apply),
		write: (path: string, text: string, mode: number) =>
			workspace().provider().writeFileSync(path, text, { mode }),
	};
}

export function editablePath(path: string) {
	return !/\/(?:agents|skill|soul)\.md$/iu.test(path);
}

export const workspacePath = z
	.string()
	.max(512)
	.refine((path) => {
		const parts = path.split("/");
		return (
			parts[0] === "" &&
			parts[1] === "workspace" &&
			parts.length >= 3 &&
			parts.slice(2).every((part) => part && !part.startsWith(".")) &&
			!/[\\%\p{Cc}\p{Cf}]/u.test(path) &&
			!/\/(?:credentials?|secrets?|passwords?|tokens?|private[-_]keys?)(?:[./_-]|$)/iu.test(path) &&
			/\.(?:md|txt)$/iu.test(path)
		);
	});

export const workspaceFilePaths = z
	.array(workspacePath)
	.max(4)
	.refine((paths) => new Set(paths).size === paths.length);

export const fileSelectionSchema = z.object({
	epoch: z.string(),
	request: z.string(),
	editFile: workspacePath.optional(),
	check: workspaceCheck.optional(),
	files: z
		.array(z.object({ path: workspacePath, revision: z.string() }))
		.min(1)
		.max(4),
});
export type FileSelection = z.infer<typeof fileSelectionSchema>;

export function readWorkspaceFile(
	workspace: Workspace,
	env: Parameters<typeof learningRefusal>[1],
	path: string,
	forEdit = false,
	forCheck = false,
) {
	if (!workspacePath.safeParse(path).success || learningRefusal(path, env)) {
		return;
	}
	try {
		const fs = workspace.provider();
		let directory = "";
		for (const part of path.slice(1).split("/").slice(0, -1)) {
			directory += "/" + part;
			if (!fs.lstatSync(directory).isDirectory()) {
				return;
			}
		}
		const stat = fs.lstatSync(path);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) {
			return;
		}
		const bytes = fs.readRangeSync(path, 0, MAX_FILE_BYTES + 1);
		if (bytes.byteLength > MAX_FILE_BYTES) {
			return;
		}
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: forEdit || forCheck }).decode(
			bytes,
		);
		if (/\p{Cc}/u.test(text.replaceAll(/[\t\r\n]/gu, "")) || learningRefusal(text, env)) {
			return;
		}
		const identity = [stat.ino, stat.ctimeMs, stat.mtimeMs];
		if (forEdit || forCheck) {
			// Computer's VFS has a monotonic inode revision. Its stat timestamps can tie.
			const rev = workspace.db.scalar<number>(
				"SELECT rev FROM vfs_nodes WHERE inode = ?",
				stat.ino,
			);
			if (
				rev === undefined ||
				(forEdit && (!(stat.mode & 0o200) || !editablePath(path) || !validFileEditText(text, env)))
			) {
				return;
			}
			identity.push(rev, stat.mode);
		}
		const revision = createHash("sha256")
			.update(JSON.stringify(identity))
			.update(bytes)
			.digest("hex");
		return { text, revision, mode: stat.mode };
	} catch {
		return;
	}
}
