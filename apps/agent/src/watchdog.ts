import type { Workspace } from "@cloudflare/computer";
import { createHash } from "node:crypto";
import { MAX_FILE_BYTES, workspaceFileEntry, workspaceFileText } from "./delegate-files.ts";

import type { Deliveries } from "./deliveries.ts";

const HOUR = 3_600_000;
const MAX_SLOTS = 7 * 24;

type WatchSelection = {
	path: string;
	identity: string;
	version: number;
	epoch: number;
	destination: string;
};
type Grant = {
	id: string;
	path: string;
	identity: string;
	revision: string;
	approved_at: number;
	expires_at: number;
	last_slot: number;
	failures: number;
	sequence: number;
	destination_binding: string | null;
};

export class Watchdogs {
	constructor(
		private workspace: Workspace,
		private env: Parameters<typeof workspaceFileText>[1],
		private deliveries: Deliveries,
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
			failures INTEGER NOT NULL DEFAULT 0,
			sequence INTEGER NOT NULL DEFAULT 0,
			destination_binding TEXT
		)`);
		const columns = workspace.db.all<{ name: string }>("PRAGMA table_info(watchdog_grant)");
		if (!columns.some(({ name }) => name === "sequence")) {
			workspace.db.run("ALTER TABLE watchdog_grant ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0");
		}
		if (!columns.some(({ name }) => name === "destination_binding")) {
			workspace.db.run("ALTER TABLE watchdog_grant ADD COLUMN destination_binding TEXT");
		}
		workspace.db.run(`CREATE TABLE IF NOT EXISTS watchdog_epoch (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			value INTEGER NOT NULL
		)`);
		workspace.db.run("INSERT OR IGNORE INTO watchdog_epoch VALUES (1, 0)");
	}

	select(path: string): WatchSelection | undefined {
		const { db } = this.workspace;
		return db.transactionSync(() => {
			const existing = db.scalar<string>("SELECT id FROM watchdog_grant");
			if (existing) {
				this.activeGrant(existing);
			}
			const file = this.entry(path);
			const epoch = this.epoch();
			const destination = this.deliveries.watchDestination(true);
			if (file && epoch !== undefined && destination !== null) {
				return { path, identity: file.identity, version: file.version, epoch, destination };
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
			const binding = this.deliveries.watchDestination();
			if (binding === null || binding !== selection.destination) {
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
					(singleton, id, path, identity, revision, approved_at, expires_at, destination_binding)
					VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
				id,
				selection.path,
				selection.identity,
				revision,
				now,
				expiresAt,
				binding,
			);
			db.run("UPDATE watchdog_epoch SET value = value + 1 WHERE singleton = 1");
			return id;
		});
	}

	revoke(id: string): boolean {
		const { db } = this.workspace;
		return db.transactionSync(() => this.remove(id));
	}

	async check(id: string) {
		const { db } = this.workspace;
		const claim = db.transactionSync(() => {
			const grant = this.activeGrant(id);
			if (!grant) {
				return "inactive" as const;
			}
			const slot = Math.floor((this.now() - grant.approved_at) / HOUR);
			if (slot <= grant.last_slot || slot > MAX_SLOTS) {
				return "not-due" as const;
			}
			if (this.deliveries.hasInFlight(this.prefix(id))) {
				return this.selectedFile(grant) ? ("waiting" as const) : ("stopped" as const);
			}
			db.run("UPDATE watchdog_grant SET last_slot = ? WHERE id = ?", slot, id);
			return { slot, revision: grant.revision };
		});
		if (typeof claim === "string") {
			return claim;
		}

		// A failed sample leaves the slot claimed. Keep validation, the VFS read,
		// and the cursor and queue changes in the same transaction.
		const sample = db.transactionSync(() => {
			const grant = this.activeGrant(id);
			if (!grant || grant.last_slot !== claim.slot || grant.revision !== claim.revision) {
				return "inactive";
			}
			const file = this.selectedFile(grant);
			if (!file) {
				return "stopped";
			}
			const revision = this.readRevision(grant.path, file);
			if (!revision || (revision === "unavailable" && grant.failures >= 2)) {
				this.remove(id);
				return "stopped";
			}
			if (revision === "unavailable") {
				db.run("UPDATE watchdog_grant SET failures = failures + 1 WHERE id = ?", id);
				return "unavailable";
			}
			if (!fileChanged(grant.revision, revision)) {
				db.run("UPDATE watchdog_grant SET failures = 0 WHERE id = ?", id);
				return "unchanged";
			}
			const sequence = grant.sequence + 1;
			const key = `${this.prefix(id)}${sequence}`;
			db.run(
				"UPDATE watchdog_grant SET revision = ?, sequence = ?, failures = 0 WHERE id = ?",
				revision,
				sequence,
				id,
			);
			if (!this.deliveries.insert({ key, kind: "watch", text: `Watch ${id} changed.` })) {
				throw new Error("Watch notice could not be queued.");
			}
			return { key };
		});
		if (typeof sample === "string") {
			return sample;
		}
		await this.deliveries.launchPending(sample.key);
		return "changed";
	}

	allowsDelivery(key: string, binding: string | null, resend: boolean) {
		return this.workspace.db.transactionSync(() => {
			const [, id] = key.split(":");
			if (!id) {
				return false;
			}
			const grant = this.activeGrant(id);
			const prefix = this.prefix(id);
			const sequence = Number(key.slice(prefix.length));
			return (
				grant !== undefined &&
				binding === grant.destination_binding &&
				Number.isSafeInteger(sequence) &&
				sequence > 0 &&
				sequence <= grant.sequence &&
				key === `${prefix}${sequence}` &&
				this.selectedFile(grant) !== undefined &&
				(!resend || !this.deliveries.hasInFlight(prefix))
			);
		});
	}

	private activeGrant(id: string) {
		const grant = this.workspace.db.one<Grant>("SELECT * FROM watchdog_grant WHERE id = ?", id);
		if (!grant) {
			return;
		}
		if (
			this.now() >= grant.expires_at ||
			grant.destination_binding === null ||
			grant.destination_binding !== this.deliveries.watchDestination()
		) {
			this.remove(id);
			return;
		}
		return grant;
	}

	private selectedFile(grant: Grant) {
		const file = this.entry(grant.path);
		if (file?.identity === grant.identity) {
			return file;
		}
		this.remove(grant.id);
	}

	private prefix(id: string) {
		return `watch:${id}:${this.epoch()}:`;
	}

	private epoch() {
		return this.workspace.db.scalar<number>("SELECT value FROM watchdog_epoch WHERE singleton = 1");
	}

	private remove(id: string) {
		const { db } = this.workspace;
		if (!db.scalar("DELETE FROM watchdog_grant WHERE id = ? RETURNING 1", id)) {
			return false;
		}
		this.deliveries.retire(this.prefix(id));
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
