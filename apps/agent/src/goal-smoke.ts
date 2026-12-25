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

export function goalConversations(
	storage: DurableObjectStorage,
	approvals: Approvals,
	goals: OwnerGoals,
) {
	return new Conversations(storage.sql, {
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
}

export async function exerciseGoals(storage: DurableObjectStorage, approvals: Approvals) {
	const goals = new OwnerGoals(storage, containsCredential);
	const { ledger } = goals;
	const conversations = goalConversations(storage, approvals, goals);
	conversations.setUp();
	approvals.setUp();
	ledger.setUp();

	const now = Date.now();
	const sentAt = Math.floor(now / 1000);
	const activeScope = () => {
		const name = conversations.active();
		const epoch = approvals.mcpEpoch(name);
		return epoch === undefined ? undefined : { name, epoch };
	};
	const activeGeneration = () => {
		const scope = activeScope();
		return scope && goalScope(scope.name, scope.epoch);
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
	const alpha = activeGeneration();
	if (
		alpha === undefined ||
		(await send(97, create, { direct: false })) !== GOAL_PRIVATE ||
		(await send(98, create, { sentAt: sentAt - 601 })) !== GOAL_STALE ||
		(await send(99, definition(21, 100))) !== budgetHelp ||
		(await send(100, definition(2, 1_000_001))) !== budgetHelp ||
		ledger.list(alpha, 20).length !== 0 ||
		(await send(101, create)) !== "Saved g-101. Send /goal start g-101 to review and start it." ||
		(await send(102, create, { updateId: 101 })) !== GOAL_STALE ||
		(await send(101, create, { updateId: 102 })) !== GOAL_STALE ||
		!(await send(103, create)).startsWith("Saved g-103.")
	) {
		return false;
	}

	const scope = { conversation: alpha, id: "g-101" };
	const cancelled = { conversation: alpha, id: "g-103" };
	const pending = await send(104, "/goal status g-101");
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
	const progress = await send(105, "/goal status g-101");
	if (
		!progress.includes("Runs 1 / 2\nTokens 35 / 100") ||
		!progress.includes("Checked one row.") ||
		ledger.claim(scope, "two", 60) !== "claimed" ||
		!ledger.settle(scope, "two", { outcome: "continue", tokens: 40 }) ||
		ledger.claim(scope, "three", 1) !== "terminal" ||
		!(await send(106, "/goal status g-101")).includes("Stopped · Run cap reached") ||
		ledger.claim(cancelled, "held", 75) !== "claimed" ||
		!(await send(107, "/goal cancel g-103")).startsWith("Cancel g-103?") ||
		ledger.get(cancelled)?.activeOccurrence !== "held" ||
		(await send(108, "/goal cancel g-103 confirm")) !== "Cancelled g-103." ||
		(await send(108, "/goal cancel g-103 confirm")) !== GOAL_STALE ||
		ledger.settle(cancelled, "held", { outcome: "continue", tokens: 1 }) ||
		ledger.claim(cancelled, "next", 1) !== "terminal"
	) {
		return false;
	}
	const status = await send(109, "/goal status g-103");
	const resetting = { conversation: alpha, id: "g-110" };
	if (
		!status.startsWith("g-103 · Cancelled") ||
		!status.includes("Runs 1 / 2\nTokens 75 / 100") ||
		!(await send(110, create)).startsWith("Saved g-110.") ||
		ledger.claim(resetting, "held", 25) !== "claimed"
	) {
		return false;
	}

	await conversations.ownerCommand("/new goal-beta");
	if (
		(await send(111, "/goal list")) !== noGoals ||
		(await send(112, "/goal status g-101")) !== missing ||
		(await send(113, "/goal cancel g-101 confirm")) !== missing ||
		!(await send(114, definition(2, 1))).startsWith("Saved g-114.")
	) {
		return false;
	}
	const beta = activeGeneration();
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
		!(await send(115, "/goal status g-114")).includes("Stopped · Token cap reached")
	) {
		return false;
	}
	await conversations.ownerCommand("/resume goal-alpha");
	const reopened = activeGeneration();
	if (
		reopened === undefined ||
		reopened === alpha ||
		(await send(116, "/goal list")) !== noGoals ||
		(await send(117, "/goal status g-101")) !== missing ||
		(await send(118, create, { updateId: 101 })) !== GOAL_STALE
	) {
		return false;
	}
	for (let messageId = 119; messageId < 139; messageId++) {
		if (!(await send(messageId, create)).startsWith(`Saved g-${messageId}.`)) {
			return false;
		}
	}
	return (
		(await send(139, create)).includes("already has 20 saved goals") &&
		ledger.get({ conversation: reopened, id: "g-139" }) === undefined &&
		(await send(140, "/goal list")).includes("g-138 · Pending") &&
		(await send(141, "/goal start g-138")).includes("/goal start g-138 confirm") &&
		ledger.get({ conversation: reopened, id: "g-138" })?.runs === 0
	);
}
