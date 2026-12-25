import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import commands from "../src/commands.json";
import { SkillReview } from "../src/skill-review.ts";
import { estimateTokens, Runs } from "../src/runs.ts";
import { ask, command, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");

it.each([
	{ name: "non-owner", sender: 99, chat: "private", secret: "test-secret", status: 200 },
	{ name: "group", sender: 42, chat: "group", secret: "test-secret", status: 200 },
	{ name: "wrong secret", sender: 42, chat: "private", secret: "wrong", status: 401 },
])("answers no command from a $name", async ({ sender, chat, secret, status }) => {
	for (const command of [
		"/help",
		"/status",
		"/status jobs old-report",
		"/stop",
		"/deliveries",
		"/approvals",
		"/skills pending",
	]) {
		const response = await deliver(update(701, command, sender, chat), secret);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	}
	expect(model.prompts).toHaveLength(0);
});

it("reads exact legacy report evidence without treating a completed run as delivery", async () => {
	const sent = fakeTelegram();
	const due = Math.floor(Date.now() / 1000) - 60;
	await runInDurableObject(await main(), (_, { storage }) => {
		const runs = new Runs(storage, { run: 1000, day: 1000 }, {}, "UTC");
		for (const [id, status] of [
			[`schedule:old-report:${due}`, "completed"],
			[`schedule:old-report:${due - 60}`, "error"],
			[`schedule:old-report:${due - 8 * 86_400}`, "completed"],
			[`schedule:old-report-extra:${due + 1}`, "completed"],
		] as const) {
			runs.start(id, "schedule");
			runs.finish(id, status, "private failure detail");
		}
		storage.sql.exec(
			`INSERT INTO deliveries (key, kind, parts, state, created, updated)
			 VALUES (?, 'turn', '["private output"]', 'uncertain', ?, ?),
			        (?, 'alert', '[]', 'sent', ?, ?),
			        (?, 'turn', '[]', 'sent', ?, ?)`,
			`turn:schedule:old-report:${due - 60}`,
			Date.now(),
			Date.now(),
			`failed:schedule:old-report:${due}`,
			Date.now(),
			Date.now(),
			`turn:schedule:old-report:${due - 8 * 86_400}`,
			(due - 8 * 86_400) * 1000,
			(due - 8 * 86_400) * 1000,
		);
	});
	const report = await command("/status jobs old-report");
	expect(report).toContain(`Due ${new Date(due * 1000).toISOString()}`);
	expect(report).toMatch(/Execution: completed[^\n]*\nDelivery: unknown/u);
	expect(report).toMatch(/Execution: error[^\n]*\nDelivery: uncertain/u);
	expect(report.match(/^Delivery: unknown$/gmu)).toHaveLength(2);
	expect(report).not.toContain(new Date((due + 1) * 1000).toISOString());
	expect(report).not.toContain("private");
	expect(model.prompts).toHaveLength(0);
	expect(sent).toHaveLength(1);
});

it.each(["", "bad:id", "valid-id another", "x".repeat(100)])(
	"gives job command usage for invalid arguments %j",
	async (args) => {
		expect(await command(`/status jobs ${args}`)).toBe(
			"Use /status jobs ID with the ID of a reminder or scheduled report.",
		);
		expect(model.prompts).toHaveLength(0);
	},
);

it("keeps UTC cron occurrences distinct across repeats, expiration, cancellation and restart", async () => {
	const sent = fakeTelegram();
	const now = Math.floor(Date.now() / 1000);
	const reminder = { mode: "message", text: "Private cron content" } as const;
	const id = await runInDurableObject(await main(), async (agent) => {
		const schedule = await agent.schedule("0 0 * * *", "deliverReminder", reminder);
		for (const time of [now - 86_401, now - 120, now - 60, now - 60]) {
			await agent.deliverReminder(reminder, { ...schedule, time, payload: reminder });
		}
		return schedule.id;
	});
	await vi.waitFor(() =>
		expect(sent.filter((body) => body.includes(reminder.text))).toHaveLength(2),
	);
	const active = await command(`/status jobs ${id}`);
	expect(active).toContain("Active reminder · UTC cron");
	expect(active).toContain("Next due ");
	await runInDurableObject(await main(), (agent) => agent.cancelSchedule(id));
	await abortAllDurableObjects();
	const history = await command(`/status jobs ${id}`);
	expect(history).toContain("No active schedule.");
	expect(history.match(/^Due /gmu)).toHaveLength(3);
	expect(history.match(/^Delivery: accepted by Telegram · \d{4}-/gmu)).toHaveLength(2);
	expect(history).toMatch(/Execution: skipped after the 24-hour cutoff\nDelivery: unknown/u);
	expect(history).toContain(new Date((now - 120) * 1000).toISOString());
	expect(history).toContain(new Date((now - 60) * 1000).toISOString());
	expect(history).not.toContain(reminder.text);
	expect(model.prompts).toHaveLength(0);
});

it("caps history and reports when stale evidence is unavailable", async () => {
	const now = Math.floor(Date.now() / 1000);
	await runInDurableObject(await main(), (_, { storage }) => {
		const runs = new Runs(storage, { run: 1000, day: 1000 }, {}, "UTC");
		for (let index = 0; index < 12; index++) {
			runs.start(`schedule:many-runs:${now - index}`, "schedule");
		}
		runs.start(`schedule:stale-run:${now - 31 * 86_400}`, "schedule");
	});
	const bounded = await command("/status jobs many-runs");
	expect(bounded.match(/^Due /gmu)).toHaveLength(10);
	expect(bounded).toContain(new Date((now - 9) * 1000).toISOString());
	expect(bounded).not.toContain(new Date((now - 10) * 1000).toISOString());
	expect(await command("/status jobs stale-run")).toContain("No active job or retained history");
});

it("lists every command for the owner without a model call", async () => {
	const { text } = await (await deliver(update(707, "/help"))).json<{ text: string }>();
	for (const { command, description } of commands) {
		expect(text).toContain(`/${command}: ${description}`);
	}
	expect(model.prompts).toHaveLength(0);
});

it("keeps the command list within Telegram's limits", () => {
	expect(commands.length).toBeLessThanOrEqual(100);
	for (const { command, description } of commands) {
		expect(command).toMatch(/^[a-z0-9_]{1,32}$/u);
		expect(description.length).toBeGreaterThan(0);
		expect(description.length).toBeLessThanOrEqual(256);
	}
});

it("reports a run's tools, tokens and missing price without its text", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push({ toolName: "ls", input: { path: "/workspace" } });
	await ask(702, "synthetic private text", sent);
	const response = await deliver(update(703, "/status"));
	expect(response.headers.get("cache-control")).toBe("no-store");
	const { text } = await response.json<{ text: string }>();
	expect(text.split("\n")[0]).toBe(`Release ${env.RELEASE_SHA.slice(0, 12)}`);
	expect(text).toMatch(/chat completed \d+s, 4 tokens, price unknown, ls×1/u);
	expect(text).toContain("Today: 4 of 5000000 budget tokens");
	expect(text).toContain("chat · mock-model-id: 0.0% cache hit, price unknown");
	expect(model.prompts).toHaveLength(2);
	await runInDurableObject(await main(), (_instance, { storage }) => {
		expect(JSON.stringify(storage.sql.exec("SELECT * FROM runs").toArray())).not.toContain(
			"synthetic",
		);
	});
});

it("sends an oversized breakdown only to the owner as a file", async () => {
	const sent = fakeTelegram();
	const assistant = await main();
	await runInDurableObject(assistant, (_instance, { storage }) => {
		const runs = new Runs(storage, { run: 1000, day: 1000 }, {}, env.OWNER_TIME_ZONE);
		runs.start("many-models", "chat");
		const meter = runs.meter("many-models");
		for (let index = 0; index < 80; index++) {
			const id = index.toString().padStart(2, "0");
			void meter.settle(0, { model: `catalog-model-${id}`, input: 1, cached: 0, output: 1 });
		}
		runs.finish("many-models", "completed");
	});
	try {
		expect(await (await deliver(update(708, "/status", 99))).text()).toBe("");
		expect(sent).toHaveLength(0);
		const { text } = await (await deliver(update(709, "/status"))).json<{ text: string }>();
		expect(text).toContain("I sent it as a file");
		const document = sent.find((body) => body.includes('filename="status.txt"'));
		expect(document).toContain("catalog-model-00");
		expect(document).toContain("catalog-model-79");
		expect(model.prompts).toHaveLength(0);
	} finally {
		await runInDurableObject(assistant, (_instance, { storage }) => {
			storage.sql.exec("DELETE FROM runs WHERE id = ?", "many-models");
		});
	}
});

it("ends a run that reaches its limit and tells the owner why", async () => {
	const sent = fakeTelegram();
	model.inputTokens = 1_000_000;
	model.toolCalls.push(
		{ toolName: "ls", input: { path: "/workspace" } },
		{ toolName: "ls", input: { path: "/workspace" } },
	);
	await deliver(update(704, "Use a lot"));
	await vi.waitFor(() => expect(sent.join()).toContain("This run reached its limit"), {
		timeout: 8000,
	});
	expect(model.prompts).toHaveLength(1);
	expect((await (await deliver(update(705, "/status"))).json<{ text: string }>()).text).toContain(
		"chat budget",
	);
});

it("explains a failed background run", async () => {
	const sent = fakeTelegram();
	model.hold = Promise.reject(new Error("upstream exploded"));
	model.hold.catch(() => {});
	await (await main()).enqueueOwnerEvent({ id: "bad", text: "Do it", mode: "task" });
	await vi.waitFor(() => expect(sent.join()).toContain("event run failed"), { timeout: 8000 });
	expect((await (await deliver(update(706, "/status"))).json<{ text: string }>()).text).toContain(
		"upstream exploded",
	);
});

it("withholds recognizable credentials from run diagnostics", async () => {
	const sent = fakeTelegram();
	const credential = "ghp_" + "e".repeat(36);
	model.hold = Promise.reject(new Error(`Upstream failed with ${credential}`));
	model.hold.catch(() => {});
	await (await main()).enqueueOwnerEvent({ id: "credential-error", text: "Do it", mode: "task" });
	await vi.waitFor(() => expect(sent.join()).toContain("event run failed"), { timeout: 8000 });
	const response = await deliver(update(707, "/status"));
	const { text } = await response.json<{ text: string }>();
	expect(text).toContain("Content blocked by the credential scan.");
	expect(text.includes(credential)).toBe(false);
});

it("shares one budget between parallel runs, and prices known models", async () => {
	await runInDurableObject(
		await getAgentByName(exports.Assistant, "runs"),
		(_instance, { storage }) => {
			const prices = { known: { input: 2, cached: 1, output: 10 } };
			const runs = new Runs(storage, { run: 100, day: 150 }, prices, "UTC");
			runs.start("parent", "chat");
			runs.start("a", "delegate", "parent");
			runs.start("b", "delegate", "parent");
			runs.start("other", "chat");
			void runs.meter("a").admit(60);
			expect(() => runs.meter("b").admit(60)).toThrow("limit of 100 tokens");
			void runs.meter("other").admit(80);
			expect(() => runs.meter("other").admit(20)).toThrow("Today's limit");
			runs.finish("other", "aborted");
			expect(runs.refusal("other", 90)).toBeUndefined();
			void runs.meter("a").settle(60, { model: "known", input: 40, cached: 20, output: 10 });
			// 20 new, a tenth of the 20 cached and 10 written tokens.
			expect(runs.refusal("parent", 68)).toBeUndefined();
			expect(runs.refusal("parent", 69)).toContain("limit of 100");
			expect(runs.get("a")?.cost).toBeCloseTo(0.00016);
			expect(runs.get("b")?.status).toBe("budget");
		},
	);
});

it.each(["main", "draft"])(
	"ignores late responses after clearing %s across restart",
	async (conversation) => {
		const sent = fakeTelegram();
		await command("/new draft");
		const sibling = conversation === "main" ? "draft" : "main";
		const requestId = "event:cleared-" + conversation;
		const other = "event:sibling-" + sibling;
		const hub = await main();
		await hub.beginRun(conversation, requestId);
		await hub.beginRun(sibling, other);
		await hub.finishClearedRun(requestId);
		await abortAllDurableObjects();

		await runInDurableObject(await main(), async (agent, { storage }) => {
			const review = vi.spyOn(SkillReview.prototype, "consider");
			const approvals = vi.spyOn(agent, "askForApprovals");
			const turn = {
				conversation,
				requestId,
				status: "completed" as const,
				waiting: [],
				text: "late reply",
			};
			try {
				await agent.endTurn({ ...turn, reviewReply: "late review" });
				await agent.endTurn({ ...turn, text: "" });
				await agent.endTurn({ ...turn, status: "error" });
				await agent.endTurn({
					...turn,
					waiting: [
						{
							run: requestId,
							executionId: "late",
							action: "memory_admin",
							summary: "late approval",
							input: "{}",
						},
					],
				});
				expect(
					storage.sql
						.exec("SELECT key FROM deliveries WHERE key LIKE ?", "%" + requestId)
						.toArray(),
				).toEqual([]);
				expect(review).not.toHaveBeenCalled();
				expect(approvals).not.toHaveBeenCalled();
			} finally {
				review.mockRestore();
				approvals.mockRestore();
			}
			await agent.endTurn({
				...turn,
				conversation: sibling,
				requestId: other,
				text: "sibling reply",
			});
		});
		await vi.waitFor(() => expect(sent.join()).toContain("sibling reply"));
	},
);

it("retries a completed response interrupted before delivery", async () => {
	const sent = fakeTelegram();
	const turn = {
		conversation: "main",
		requestId: "event:retry-response",
		status: "completed" as const,
		waiting: [],
		text: "retried reply",
	};
	await runInDurableObject(await main(), async (agent) => {
		await agent.beginRun(turn.conversation, turn.requestId);
		const send = vi.spyOn(agent, "tell").mockRejectedValueOnce(new Error("interrupted"));
		try {
			await expect(agent.endTurn(turn)).rejects.toThrow("interrupted");
		} finally {
			send.mockRestore();
		}
	});
	await abortAllDurableObjects();
	await (await main()).endTurn(turn);
	await vi.waitFor(() => expect(sent.join()).toContain(turn.text));
});

it("preserves an aborted run when a late response reports completion", async () => {
	await runInDurableObject(
		exports.CheckpointSmoke.getByName("late-run-response"),
		(_, { storage }) => {
			const open = () => new Runs(storage, { run: 1000, day: 1000 }, {}, "UTC");
			const runs = open();
			runs.setUp();
			runs.start("client:cleared", "chat");
			runs.finish("client:cleared", "aborted");
			const aborted = runs.get("client:cleared");
			expect(aborted).toMatchObject({ status: "aborted", ended: expect.any(Number) });

			const reopened = open();
			reopened.finish("client:cleared", "completed");
			expect(reopened.get("client:cleared")).toEqual(aborted);
		},
	);
});

it("doesn't count the bytes of an attachment as text", () => {
	const prompt = [{ role: "user", content: [{ type: "file", data: "A".repeat(4_000_000) }] }];
	expect(estimateTokens(prompt, 100)).toBeLessThan(4000);
});

it("attributes mixed model steps and auxiliary work with token-weighted cache hits", async () => {
	await runInDurableObject(exports.CheckpointSmoke.getByName("mixed-usage"), (_, { storage }) => {
		const prices = {
			primary: { input: 20, cached: 2, output: 10 },
			fallback: { input: 10, cached: 1, output: 100 },
		};
		const runs = new Runs(storage, { run: 1000, day: 1000 }, prices, "UTC");
		runs.setUp();
		runs.start("mixed", "chat");
		const meter = runs.meter("mixed");
		for (const usage of [
			{ model: "primary", input: 10, cached: 10, output: 5 },
			{ model: "fallback", input: 10, cached: 2, output: 5 },
			{ model: "primary", input: 90, cached: 0, output: 5 },
			{ model: "fallback", purpose: "compaction" as const, input: 0, cached: 0, output: 10 },
			{ model: "unknown", input: 10, cached: 0, output: 5 },
		]) {
			void meter.admit(30);
			void meter.settle(30, usage);
		}
		void meter.admit(30);
		void meter.settle(30);
		expect(runs.get("mixed")?.model).toBe("unknown");
		expect(runs.refusal("mixed", 862)).toContain("limit");
		expect(runs.refusal("mixed", 861)).toBeUndefined();
		expect(runs.report(0)).toEqual([
			"Today: 139 of 1000 budget tokens, $0.0035 plus calls with no known price",
			"",
			"Today's model usage by purpose",
			"chat · fallback: 20.0% cache hit, $0.0006",
			"chat · primary: 10.0% cache hit, $0.0019",
			"chat · unknown: 0.0% cache hit, price unknown",
			"compaction · fallback: no input tokens, $0.0010",
		]);
	});
});

it("opens a legacy ledger, keeps its usage unattributed, and uses the owner-local run day", async () => {
	await runInDurableObject(exports.CheckpointSmoke.getByName("legacy-usage"), (_, { storage }) => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T14:59:59Z") });
		try {
			storage.sql.exec(`CREATE TABLE runs (
				id TEXT PRIMARY KEY, parent TEXT, origin TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'running', model TEXT, input INTEGER NOT NULL DEFAULT 0,
				cached INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
				cost REAL NOT NULL DEFAULT 0, unpriced INTEGER NOT NULL DEFAULT 0,
				tools TEXT NOT NULL DEFAULT '{}', stop TEXT, day TEXT NOT NULL,
				started INTEGER NOT NULL, ended INTEGER
			)`);
			storage.sql.exec(
				`INSERT INTO runs (id, origin, model, input, output, cost, day, started)
				 VALUES ('old', 'chat', 'historical-last-model', 50, 5, 0.002, '2026-12-24', ?)`,
				Date.now(),
			);
			const runs = new Runs(storage, { run: 1000, day: 100 }, {}, "Asia/Seoul");
			runs.setUp();
			expect(runs.get("old")?.model).toBe("historical-last-model");
			expect(runs.report()).toContain(
				"Older usage is included in today's total without a breakdown.",
			);
			runs.setUp();
			runs.start("old", "chat");
			const meter = runs.meter("old");
			void meter.admit(30);
			void meter.settle(30, { model: "new", input: 10, cached: 0, output: 5 });
			expect(runs.report()[0]).toContain("Today: 70 of 100 budget tokens");
			expect(runs.report()).toContain("chat · new: 0.0% cache hit, price unknown");
			expect(runs.get("old")?.model).toBe("new");
			expect(runs.report()).toContain(
				"Older usage is included in today's total without a breakdown.",
			);
			expect(runs.report().join()).not.toContain("historical-last-model");
			expect(runs.refusal("old", 31)).toContain("Today's limit");

			vi.setSystemTime(new Date("2026-12-24T15:00:00Z"));
			void meter.admit(30);
			void meter.settle(30, { model: "crossed-midnight", input: 10, cached: 0, output: 5 });
			expect(runs.report()[0]).toContain("Today: 0 of 100 budget tokens");
			expect(runs.report().join()).not.toMatch(/crossed-midnight|Older usage/u);
			runs.start("today", "schedule");
			void runs.meter("today").settle(0, { model: "new", input: 20, cached: 5, output: 2 });
			expect(runs.report()[0]).toContain("Today: 17 of 100 budget tokens");
			expect(runs.report()).toContain("schedule · new: 25.0% cache hit, price unknown");
			expect(runs.report().join()).not.toContain("chat · new");
			expect(runs.get("old")).toMatchObject({ input: 70, output: 15, cost: 0.002 });

			vi.setSystemTime(new Date("2027-01-25T15:00:00Z"));
			runs.start("today", "chat");
			expect(runs.get("old")).toBeUndefined();
			expect(runs.get("today")).toMatchObject({ input: 0 });
			expect(runs.report().join()).not.toContain("schedule · new");
		} finally {
			vi.useRealTimers();
		}
	});
});

it.each(["monitor", "schedule"] as const)(
	"upgrades a populated run ledger to store %s model selections",
	async (origin) => {
		await runInDurableObject(
			exports.CheckpointSmoke.getByName(`${origin}-model-upgrade`),
			(_, { storage }) => {
				storage.sql.exec(`CREATE TABLE runs (
			id TEXT PRIMARY KEY, parent TEXT, origin TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'running', model TEXT, input INTEGER NOT NULL DEFAULT 0,
			cached INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
			cost REAL NOT NULL DEFAULT 0, unpriced INTEGER NOT NULL DEFAULT 0,
			tools TEXT NOT NULL DEFAULT '{}', stop TEXT, day TEXT NOT NULL,
			started INTEGER NOT NULL, ended INTEGER, has_legacy_usage INTEGER
			${origin === "schedule" ? ", monitor_model TEXT" : ""}
		)`);
				storage.sql.exec(`CREATE TABLE run_model_usage (
			run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			purpose TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL,
			cached INTEGER NOT NULL, output INTEGER NOT NULL, cost REAL NOT NULL,
			unpriced INTEGER NOT NULL, PRIMARY KEY (run_id, purpose, model)
		)`);
				const prices = { original: { input: 20, cached: 2, output: 10 } };
				const limits = { run: 1000, day: 1000 };
				const id = `${origin}:existing:2`;
				const oldMonitor = "monitor:already-selected:2";
				const selection = {
					primary: "dedicated-model",
					effort: "low" as const,
					fallback: { id: "fallback", tools: true },
					warnings: [],
				};
				const old = new Runs(storage, limits, prices, "UTC");
				const now = new Date();
				const day = now.toLocaleDateString("en-CA", { timeZone: "UTC" });
				storage.sql.exec(
					`INSERT INTO runs (id, origin, model, input, cached, output, cost, day, started, has_legacy_usage)
					 VALUES (?, ?, 'original', 40, 10, 5, 0.00067, ?, ?, 0)`,
					id,
					origin,
					day,
					now.getTime(),
				);
				storage.sql.exec(
					`INSERT INTO run_model_usage (run_id, purpose, model, input, cached, output, cost, unpriced)
					 VALUES (?, ?, 'original', 40, 10, 5, 0.00067, 0)`,
					id,
					origin,
				);
				if (origin === "schedule") {
					storage.sql.exec(
						"INSERT INTO runs (id, origin, day, started, monitor_model) VALUES (?, 'monitor', ?, ?, ?)",
						oldMonitor,
						day,
						now.getTime(),
						JSON.stringify(selection),
					);
				}
				const report = old.report();
				expect(report).toContain(`${origin} · original: 25.0% cache hit, $0.0007`);

				const runs = new Runs(storage, limits, prices, "UTC");
				runs.setUp();
				if (origin === "schedule") {
					expect(
						storage.sql.exec("SELECT schedule_model FROM runs WHERE id = ?", id).one(),
					).toEqual({ schedule_model: null });
				}
				expect(runs.backgroundModel(id, origin)).toBeUndefined();
				expect(runs.saveBackgroundModel(id, origin, selection)).toEqual(selection);
				expect(runs.saveBackgroundModel(id, origin, { ...selection, primary: "later" })).toEqual(
					selection,
				);

				const reopened = new Runs(storage, limits, prices, "UTC");
				reopened.setUp();
				expect(reopened.backgroundModel(id, origin)).toEqual(selection);
				if (origin === "schedule") {
					expect(reopened.backgroundModel(oldMonitor, "monitor")).toEqual(selection);
				}
				expect(reopened.report()).toEqual(report);
				expect(reopened.get(id)).toMatchObject({
					model: "original",
					input: 40,
					cached: 10,
					output: 5,
				});
			},
		);
	},
);
