import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { z } from "zod";

export const WORKSPACE_CHECK = "workspace_check";
export const workspaceCheck = z.enum(["json", "nonempty", "final-newline"]);
export type WorkspaceCheck = z.infer<typeof workspaceCheck>;
export const workspaceCheckOutcome = z.enum(["passed", "failed", "unavailable"]);
export type WorkspaceCheckOutcome = z.infer<typeof workspaceCheckOutcome>;
export type WorkspaceCheckInput = { check: WorkspaceCheck; files: Array<string> };

const BACKEND = "delegated-check";

// Only this module executes. The selected text and check name are structured inputs.
const CHECK_SOURCE = `
export default ({ check, files }) => files.every((text) => {
	switch (check) {
		case "json":
			try {
				JSON.parse(text);
				return true;
			} catch {
				return false;
			}
		case "nonempty":
			return text.trim().length > 0;
		case "final-newline":
			return text.endsWith("\\n");
		default:
			throw new Error("Unknown check");
	}
});
`;

export async function runWorkspaceCheck(
	loader: Env["LOADER"],
	storage: DurableObjectStorage,
	input: WorkspaceCheckInput,
	signal?: AbortSignal,
): Promise<WorkspaceCheckOutcome> {
	signal?.throwIfAborted();
	const workspace = new Workspace({
		storage,
		output: false,
		backends: [
			new CodemodeBackend({
				id: BACKEND,
				loader,
				root: `/delegated-check-${crypto.randomUUID()}`,
				access: "read",
				compatibilityFlags: [],
				globalOutbound: null,
				onInterrupt: "fail",
				keepAliveIntervalMs: 0,
				maxCpuMs: 100,
				maxTimeoutMs: 2000,
				maxInputBytes: 70_000,
				maxStdioBytes: 256,
				maxResultBytes: 16,
			}),
		],
	});
	try {
		using execution = await workspace.runtime.exec(CHECK_SOURCE, {
			backend: BACKEND,
			input,
			output: false,
		});
		const abort = () => void execution.kill().catch(() => {});
		signal?.addEventListener("abort", abort, { once: true });
		try {
			signal?.throwIfAborted();
			const { status, exitCode, value, stdout, stderr } = await execution.result();
			signal?.throwIfAborted();
			if (
				status !== "completed" ||
				exitCode !== 0 ||
				stdout.length ||
				stderr.length ||
				typeof value !== "boolean"
			) {
				return "unavailable";
			}
			return value ? "passed" : "failed";
		} finally {
			signal?.removeEventListener("abort", abort);
			await workspace.runtime.disposeExec(execution.id, { backend: BACKEND });
		}
	} finally {
		await workspace.close();
	}
}
