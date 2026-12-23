import { createHash } from "node:crypto";
import type { McpServers } from "./mcp.ts";
import type { Outgoing } from "./deliveries.ts";

export const SIGN_IN_SUCCESS = "Signed in. You can close this page.";
export const SIGN_IN_FAILURE = "The sign-in failed. You can close this page.";

export function signInKey(state: string) {
	return createHash("sha256").update(state).digest("hex");
}

type Result = { id: string; server: string; success: number };

/** Keep the result until the delivery queue has accepted the same key. */
export class SignInResults {
	constructor(
		private sql: SqlStorage,
		private servers: McpServers,
		private tell: (message: Outgoing) => Promise<boolean>,
	) {}
	setUp() {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS sign_in_results (id TEXT PRIMARY KEY, server TEXT NOT NULL, success INTEGER NOT NULL DEFAULT 0)",
		);
	}
	begin(state: string) {
		const id = signInKey(state);
		const server = this.servers.signIn(id);
		if (server) {
			this.sql.exec("INSERT OR IGNORE INTO sign_in_results (id,server) VALUES (?,?)", id, server);
		}
		return id;
	}
	exchanged(state: string) {
		this.sql.exec("UPDATE sign_in_results SET success=1 WHERE id=?", signInKey(state));
	}
	async resume() {
		for (const { id } of this.sql
			.exec<{ id: string }>("SELECT id FROM sign_in_results")
			.toArray()) {
			await this.finish(id);
		}
	}
	async finish(id: string) {
		const [row] = this.sql.exec<Result>("SELECT * FROM sign_in_results WHERE id=?", id).toArray();
		if (!row) {
			return;
		}
		const { server, success } = row;
		let text = `${server} sign-in failed. Send /mcp reconnect ${server} for a new link.`;
		if (!success && this.servers.isGitHub(server)) {
			text += " Check that the GitHub App is installed and your organization has approved it.";
		}
		if (success) {
			let tools = "";
			try {
				tools = this.servers.toolsForSignIn(server);
			} catch {
				// The connection may still be starting.
			}
			text = `Signed in to ${server}.${tools ? "\n" + tools : ""}`;
		}
		await this.tell({ key: "mcp-result:" + id, kind: "alert", text });
		this.servers.forgetSignIn(id);
		this.sql.exec("DELETE FROM sign_in_results WHERE id=?", id);
	}
}
