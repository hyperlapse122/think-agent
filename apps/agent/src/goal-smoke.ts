import type { Approvals } from "./approvals.ts";
import { Conversations } from "./conversations.ts";
import { containsCredential } from "./credential-filter.ts";
import {
	GOAL_PRIVATE,
	GOAL_STALE,
	GOAL_UPDATE_CURSOR,
	LAST_OWNER_MESSAGE,
	OwnerGoals,
	goalScope,
} from "./owner-goals.ts";

export const GOALS_MEDIA = "application/vnd.think-agent.goals-smoke+json";

function unsupported(): never {
	throw new Error("Unsupported goal smoke operation");
}

export function clearGoalFixture(storage: DurableObjectStorage) {
	storage.kv.delete(GOAL_UPDATE_CURSOR);
	storage.kv.delete(LAST_OWNER_MESSAGE);
	storage.sql.exec("DROP TABLE IF EXISTS goal_occurrences; DROP TABLE IF EXISTS goals;");
}

export async function exerciseGoals(storage: DurableObjectStorage, approvals: Approvals) {
	const goals = new OwnerGoals(storage, containsCredential);
	const { ledger } = goals;
	const conversations = new Conversations(storage.sql, {
		open: async () => ({
			size: unsupported,
			exportText: unsupported,
			clearMessages: async () => {},
		}),
		unfinished: unsupported,
		dropWork: async () => {},
		reset: async (name, clear) => {
			goals.retire(name, approvals.mcpEpoch(name));
			approvals.beginMcpReset(name);
			try {
				await clear();
			} finally {
				approvals.endMcpReset(name);
			}
		},
		erase: unsupported,
		sendFile: unsupported,
	});
	conversations.setUp();
	approvals.setUp();
	ledger.setUp();

	const now = Date.now();
	const sentAt = Math.floor(now / 1000);
	const activeScope = () => {
		const name = conversations.active();
		const epoch = approvals.mcpEpoch(name);
		return epoch === undefined ? undefined : goalScope(name, epoch);
	};
	const send = (
		messageId: number,
		text: string,
		options?: { updateId?: number; direct?: boolean; sentAt?: number },
	) =>
		goals.handle(
			text,
			{ owner: true, direct: true, updateId: messageId, now, sentAt, messageId, ...options },
			activeScope,
		);
	const objective = "Check the synthetic stock";
	const criteria = "Every synthetic row verified";
	const definition = (runs: number, tokens: number) =>
		`/goal create ${runs} ${tokens} | ${objective} | ${criteria}`;
	const create = definition(2, 100);
	const noGoals = "No goals in this conversation. Send /goal to see how to create one.";
	const budgetHelp = "Use 1–20 runs and 1–1,000,000 tokens.";
	const missing = "No goal g-101 in this conversation. See /goal list.";

	await conversations.ownerCommand("/new goal-alpha");
	const alpha = activeScope();
	if (
		alpha === undefined ||
		send(97, create, { direct: false }) !== GOAL_PRIVATE ||
		send(98, create, { sentAt: sentAt - 601 }) !== GOAL_STALE ||
		send(99, definition(21, 100)) !== budgetHelp ||
		send(100, definition(2, 1_000_001)) !== budgetHelp ||
		ledger.list(alpha, 20).length !== 0 ||
		!send(101, create).startsWith("Saved g-101.") ||
		send(102, create, { updateId: 101 }) !== GOAL_STALE ||
		send(101, create, { updateId: 102 }) !== GOAL_STALE ||
		!send(103, create).startsWith("Saved g-103.")
	) {
		return false;
	}

	const scope = { conversation: alpha, id: "g-101" };
	const cancelled = { conversation: alpha, id: "g-103" };
	const pending = send(104, "/goal status g-101");
	if (
		!pending.includes("Pending") ||
		!pending.includes(objective) ||
		!pending.includes(criteria) ||
		!pending.includes("Runs 0 / 2\nTokens 0 / 100") ||
		ledger.list(alpha, 20).length !== 2 ||
		ledger.claim(scope, "one", 101) !== "token_limit" ||
		ledger.claim(scope, "one", 60) !== "claimed" ||
		!ledger.settle(scope, "one", {
			outcome: "continue",
			tokens: 35,
			progress: "Checked one row.",
		}) ||
		ledger.claim(scope, "one", 60) !== "replay" ||
		ledger.settle(scope, "one", { outcome: "continue", tokens: 99 }) ||
		ledger.claim(scope, "two", 66) !== "token_limit"
	) {
		return false;
	}
	const progress = send(105, "/goal status g-101");
	if (
		!progress.includes("Runs 1 / 2\nTokens 35 / 100") ||
		!progress.includes("Checked one row.") ||
		ledger.claim(scope, "two", 60) !== "claimed" ||
		!ledger.settle(scope, "two", { outcome: "continue", tokens: 40 }) ||
		ledger.claim(scope, "three", 1) !== "terminal" ||
		!send(106, "/goal status g-101").includes("Stopped · Run cap reached") ||
		ledger.claim(cancelled, "held", 75) !== "claimed" ||
		!send(107, "/goal cancel g-103").startsWith("Cancel g-103?") ||
		ledger.get(cancelled)?.activeOccurrence !== "held" ||
		send(108, "/goal cancel g-103 confirm") !== "Cancelled g-103." ||
		send(108, "/goal cancel g-103 confirm") !== GOAL_STALE ||
		ledger.settle(cancelled, "held", { outcome: "continue", tokens: 1 }) ||
		ledger.claim(cancelled, "next", 1) !== "terminal"
	) {
		return false;
	}
	const status = send(109, "/goal status g-103");
	const resetting = { conversation: alpha, id: "g-110" };
	if (
		!status.startsWith("g-103 · Cancelled") ||
		!status.includes("Runs 1 / 2\nTokens 75 / 100") ||
		!send(110, create).startsWith("Saved g-110.") ||
		ledger.claim(resetting, "held", 25) !== "claimed"
	) {
		return false;
	}

	await conversations.ownerCommand("/new goal-beta");
	if (
		send(111, "/goal list") !== noGoals ||
		send(112, "/goal status g-101") !== missing ||
		send(113, "/goal cancel g-101 confirm") !== missing ||
		!send(114, definition(2, 1)).startsWith("Saved g-114.")
	) {
		return false;
	}
	const beta = activeScope();
	if (beta === undefined) {
		return false;
	}
	const sibling = { conversation: beta, id: "g-114" };
	if (
		ledger.claim(sibling, "one", 1) !== "claimed" ||
		!ledger.settle(sibling, "one", { outcome: "continue", tokens: 1 }) ||
		ledger.claim(sibling, "two", 1) !== "terminal" ||
		(await conversations.ownerCommand("/reset goal-alpha confirm")) !==
			"goal-alpha is empty now." ||
		ledger.list(alpha, 20).length !== 0 ||
		ledger.settle(resetting, "held", { outcome: "continue", tokens: 1 }) ||
		!send(115, "/goal status g-114").includes("Stopped · Token cap reached")
	) {
		return false;
	}
	await conversations.ownerCommand("/resume goal-alpha");
	const reopened = activeScope();
	if (
		reopened === undefined ||
		reopened === alpha ||
		send(116, "/goal list") !== noGoals ||
		send(117, "/goal status g-101") !== missing ||
		send(118, create, { updateId: 101 }) !== GOAL_STALE
	) {
		return false;
	}
	for (let messageId = 119; messageId < 139; messageId++) {
		if (!send(messageId, create).startsWith(`Saved g-${messageId}.`)) {
			return false;
		}
	}
	return (
		send(139, create).includes("already has 20 saved goals") &&
		ledger.get({ conversation: reopened, id: "g-139" }) === undefined &&
		send(140, "/goal list").includes("g-138 · Pending")
	);
}
