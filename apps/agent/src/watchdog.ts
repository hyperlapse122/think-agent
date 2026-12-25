import type { Workspace } from "@cloudflare/computer";
import { createHash } from "node:crypto";
import { MAX_FILE_BYTES, workspaceFileEntry, workspaceFileText } from "./delegate-files.ts";

const HOUR = 3_600_000;
const MAX_SLOTS = 7 * 24;

type WatchSelection = { path: string; identity: string; version: number; epoch: number };
type Grant = {
	id: string;
	path: string;
	identity: string;
	revision: string;
	approved_at: number;
	expires_at: number;
	last_slot: number;
	failures: number;
};

export class Watchdogs {
	constructor(
		private workspace: Workspace,
		private env: Parameters<typeof workspaceFileText>[1],
		private now = Date.now,
	) {
		workspace.db.run(`CREATE TABLE IF NOT EXISTS watchdog_grant (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			id TEXT NOT NULL,
			path TEXT NOT NULL,
			identity TEXT NOT NULL,
			revision TEXT NOT NULL,
			approved_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			last_slot INTEGER NOT NULL DEFAULT 0,
			failures INTEGER NOT NULL DEFAULT 0
		)`);
		workspace.db.run(`CREATE TABLE IF NOT EXISTS watchdog_epoch (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			value INTEGER NOT NULL
		)`);
		workspace.db.run("INSERT OR IGNORE INTO watchdog_epoch VALUES (1, 0)");
	}

	select(path: string): WatchSelection | undefined {
		const { db } = this.workspace;
		return db.transactionSync(() => {
			const expired = db.scalar<string>(
				"SELECT id FROM watchdog_grant WHERE expires_at <= ?",
				this.now(),
			);
			if (expired) {
				this.remove(expired);
			}
			const file = this.entry(path);
			const epoch = this.epoch();
			if (file && epoch !== undefined) {
				return { path, identity: file.identity, version: file.version, epoch };
			}
		});
	}

	// The Think adapter must consume the exact one-time approval and install in one storage transaction.
	installApproved(selection: WatchSelection, expiresAt: number): string | undefined {
		const { db } = this.workspace;
		return db.transactionSync(() => {
			const now = this.now();
			if (
				!Number.isSafeInteger(expiresAt) ||
				expiresAt <= now ||
				expiresAt - now > MAX_SLOTS * HOUR
			) {
				return;
			}
			if (selection.epoch !== this.epoch() || db.scalar("SELECT 1 FROM watchdog_grant")) {
				return;
			}
			const file = this.entry(selection.path);
			if (!file || file.identity !== selection.identity || file.version !== selection.version) {
				return;
			}
			const revision = this.readRevision(selection.path, file);
			if (!revision || revision === "unavailable") {
				return;
			}
			const id = crypto.randomUUID();
			db.run(
				`INSERT INTO watchdog_grant
					(singleton, id, path, identity, revision, approved_at, expires_at)
					VALUES (1, ?, ?, ?, ?, ?, ?)`,
				id,
				selection.path,
				selection.identity,
				revision,
				now,
				expiresAt,
			);
			db.run("UPDATE watchdog_epoch SET value = value + 1 WHERE singleton = 1");
			return id;
		});
	}

	revoke(id: string): boolean {
		const { db } = this.workspace;
		return db.transactionSync(() => this.remove(id));
	}

	check(id: string) {
		const { db } = this.workspace;
		// Keep grant validation, lstat, and the path-based read in one synchronous
		// VFS transaction. Computer bypasses its path cache inside this transaction.
		return db.transactionSync(() => {
			const grant = db.one<Grant>("SELECT * FROM watchdog_grant WHERE id = ?", id);
			if (!grant) {
				return "inactive";
			}
			const now = this.now();
			if (now >= grant.expires_at) {
				this.remove(id);
				return "inactive";
			}
			const slot = Math.floor((now - grant.approved_at) / HOUR);
			if (slot <= grant.last_slot || slot > MAX_SLOTS) {
				return "not-due";
			}
			const file = this.entry(grant.path);
			if (!file || file.identity !== grant.identity) {
				this.remove(id);
				return "stopped";
			}
			const revision = this.readRevision(grant.path, file);
			if (!revision || (revision === "unavailable" && grant.failures >= 2)) {
				this.remove(id);
				return "stopped";
			}
			if (revision === "unavailable") {
				db.run(
					"UPDATE watchdog_grant SET last_slot = ?, failures = failures + 1 WHERE id = ?",
					slot,
					id,
				);
				return "unavailable";
			}
			db.run(
				"UPDATE watchdog_grant SET last_slot = ?, revision = ?, failures = 0 WHERE id = ?",
				slot,
				revision,
				id,
			);
			return fileChanged(grant.revision, revision) ? "changed" : "unchanged";
		});
	}

	private epoch() {
		return this.workspace.db.scalar<number>("SELECT value FROM watchdog_epoch WHERE singleton = 1");
	}

	private remove(id: string) {
		const { db } = this.workspace;
		if (!db.scalar("DELETE FROM watchdog_grant WHERE id = ? RETURNING 1", id)) {
			return false;
		}
		db.run("UPDATE watchdog_epoch SET value = value + 1 WHERE singleton = 1");
		return true;
	}

	private entry(path: string) {
		try {
			const file = workspaceFileEntry(this.workspace, this.env, path);
			if (!file || file.stat.ino <= 0) {
				return;
			}
			const version = this.workspace.db.scalar<number>(
				"SELECT rev FROM vfs_nodes WHERE inode = ?",
				file.stat.ino,
			);
			if (version !== undefined) {
				return { ...file, identity: JSON.stringify([...file.parents, file.stat.ino]), version };
			}
		} catch {
			return;
		}
	}

	private readRevision(path: string, file: NonNullable<ReturnType<Watchdogs["entry"]>>) {
		let bytes: Uint8Array;
		try {
			bytes = file.fs.readRangeSync(path, 0, MAX_FILE_BYTES + 1);
		} catch {
			return "unavailable";
		}
		try {
			if (workspaceFileText(bytes, this.env, true) !== undefined) {
				const { stat, version } = file;
				return createHash("sha256")
					.update(JSON.stringify([stat.ino, stat.ctimeMs, stat.mtimeMs, version, stat.mode]))
					.update(bytes)
					.digest("hex");
			}
		} catch {
			return;
		}
	}
}

function fileChanged(previous: string, current: string) {
	return previous !== current;
}
