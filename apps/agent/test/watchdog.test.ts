import { Workspace } from "@cloudflare/computer";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Watchdogs } from "../src/watchdog.ts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const PATH = "/workspace/nested/notes.md";
const SECRET = "synthetic-owner-credential-test-marker";

function fixture(name: string, test: (storage: DurableObjectStorage) => void) {
	return runInDurableObject(exports.SkillSmoke.getByName(`watchdog-${name}`), (_, { storage }) =>
		test(storage),
	);
}

it.each(["file", "parent", "parent-symlink", "hard-link"] as const)(
	"stops before reading after %s substitution",
	async (kind) => {
		await fixture(kind, (storage) => {
			const workspace = new Workspace({ storage });
			const fs = workspace.provider();
			fs.mkdirSync("/workspace/nested", { recursive: true });
			fs.writeFileSync(PATH, "baseline");
			let now = 0;
			const watchdog = new Watchdogs(workspace, {}, () => now);
			const selection = watchdog.select(PATH)!;
			const id = watchdog.installApproved(selection, WEEK)!;
			expect(id).toBeTypeOf("string");

			if (kind === "file") {
				fs.unlinkSync(PATH);
				fs.writeFileSync(PATH, "replacement marker");
			} else if (kind === "parent") {
				fs.renameSync("/workspace/nested", "/workspace/old");
				fs.mkdirSync("/workspace/nested");
				fs.renameSync("/workspace/old/notes.md", PATH);
			} else if (kind === "parent-symlink") {
				fs.renameSync("/workspace/nested", "/workspace/old");
				fs.symlinkSync("/workspace/old", "/workspace/nested");
			} else {
				fs.linkSync(PATH, "/workspace/other.md");
			}

			const read = vi.spyOn(fs, "readRangeSync");
			now = HOUR;
			expect(watchdog.check(id)).toBe("stopped");
			expect(read).not.toHaveBeenCalled();
			now += HOUR;
			expect(watchdog.check(id)).toBe("inactive");
			expect(read).not.toHaveBeenCalled();
		});
	},
);

it("binds approval to the selected revision without reading before installation", async () => {
	await fixture("approval", (storage) => {
		const workspace = new Workspace({ storage, now: () => 0 });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "baseline");
		const watchdog = new Watchdogs(workspace, {}, () => 0);
		const read = vi.spyOn(fs, "readRangeSync");
		const selection = watchdog.select(PATH)!;
		expect(selection).toBeDefined();
		expect(read).not.toHaveBeenCalled();

		fs.writeFileSync(PATH, "changed!");
		expect(watchdog.installApproved(selection, WEEK)).toBeUndefined();
		expect(read).not.toHaveBeenCalled();

		const fresh = watchdog.select(PATH)!;
		expect(watchdog.installApproved(fresh, WEEK + 1)).toBeUndefined();
		expect(watchdog.installApproved(fresh, 0)).toBeUndefined();
		expect(read).not.toHaveBeenCalled();
		const id = watchdog.installApproved(fresh, WEEK)!;
		expect(id).toBeTypeOf("string");
		expect(watchdog.installApproved(fresh, WEEK)).toBeUndefined();
		expect(read).toHaveBeenCalledTimes(1);

		const duringGrant = watchdog.select(PATH)!;
		expect(watchdog.revoke(id)).toBe(true);
		expect(watchdog.installApproved(fresh, WEEK)).toBeUndefined();
		expect(watchdog.installApproved(duringGrant, WEEK)).toBeUndefined();
		expect(read).toHaveBeenCalledTimes(1);
		expect(watchdog.installApproved(watchdog.select(PATH)!, WEEK)).toBeTypeOf("string");
	});
});

it("reads the selected inode even when another workspace instance made the path cache stale", async () => {
	await fixture("cached-path", (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, SECRET);
		expect(fs.readRangeSync(PATH, 0, 8192).toString()).toBe(SECRET);

		const writer = new Workspace({ storage }).provider();
		writer.renameSync(PATH, "/workspace/old.md");
		writer.writeFileSync(PATH, "approved");
		const watchdog = new Watchdogs(workspace, { OWNER_CLIENT_SECRET: SECRET }, () => 0);
		expect(watchdog.installApproved(watchdog.select(PATH)!, WEEK)).toBeTypeOf("string");
	});
});

it("persists the cursor and enforces cadence, expiry and revocation before reading", async () => {
	await fixture("cadence", (storage) => {
		const workspace = new Workspace({ storage, now: () => 0 });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "A");
		let now = 0;
		const open = () => new Watchdogs(workspace, {}, () => now);
		const watchdog = open();
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		const read = vi.spyOn(fs, "readRangeSync");

		expect(watchdog.check(id)).toBe("not-due");
		now = HOUR;
		expect(watchdog.check(id)).toBe("unchanged");
		fs.chmodSync(PATH, 0o400);
		now += HOUR;
		expect(watchdog.check(id)).toBe("changed");
		expect(open().check(id)).toBe("not-due");
		fs.writeFileSync(PATH, "B");
		now += 2 * HOUR;
		expect(open().check(id)).toBe("changed");
		fs.writeFileSync(PATH, "A");
		now += HOUR;
		expect(open().check(id)).toBe("changed");
		for (now += HOUR; now < WEEK; now += HOUR) {
			expect(watchdog.check(id)).toBe("unchanged");
		}
		expect(watchdog.check(id)).toBe("inactive");
		expect(read).toHaveBeenCalledTimes(166);
		expect(storage.sql.exec("SELECT path, revision FROM watchdog_grant").toArray()).toEqual([]);

		const fresh = watchdog.installApproved(watchdog.select(PATH)!, now + WEEK)!;
		expect(fresh).not.toBe(id);
		expect(watchdog.revoke(id)).toBe(false);
		expect(watchdog.revoke(fresh)).toBe(true);
		now += HOUR;
		read.mockClear();
		expect(open().check(fresh)).toBe("inactive");
		expect(read).not.toHaveBeenCalled();
	});
});

it("rejects unsafe paths and contents with fixed results", async () => {
	await fixture("unsafe", (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "A");
		fs.symlinkSync(PATH, "/workspace/link.md");
		let now = 0;
		const watchdog = new Watchdogs(workspace, { OWNER_CLIENT_SECRET: SECRET }, () => now);
		for (const path of [
			"/workspace/nested/../notes.md",
			"/workspace/link.md",
			"/workspace/secrets.md",
			"/workspace/.hidden.md",
			"/workspace/missing.md",
		]) {
			expect(watchdog.select(path)).toBeUndefined();
		}
		const read = vi.spyOn(fs, "readRangeSync");
		const sized = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		expect(sized).toBeTypeOf("string");
		read.mockClear();
		fs.writeFileSync(PATH, "x".repeat(8193));
		expect(watchdog.select(PATH)).toBeUndefined();
		now += HOUR;
		expect(watchdog.check(sized)).toBe("stopped");
		expect(read).not.toHaveBeenCalled();
		for (const bytes of [Buffer.from([0xff]), Buffer.from("bad\u0000text"), Buffer.from(SECRET)]) {
			fs.writeFileSync(PATH, bytes);
			expect(watchdog.installApproved(watchdog.select(PATH)!, now + WEEK)).toBeUndefined();

			fs.writeFileSync(PATH, "x".repeat(8192));
			const id = watchdog.installApproved(watchdog.select(PATH)!, now + WEEK)!;
			expect(id).toBeTypeOf("string");
			fs.writeFileSync(PATH, bytes);
			now += HOUR;
			expect(watchdog.check(id)).toBe("stopped");
		}
	});
});

it("bounds retries after transient read failures and catches raw errors", async () => {
	await fixture("read-failures", (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "baseline");
		let now = 0;
		const watchdog = new Watchdogs(workspace, {}, () => now);
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		const read = vi.spyOn(fs, "readRangeSync").mockImplementation(() => {
			throw new Error(SECRET);
		});
		for (const outcome of ["unavailable", "unavailable", "stopped"]) {
			now += HOUR;
			expect(watchdog.check(id)).toBe(outcome);
		}
		now += HOUR;
		expect(watchdog.check(id)).toBe("inactive");
		expect(read).toHaveBeenCalledTimes(3);
	});
});
