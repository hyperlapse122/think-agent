import type { EndedTurn } from "./chat.ts";
import { FILE_EDIT_TURN } from "./delegate-files.ts";
import type { Outgoing } from "./deliveries.ts";
import { REPORT_SKILL_FAILURE } from "./report-skill.ts";
import type { RunOrigin, Runs } from "./runs.ts";

const NO_UPDATE = "NO_UPDATE";

// A background turn's ID names what started it, and Think keeps the ID across restarts.
const ORIGINS = ["schedule", "event", "monitor", "delegate", "client"] as const;
export function originOf(requestId: string): RunOrigin {
	return ORIGINS.find((origin) => requestId.startsWith(`${origin}:`)) ?? "chat";
}

interface TurnResponseEffects {
	runs: Pick<Runs, "finish" | "get">;
	review: (
		turn: Pick<EndedTurn, "conversation" | "requestId" | "text" | "waiting"> & {
			reviewReply: string;
		},
	) => void;
	askForApprovals: (conversation: string, waiting: EndedTurn["waiting"]) => Promise<void>;
	isFileEditContinuation: (conversation: string, requestId: string) => boolean;
	say: (conversation: string, message: Outgoing) => Promise<void>;
	monitorNotBefore: () => number | undefined;
}

export async function settleTurnResponse(
	{ conversation, requestId, status, text, waiting, reviewReply }: EndedTurn,
	reason: string | undefined,
	{
		runs,
		review,
		askForApprovals,
		isFileEditContinuation,
		say,
		monitorNotBefore,
	}: TurnResponseEffects,
) {
	runs.finish(requestId, status, reason);
	const run = runs.get(requestId);
	// A completed hook can retry an interrupted delivery. A cleared turn must stay silent.
	if (run?.status === "aborted") {
		return;
	}
	if (reviewReply) {
		review({ conversation, requestId, reviewReply, text, waiting });
	}
	await askForApprovals(conversation, waiting);
	if (run?.status === "budget") {
		await say(conversation, {
			key: `stopped:${requestId}`,
			kind: "alert",
			text: `I stopped a ${run.origin} run. ${run.stop}`,
		});
		return;
	}
	if (
		status === "completed" &&
		!text &&
		waiting.length === 0 &&
		!requestId.startsWith(FILE_EDIT_TURN) &&
		!isFileEditContinuation(conversation, requestId)
	) {
		await say(conversation, {
			key: `empty:${requestId}`,
			kind: "alert",
			text: `A ${originOf(requestId)} run ended after its last step without an answer. Ask me to go on, or make the task smaller.`,
		});
		return;
	}
	// Whoever sent the message sees the reply where it was sent.
	if (/^(?:messenger|client):/u.test(requestId) || status === "aborted") {
		return;
	}
	if (status === "error") {
		await say(conversation, {
			key: `failed:${requestId}`,
			kind: "alert",
			text: reason?.startsWith(REPORT_SKILL_FAILURE)
				? reason
				: `A ${originOf(requestId)} run failed. Send /status for the reason.`,
		});
		return;
	}
	if (text && text !== NO_UPDATE) {
		await say(conversation, {
			key: `turn:${requestId}`,
			kind: "turn",
			text,
			notBefore: originOf(requestId) === "monitor" ? monitorNotBefore() : undefined,
		});
	}
}
