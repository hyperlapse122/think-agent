import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { GoalLedger } from "../src/goal-ledger.ts";

const scope = { conversation: "orchard", id: "inventory" };
const spec = { criteria: "Verify all rows against the inventory", runLimit: 3, tokenLimit: 100 };
const inLedger = async <T>(name: string, use: (ledger: GoalLedger, sql: SqlStorage) => T) =>
	runInDurableObject(await getAgentByName(exports.Assistant, `goals-${name}`), (_, { storage }) => {
		const ledger = new GoalLedger(storage);
		ledger.setUp();
		return use(ledger, storage.sql);
	});

it("grants one concurrent claim, distinguishes replay from a fresh dispatch, and scopes access", async () => {
	await inLedger("claim", (ledger) => {
		expect(ledger.create(scope, spec)).toBe(true);
		expect(ledger.create(scope, spec)).toBe(false);
		expect(() => ledger.create(scope, { ...spec, tokenLimit: 200 })).toThrow("different");
	});
	const claim = (id: string) => inLedger("claim", (ledger) => ledger.claim(scope, id, 60));
	const results = await Promise.all([claim("a"), claim("a"), claim("b")]);
	expect(results.filter((result) => result === "claimed")).toHaveLength(1);
	const winner = results[0] === "claimed" || results[1] === "claimed" ? "a" : "b";
	expect(results.slice(0, 2).sort()).toEqual(
		winner === "a" ? ["claimed", "replay"] : ["busy", "busy"],
	);
	expect(results[2]).toBe(winner === "a" ? "busy" : "claimed");
	await inLedger("claim", (ledger) => {
		const other = { ...scope, conversation: "main" };
		expect(ledger.get(other)).toBeUndefined();
		expect(ledger.claim(other, winner, 60)).toBe("missing");
		expect(ledger.settle(other, winner, { outcome: "continue", tokens: 1 })).toBe(false);
		expect(ledger.cancel(other)).toBe(false);
		expect(ledger.get(scope)).toMatchObject({
			activeOccurrence: winner,
			status: "open",
			runs: 1,
			tokens: 60,
		});
	});
});

it("settles only once, retains incomplete spend and bounds the latest progress", async () => {
	await inLedger("settle", (ledger) => {
		ledger.create(scope, spec);
		expect(ledger.claim(scope, "first", 60)).toBe("claimed");
		expect(
			ledger.settle(scope, "first", { outcome: "continue", tokens: 20, progress: "row 1" }),
		).toBe(true);
		expect(ledger.settle(scope, "first", { outcome: "failed", tokens: 90 })).toBe(false);
		expect(ledger.claim(scope, "first", 1)).toBe("replay");
		expect(ledger.claim(scope, "second", 81)).toBe("token_limit");
		expect(ledger.claim(scope, "second", 40)).toBe("claimed");
		expect(
			ledger.settle(scope, "second", {
				outcome: "continue",
				tokens: 3,
				incomplete: true,
				progress: "a".repeat(3000),
			}),
		).toBe(true);
		expect(ledger.get(scope)).toMatchObject({ runs: 2, tokens: 60, progress: "a".repeat(2000) });
		expect(ledger.claim(scope, "third", 40)).toBe("claimed");
		expect(ledger.settle(scope, "third", { outcome: "continue" })).toBe(true);
		expect(ledger.get(scope)).toMatchObject({
			status: "stopped",
			reason: "token_limit",
			runs: 3,
			tokens: 100,
		});
		expect(ledger.claim(scope, "fourth", 1)).toBe("terminal");
	});
});

it("stops on the run limit, verified completion, failure, or a token overrun", async () => {
	await inLedger("limits", (ledger) => {
		const cases = [
			[{ outcome: "continue", tokens: 1 }, "run_limit", 1],
			[{ outcome: "complete", tokens: 100, progress: "All rows verified" }, "criteria_met", 100],
			[{ outcome: "failed" }, "failed", 100],
			[{ outcome: "complete", tokens: 101, progress: "All rows verified" }, "token_limit", 101],
			[{ outcome: "continue", tokens: 102, incomplete: true }, "token_limit", 102],
		] as const;
		for (const [settlement, reason, tokens] of cases) {
			const goal = { ...scope, id: reason + tokens };
			ledger.create(goal, { ...spec, runLimit: 1 });
			expect(ledger.claim(goal, "once", 100)).toBe("claimed");
			expect(ledger.settle(goal, "once", settlement)).toBe(true);
			expect(ledger.get(goal)).toMatchObject({ activeOccurrence: null, reason, tokens });
			expect(ledger.claim(goal, "twice", 1)).toBe("terminal");
		}
	});
});

it("leaves interrupted claims charged across a restart and cannot revive a cancelled goal", async () => {
	const cancelled = { ...scope, id: "cancelled" };
	const lastRun = { ...scope, id: "last-run" };
	await inLedger("restart", (ledger) => {
		for (const goal of [scope, cancelled]) {
			ledger.create(goal, spec);
			expect(ledger.claim(goal, "original", 60)).toBe("claimed");
		}
		expect(ledger.cancel(cancelled)).toBe(true);
		ledger.create(lastRun, { ...spec, runLimit: 1 });
		expect(ledger.claim(lastRun, "original", 60)).toBe("claimed");
	});
	await abortAllDurableObjects();
	await inLedger("restart", (ledger) => {
		// Assistant startup has already closed the interrupted claims.
		expect(ledger.recoverInterrupted()).toBe(0);
		expect(ledger.get(lastRun)).toMatchObject({ reason: "run_limit", tokens: 60 });
		expect(ledger.claim(lastRun, "retry", 1)).toBe("terminal");
		expect(ledger.claim(scope, "original", 60)).toBe("replay");
		expect(
			ledger.settle(scope, "original", { outcome: "complete", tokens: 1, progress: "Late result" }),
		).toBe(false);
		expect(ledger.get(scope)).toMatchObject({
			status: "open",
			runs: 1,
			tokens: 60,
			activeOccurrence: null,
		});
		expect(ledger.claim(scope, "retry", 40)).toBe("claimed");
		expect(ledger.settle(cancelled, "original", { outcome: "continue", tokens: 1 })).toBe(false);
		expect(ledger.create(cancelled, spec)).toBe(false);
		expect(ledger.claim(cancelled, "retry", 1)).toBe("terminal");
		expect(ledger.cancel(cancelled)).toBe(false);
		expect(ledger.get(cancelled)).toMatchObject({
			status: "stopped",
			reason: "cancelled",
			runs: 1,
			tokens: 60,
		});
	});
});

it("rolls back both claim and settlement when the goal write fails", async () => {
	await inLedger("rollback", (ledger, sql) => {
		ledger.create(scope, spec);
		const fail = () =>
			sql.exec(`CREATE TRIGGER fail_goal BEFORE UPDATE ON goals
			BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
		const restore = () => sql.exec("DROP TRIGGER fail_goal");
		fail();
		expect(() => ledger.claim(scope, "first", 60)).toThrow("injected failure");
		expect(ledger.get(scope)).toMatchObject({ runs: 0, tokens: 0, activeOccurrence: null });
		restore();
		expect(ledger.claim(scope, "first", 60)).toBe("claimed");
		fail();
		expect(() => ledger.settle(scope, "first", { outcome: "continue", tokens: 5 })).toThrow(
			"injected failure",
		);
		expect(ledger.get(scope)).toMatchObject({ runs: 1, tokens: 60, activeOccurrence: "first" });
		restore();
		expect(ledger.settle(scope, "first", { outcome: "continue", tokens: 5 })).toBe(true);
		expect(ledger.get(scope)).toMatchObject({ runs: 1, tokens: 5, activeOccurrence: null });
	});
});

it("requires positive safe integer budgets and explicit, bounded criteria", async () => {
	await inLedger("validation", (ledger) => {
		for (const number of [0, -1, Infinity, Number.NaN, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => ledger.create(scope, { ...spec, runLimit: number })).toThrow();
			expect(() => ledger.create(scope, { ...spec, tokenLimit: number })).toThrow();
		}
		for (const criteria of [" ", "a".repeat(2001)]) {
			expect(() => ledger.create(scope, { ...spec, criteria })).toThrow();
		}
		expect(ledger.get(scope)).toBeUndefined();
		ledger.create(scope, spec);
		expect(() => ledger.claim(scope, "first", Infinity)).toThrow();
		expect(ledger.claim(scope, "first", 100)).toBe("claimed");
		expect(() => ledger.settle(scope, "first", { outcome: "complete", progress: " " })).toThrow(
			"Completion requires evidence",
		);
		expect(ledger.settle(scope, "first", { outcome: "continue", tokens: Number.NaN })).toBe(true);
		expect(ledger.get(scope)).toMatchObject({ reason: "token_limit", tokens: 100 });
	});
});
