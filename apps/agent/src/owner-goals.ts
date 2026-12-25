import { GoalLedger } from "./goal-ledger.ts";
import type { Goal, GoalScope } from "./goal-ledger.ts";

import type { GoalWake } from "./goal-runs.ts";

const MAX_GOALS = 20;
const MAX_TEXT = 500;
const MAX_RUNS = 20;
const MAX_TOKENS = 1_000_000;
export const GOAL_COMMAND = /^\/goal(?:@\w+)?(?=\s|$)/iu;
export const GOAL_MAX_AGE_MS = 10 * 60_000;
const UPDATE_WINDOW_MS = 24 * 60 * 60_000;
export const GOAL_UPDATE_CURSOR = "owner-goal:update-cursor";
export const LAST_OWNER_MESSAGE = "last-owner-message";
export const GOAL_STALE = "This /goal request was already handled or expired. Send a new command.";
export const GOAL_PRIVATE = "Type /goal in your private chat.";
const BUDGET_HELP = `Use 1–${MAX_RUNS} runs and 1–${MAX_TOKENS.toLocaleString("en-US")} tokens.`;
const TEXT_HELP = `Objective and completion criteria each need one line of 1–${MAX_TEXT} characters.`;

export const GOAL_HELP = [
	"/goal create RUNS TOKENS | OBJECTIVE | COMPLETION CRITERIA",
	"/goal list",
	"/goal status ID",
	"/goal start ID",
	"/goal cancel ID",
	BUDGET_HELP,
	TEXT_HELP,
	"New goals stay pending until you confirm a start.",
].join("\n");

const STOP_LABELS = {
	criteria_met: "Completed",
	cancelled: "Cancelled",
	failed: "Stopped · Run failed",
	interrupted: "Stopped · Run interrupted",
	deployment_limit: "Stopped · Deployment token cap reached",
	run_limit: "Stopped · Run cap reached",
	token_limit: "Stopped · Token cap reached",
} satisfies Record<NonNullable<Goal["reason"]>, string>;

export function goalStatus(goal: Goal, started = false) {
	if (goal.reason) {
		return STOP_LABELS[goal.reason];
	}
	if (goal.activeOccurrence) {
		return "Running";
	}
	return goal.runs
		? "Open · Between runs"
		: started
			? "Queued"
			: "Pending · Execution has not started";
}

function cap(text: string | undefined, max: number) {
	const value = Number(text);
	return text && /^[1-9]\d*$/u.test(text) && value <= max ? value : undefined;
}

function goalText(text: string | undefined): text is string {
	return (
		!!text &&
		text.length <= MAX_TEXT &&
		text.isWellFormed() &&
		!/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text)
	);
}

export function goalScope(conversation: string, epoch: string) {
	return JSON.stringify([conversation, epoch]);
}

export class OwnerGoals {
	readonly ledger: GoalLedger;

	constructor(
		private storage: DurableObjectStorage,
		private containsCredential: (text: string) => boolean,
		private runs?: {
			started: (scope: GoalScope) => boolean;
			start: (goal: GoalWake) => Promise<string>;
			cancel: (scope: GoalScope) => Promise<void>;
			retire: (conversation: string) => void;
		},
	) {
		this.ledger = new GoalLedger(storage);
	}

	/** Telegram can restart its update sequence after a week without updates. */
	observe(updateId: number | undefined, now = Date.now()) {
		if (updateId === undefined || !Number.isSafeInteger(updateId) || updateId <= 0) {
			return false;
		}
		const { kv } = this.storage;
		const last = kv.get<{ id: number; received: number }>(GOAL_UPDATE_CURSOR);
		if (last && now - last.received < UPDATE_WINDOW_MS && updateId <= last.id) {
			return false;
		}
		kv.put(GOAL_UPDATE_CURSOR, { id: updateId, received: now });
		return true;
	}

	handle(
		text: string,
		{
			owner,
			direct,
			messageId,
			updateId,
			sentAt,
			now,
		}: {
			owner: boolean;
			direct: boolean;
			messageId: number;
			updateId?: number;
			sentAt?: number;
			now: number;
		},
		scope: () => Omit<GoalWake, "id"> | undefined,
	) {
		const validId = Number.isSafeInteger(messageId) && messageId > 0;
		const freshUpdate = owner && validId && this.observe(updateId, now);
		if (!direct || !owner || !validId) {
			return GOAL_PRIVATE;
		}
		const { kv } = this.storage;
		const sent = (sentAt ?? 0) * 1000;
		if (
			!freshUpdate ||
			messageId <= (kv.get<number>(LAST_OWNER_MESSAGE) ?? 0) ||
			!Number.isSafeInteger(sent) ||
			sent < now - GOAL_MAX_AGE_MS ||
			sent > now + 60_000
		) {
			return GOAL_STALE;
		}
		kv.put(LAST_OWNER_MESSAGE, messageId);
		const conversation = scope();
		return conversation === undefined
			? "This conversation is being reset. Send /goal when it finishes."
			: this.command(text, conversation.name, conversation.epoch, messageId);
	}

	retire(conversation: string, epoch: string | undefined) {
		if (epoch !== undefined) {
			const scope = goalScope(conversation, epoch);
			if (this.runs) {
				this.runs.retire(scope);
			} else {
				this.ledger.removeConversation(scope);
			}
		}
	}

	private async command(text: string, name: string, epoch: string, messageId: number) {
		const conversation = goalScope(name, epoch);
		const args = text.replace(GOAL_COMMAND, "").trim();
		const [action] = args.split(/\s+/u, 1);
		if (action === "create") {
			return this.create(args, conversation, messageId);
		}
		if (args === "list") {
			const goals = this.ledger.list(conversation, MAX_GOALS);
			return goals.length
				? goals
						.map(({ id, ...goal }) => {
							const objective = goal.objective ?? goal.criteria;
							const preview =
								objective.length > 65 ? objective.slice(0, 65).toWellFormed() + "…" : objective;
							return `${id} · ${goalStatus(goal, this.runs?.started({ conversation, id }))}\n${preview}`;
						})
						.join("\n\n")
				: "No goals in this conversation. Send /goal to see how to create one.";
		}
		const request = /^(status|start|cancel)\s+(g-[1-9]\d{0,15})(?:\s+(confirm))?$/u.exec(args);
		if (!request || (request[1] === "status" && request[3])) {
			return GOAL_HELP;
		}
		const [, verb, id, confirm] = request;
		const scope = { id, conversation };
		const goal = this.ledger.get(scope);
		if (!goal) {
			return `No goal ${id} in this conversation. See /goal list.`;
		}
		if (verb === "status") {
			return [
				`${id} · ${goalStatus(goal, this.runs?.started({ conversation, id }))}`,
				...(goal.objective ? [`Objective\n${goal.objective}`] : []),
				`Completion criteria\n${goal.criteria}`,
				`Runs ${goal.runs} / ${goal.runLimit}`,
				`Tokens ${goal.tokens} / ${goal.tokenLimit}`,
				goal.progress ? `Latest progress\n${goal.progress}` : "No progress yet.",
			].join("\n");
		}
		if (goal.reason) {
			return `${id} · ${goalStatus(goal, this.runs?.started({ conversation, id }))}`;
		}
		if (verb === "start") {
			if (!goal.objective) {
				return `${id} needs an objective. Send /goal to create a new goal.`;
			}
			if (this.runs?.started(scope)) {
				return `${id} is already queued or running. See /goal status ${id}.`;
			}
			if (!confirm) {
				return `Start ${id} with up to ${goal.runLimit} runs and ${goal.tokenLimit} tokens? Goal runs can only produce text. Send /goal start ${id} confirm to start.`;
			}
			return this.runs
				? this.runs.start({ name, epoch, id })
				: "Goal execution is unavailable here.";
		}
		if (!confirm) {
			return `Cancel ${id}? The goal will stay in /goal list as cancelled. Send /goal cancel ${id} confirm to cancel it.`;
		}
		if (this.runs) {
			await this.runs.cancel(scope);
		} else {
			this.ledger.cancel(scope);
		}
		return `Cancelled ${id}.`;
	}

	private create(args: string, conversation: string, messageId: number) {
		if (args.length > MAX_TEXT * 2 + 100) {
			return TEXT_HELP;
		}
		const [caps, objective, criteria, extra] = args.split("|", 4).map((part) => part.trim());
		const [, runs, tokens, extraCap] = caps.split(/\s+/u, 4);
		if (criteria === undefined || extra !== undefined || extraCap) {
			return GOAL_HELP;
		}
		const runLimit = cap(runs, MAX_RUNS);
		const tokenLimit = cap(tokens, MAX_TOKENS);
		if (!runLimit || !tokenLimit) {
			return BUDGET_HELP;
		}
		if (!goalText(objective) || !goalText(criteria)) {
			return TEXT_HELP;
		}
		if (this.containsCredential(objective) || this.containsCredential(criteria)) {
			return "Remove credentials from the objective and completion criteria, then send /goal create again.";
		}
		if (this.ledger.list(conversation, MAX_GOALS).length >= MAX_GOALS) {
			return `This conversation already has ${MAX_GOALS} saved goals. Use /new to start another conversation.`;
		}
		const id = `g-${messageId}`;
		this.ledger.create({ conversation, id }, { objective, criteria, runLimit, tokenLimit });
		return `Saved ${id}. Send /goal start ${id} to review and start it.`;
	}
}
