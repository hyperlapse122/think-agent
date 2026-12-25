import { Workspace } from "@cloudflare/computer";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Deliveries } from "../src/deliveries.ts";
import { Watchdogs } from "../src/watchdog.ts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const PATH = "/workspace/nested/notes.md";
const SECRET = "synthetic-owner-credential-test-marker";

function fixture(name: string, test: (storage: DurableObjectStorage) => void | Promise<void>) {
	return runInDurableObject(exports.SkillSmoke.getByName(`watchdog-${name}`), (_, { storage }) =>
		test(storage),
	);
}

const step = {
	do: async (_name: string, work: () => Promise<number | null>) => work(),
	sleep: async () => {},
	sleepUntil: async () => {},
};
const owner = { TELEGRAM_OWNER_ID: "42", TELEGRAM_BOT_TOKEN: "fixture" };

function openWatchdog(
	storage: DurableObjectStorage,
	workspace: Workspace,
	env: ConstructorParameters<typeof Watchdogs>[1],
	now: () => number,
	{
		config = owner,
		send = vi.fn(async () => "sent" as const),
		launch,
	}: {
		config?: typeof owner;
		send?: NonNullable<ConstructorParameters<typeof Deliveries>[3]>;
		launch?: (id: number, run: number) => Promise<object>;
	} = {},
) {
	const queue = new Deliveries(
		storage,
		config,
		async (id, run) => {
			if (launch) {
				return launch(id, run);
			}
			await queue.deliver({ id, run }, step);
			return {};
		},
		send,
		(key, binding, resend) => watchdog.allowsDelivery(key, binding, resend),
	);
	queue.setUp();
	const watchdog = new Watchdogs(workspace, env, queue, now);
	return { watchdog, queue };
}

it.each(["file", "parent", "parent-symlink", "hard-link"] as const)(
	"stops before reading after %s substitution",
	async (kind) => {
		await fixture(kind, async (storage) => {
			const workspace = new Workspace({ storage });
			const fs = workspace.provider();
			fs.mkdirSync("/workspace/nested", { recursive: true });
			fs.writeFileSync(PATH, "baseline");
			let now = 0;
			const { watchdog } = openWatchdog(storage, workspace, {}, () => now);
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
			expect(await watchdog.check(id)).toBe("stopped");
			expect(read).not.toHaveBeenCalled();
			now += HOUR;
			expect(await watchdog.check(id)).toBe("inactive");
			expect(read).not.toHaveBeenCalled();
		});
	},
);

it("binds approval to the selected revision without reading before installation", async () => {
	await fixture("approval", async (storage) => {
		const workspace = new Workspace({ storage, now: () => 0 });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "baseline");
		const { watchdog } = openWatchdog(storage, workspace, {}, () => 0);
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
	await fixture("cached-path", async (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, SECRET);
		expect(fs.readRangeSync(PATH, 0, 8192).toString()).toBe(SECRET);

		const writer = new Workspace({ storage }).provider();
		writer.renameSync(PATH, "/workspace/old.md");
		writer.writeFileSync(PATH, "approved");
		const { watchdog } = openWatchdog(storage, workspace, { OWNER_CLIENT_SECRET: SECRET }, () => 0);
		expect(watchdog.installApproved(watchdog.select(PATH)!, WEEK)).toBeTypeOf("string");
	});
});

it("persists the cursor and enforces cadence, expiry and revocation before reading", async () => {
	await fixture("cadence", async (storage) => {
		const workspace = new Workspace({ storage, now: () => 0 });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "A");
		let now = 0;
		const open = () => openWatchdog(storage, workspace, {}, () => now).watchdog;
		const watchdog = open();
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		const read = vi.spyOn(fs, "readRangeSync");

		expect(await watchdog.check(id)).toBe("not-due");
		now = HOUR;
		expect(await watchdog.check(id)).toBe("unchanged");
		fs.chmodSync(PATH, 0o400);
		now += HOUR;
		expect(await watchdog.check(id)).toBe("changed");
		expect(await open().check(id)).toBe("not-due");
		fs.writeFileSync(PATH, "B");
		now += 2 * HOUR;
		expect(await open().check(id)).toBe("changed");
		fs.writeFileSync(PATH, "A");
		now += HOUR;
		expect(await open().check(id)).toBe("changed");
		for (now += HOUR; now < WEEK; now += HOUR) {
			expect(await watchdog.check(id)).toBe("unchanged");
		}
		expect(await watchdog.check(id)).toBe("inactive");
		expect(read).toHaveBeenCalledTimes(166);
		expect(storage.sql.exec("SELECT path, revision FROM watchdog_grant").toArray()).toEqual([]);

		const fresh = watchdog.installApproved(watchdog.select(PATH)!, now + WEEK)!;
		expect(fresh).not.toBe(id);
		expect(watchdog.revoke(id)).toBe(false);
		expect(watchdog.revoke(fresh)).toBe(true);
		now += HOUR;
		read.mockClear();
		expect(await open().check(fresh)).toBe("inactive");
		expect(read).not.toHaveBeenCalled();
	});
});

it("rejects unsafe paths and contents with fixed results", async () => {
	await fixture("unsafe", async (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "A");
		fs.symlinkSync(PATH, "/workspace/link.md");
		let now = 0;
		const { watchdog } = openWatchdog(
			storage,
			workspace,
			{ OWNER_CLIENT_SECRET: SECRET },
			() => now,
		);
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
		expect(await watchdog.check(sized)).toBe("stopped");
		expect(read).not.toHaveBeenCalled();
		for (const bytes of [Buffer.from([0xff]), Buffer.from("bad\u0000text"), Buffer.from(SECRET)]) {
			fs.writeFileSync(PATH, bytes);
			expect(watchdog.installApproved(watchdog.select(PATH)!, now + WEEK)).toBeUndefined();

			fs.writeFileSync(PATH, "x".repeat(8192));
			const id = watchdog.installApproved(watchdog.select(PATH)!, now + WEEK)!;
			expect(id).toBeTypeOf("string");
			fs.writeFileSync(PATH, bytes);
			now += HOUR;
			expect(await watchdog.check(id)).toBe("stopped");
		}
	});
});

it("bounds retries after transient read failures and catches raw errors", async () => {
	await fixture("read-failures", async (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "baseline");
		let now = 0;
		const { watchdog } = openWatchdog(storage, workspace, {}, () => now);
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		const read = vi.spyOn(fs, "readRangeSync").mockImplementation(() => {
			throw new Error(SECRET);
		});
		for (const outcome of ["unavailable", "unavailable", "stopped"]) {
			now += HOUR;
			expect(await watchdog.check(id)).toBe(outcome);
		}
		now += HOUR;
		expect(await watchdog.check(id)).toBe("inactive");
		expect(read).toHaveBeenCalledTimes(3);
	});
});

it("commits one content-free delivery with the revision cursor", async () => {
	await fixture("atomic-notice", async (storage) => {
		const workspace = new Workspace({ storage });
		const fs = workspace.provider();
		fs.mkdirSync("/workspace/nested", { recursive: true });
		fs.writeFileSync(PATH, "A");
		let now = 0;
		const { watchdog } = openWatchdog(storage, workspace, {}, () => now, {
			launch: async () => ({}),
		});
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		fs.writeFileSync(PATH, "B");
		now = HOUR;
		expect(await watchdog.check(id)).toBe("changed");
		expect(storage.sql.exec("SELECT parts FROM deliveries").toArray()).toEqual([
			{ parts: JSON.stringify([`Watch ${id} changed.`]) },
		]);
	});
});

function watchedFile(storage: DurableObjectStorage) {
	const workspace = new Workspace({ storage });
	const fs = workspace.provider();
	fs.mkdirSync("/workspace/nested", { recursive: true });
	fs.writeFileSync(PATH, "A");
	return { workspace, fs };
}

it("rolls back the cursor on insertion failure and resumes a committed notice after launch failure", async () => {
	const launch = vi.fn(async () => {
		throw new Error("launch failed");
	});
	const send = vi.fn(async () => "sent" as const);
	let now = 0;
	let id = "";
	await fixture("rollback-recovery", async (storage) => {
		const { workspace, fs } = watchedFile(storage);
		const { watchdog } = openWatchdog(storage, workspace, {}, () => now, { launch });
		id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		const before = storage.sql.exec("SELECT revision, sequence FROM watchdog_grant").one();
		fs.writeFileSync(PATH, "B");
		now = HOUR;
		storage.sql.exec(`CREATE TRIGGER reject_watch_notice AFTER INSERT ON deliveries
			BEGIN SELECT RAISE(ABORT, 'watch notice insert failed'); END`);
		await expect(watchdog.check(id)).rejects.toThrow("watch notice insert failed");
		expect(storage.sql.exec("SELECT revision, sequence FROM watchdog_grant").one()).toEqual(before);
		expect(storage.sql.exec("SELECT id FROM deliveries").toArray()).toEqual([]);
		expect(launch).not.toHaveBeenCalled();
		storage.sql.exec("DROP TRIGGER reject_watch_notice");
		expect(await watchdog.check(id)).toBe("not-due");

		now += HOUR;
		await expect(watchdog.check(id)).rejects.toThrow("launch failed");
		expect(storage.sql.exec("SELECT sequence FROM watchdog_grant").one()).toEqual({ sequence: 1 });
		expect(storage.sql.exec("SELECT state FROM deliveries").one()).toEqual({ state: "pending" });
	});
	await abortAllDurableObjects();
	await fixture("rollback-recovery", async (storage) => {
		const { watchdog, queue } = openWatchdog(storage, new Workspace({ storage }), {}, () => now, {
			send,
		});
		await queue.resume();
		await queue.resume();
		expect(await watchdog.check(id)).toBe("not-due");
		expect(send).toHaveBeenCalledExactlyOnceWith(owner, `Watch ${id} changed.`, {
			kind: "watch",
			disablePreview: true,
			buttons: undefined,
		});
	});
});

it("bounds the delivery backlog and keeps the sequence after settled rows are pruned", async () => {
	await fixture("sequence", async (storage) => {
		const { workspace, fs } = watchedFile(storage);
		const launch = vi.fn(async () => ({}));
		let now = 0;
		const { watchdog, queue } = openWatchdog(storage, workspace, {}, () => now, { launch });
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		const read = vi.spyOn(fs, "readRangeSync");
		const notices = () =>
			storage.sql
				.exec<{ id: number; key: string }>("SELECT id, key FROM deliveries ORDER BY id")
				.toArray();

		fs.writeFileSync(PATH, "B");
		now = HOUR;
		expect(await Promise.all([watchdog.check(id), watchdog.check(id)])).toEqual([
			"changed",
			"not-due",
		]);
		const [first] = notices();
		expect(first.key).toBe(`watch:${id}:1:1`);
		fs.writeFileSync(PATH, "A");
		now += HOUR;
		const before = read.mock.calls.length;
		expect(await watchdog.check(id)).toBe("waiting");
		expect(read).toHaveBeenCalledTimes(before);
		await queue.deliver({ id: first.id }, step);
		expect(await watchdog.check(id)).toBe("changed");
		const [, second] = notices();
		expect(second.key).toBe(`watch:${id}:1:2`);
		await queue.deliver({ id: second.id }, step);
		storage.sql.exec("UPDATE deliveries SET updated = 0");
		fs.writeFileSync(PATH, "B");
		now += HOUR;
		expect(await watchdog.check(id)).toBe("changed");
		expect(notices().map(({ key }) => key)).toEqual([`watch:${id}:1:3`]);
		expect(launch).toHaveBeenCalledTimes(3);
	});
});

it.each(["revoke", "expiry", "replacement", "drift"] as const)(
	"checks %s after storage sync immediately before dispatch",
	async (reason) => {
		await fixture(`dispatch-${reason}`, async (storage) => {
			const { workspace, fs } = watchedFile(storage);
			let id = "";
			let now = 0;
			let recipient = owner.TELEGRAM_OWNER_ID;
			const config = {
				...owner,
				get TELEGRAM_OWNER_ID() {
					return recipient;
				},
			};
			const send = vi.fn(async () => "sent" as const);
			const persist = storage.sync.bind(storage);
			const sync = vi.spyOn(storage, "sync").mockImplementation(async () => {
				await persist();
				switch (reason) {
					case "revoke":
						expect(watchdog.revoke(id)).toBe(true);
						break;
					case "expiry":
						now = WEEK;
						break;
					case "replacement":
						fs.renameSync(PATH, "/workspace/old.md");
						fs.writeFileSync(PATH, SECRET);
						break;
					case "drift":
						recipient = "43";
						break;
				}
			});
			let startSend = reason !== "revoke";
			const { watchdog, queue } = openWatchdog(storage, workspace, {}, () => now, {
				config,
				send,
				launch: async (id, run) => {
					if (startSend) {
						await queue.deliver({ id, run }, step);
					}
					return {};
				},
			});
			id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
			fs.writeFileSync(PATH, "B");
			const read = vi.spyOn(fs, "readRangeSync");
			now = HOUR;
			expect(await watchdog.check(id)).toBe("changed");
			if (!startSend) {
				const { id } = storage.sql
					.exec<{ id: number }>("UPDATE deliveries SET state = 'failed' RETURNING id")
					.one();
				startSend = true;
				expect(await queue.ownerCommand(`/deliveries resend ${id}`)).toBe(
					`Resending delivery ${id}.`,
				);
			}
			expect(sync).toHaveBeenCalledTimes(1);
			expect(send).not.toHaveBeenCalled();
			expect(read).toHaveBeenCalledTimes(1);
			expect(storage.sql.exec("SELECT state, parts FROM deliveries").one()).toEqual({
				state: "cancelled",
				parts: "[]",
			});
			expect(storage.sql.exec("SELECT id FROM watchdog_grant").toArray()).toEqual([]);
		});
	},
);

it("does not auto-resend an interrupted send and fences an explicit resend after revocation", async () => {
	await fixture("ambiguous", async (storage) => {
		const { workspace, fs } = watchedFile(storage);
		const send = vi.fn(async () => "sent" as const);
		let now = 0;
		const { watchdog, queue } = openWatchdog(storage, workspace, {}, () => now, {
			send,
			launch: async () => ({}),
		});
		const id = watchdog.installApproved(watchdog.select(PATH)!, WEEK)!;
		fs.writeFileSync(PATH, "B");
		now = HOUR;
		expect(await watchdog.check(id)).toBe("changed");
		const { id: delivery } = storage.sql.exec<{ id: number }>("SELECT id FROM deliveries").one();
		storage.sql.exec("UPDATE deliveries SET state = 'sending'");
		await queue.deliver({ id: delivery }, step);
		await queue.deliver({ id: delivery }, step);
		expect(storage.sql.exec("SELECT state FROM deliveries").one()).toEqual({ state: "uncertain" });
		expect(await queue.ownerCommand(`/deliveries resend ${delivery}`)).toBe(
			`Resending delivery ${delivery}.`,
		);
		await queue.deliver({ id: delivery, run: 1 }, step);
		expect(watchdog.revoke(id)).toBe(true);
		await queue.deliver({ id: delivery, run: 2 }, step);
		expect(send).not.toHaveBeenCalled();
		expect(storage.sql.exec("SELECT run, state, parts FROM deliveries").one()).toEqual({
			run: 2,
			state: "cancelled",
			parts: "[]",
		});
	});
});

it("stops a rate-limited retry if the owner changes and rejects stale or group destinations", async () => {
	await fixture("retry", async (storage) => {
		const { workspace, fs } = watchedFile(storage);
		let now = 0;
		let recipient = "-100123";
		const config = {
			...owner,
			get TELEGRAM_OWNER_ID() {
				return recipient;
			},
		};
		const send = vi.fn(async () => ({ retryAfter: 1 }));
		const { watchdog, queue } = openWatchdog(storage, workspace, {}, () => now, {
			config,
			send,
			launch: async () => ({}),
		});
		expect(watchdog.select(PATH)).toBeUndefined();
		recipient = "42";
		const selection = watchdog.select(PATH)!;
		recipient = "43";
		expect(watchdog.installApproved(selection, WEEK)).toBeUndefined();
		recipient = "42";
		const id = watchdog.installApproved(selection, WEEK)!;
		fs.writeFileSync(PATH, "B");
		now = HOUR;
		expect(await watchdog.check(id)).toBe("changed");
		const { id: delivery } = storage.sql.exec<{ id: number }>("SELECT id FROM deliveries").one();
		await queue.deliver(
			{ id: delivery },
			{
				...step,
				sleep: async () => {
					recipient = "43";
				},
			},
		);
		expect(send).toHaveBeenCalledTimes(1);
		expect(storage.sql.exec("SELECT state, rejections FROM deliveries").one()).toEqual({
			state: "cancelled",
			rejections: 1,
		});
	});
});
