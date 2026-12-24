import type { ApprovalDecision, Approvals, Waiting } from "./approvals.ts";
import type { Delegations } from "./delegate.ts";
import { FILE_EDIT_TURN, fileEditActionInput } from "./delegate-files.ts";

export function delegatedEditOffer(delegations: Delegations, conversation: string, entry: Waiting) {
	const input = fileEditActionInput.safeParse(JSON.parse(entry.input));
	const call = entry.toolCallId;
	if (!input.success || !call || entry.run !== `${FILE_EDIT_TURN}${input.data.run}`) {
		return {};
	}
	const { run } = input.data;
	const preview = delegations.editPreview(conversation, run);
	if (!preview) {
		return { run, refusal: delegations.refuseStaleDraft(conversation, run) };
	}
	return {
		offer: { ...entry, input: preview.text, fileEdit: { run, call, digest: preview.digest } },
	};
}

export function applyApprovedEdit(
	approvals: Approvals,
	delegations: Delegations,
	conversation: string,
	run: string,
	requestId: string,
	toolCallId: string,
) {
	const digest =
		requestId === `${FILE_EDIT_TURN}${run}`
			? approvals.fileEditDecision(conversation, run, toolCallId)
			: undefined;
	return digest ? delegations.applyEdit(conversation, run, digest) : undefined;
}

export function applyEditDecision(
	approvals: Approvals,
	delegations: Delegations,
	decision: ApprovalDecision,
) {
	const rejected = approvals.rejectedFileEdit(decision);
	if (rejected) {
		delegations.discardEdit(decision.conversation, rejected);
	}
	return approvals.apply(decision);
}
