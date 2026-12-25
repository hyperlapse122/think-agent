import { action } from "@cloudflare/think";
import { createHash } from "node:crypto";
import { z } from "zod";

export const REPORT_PROPOSAL = "propose_report";
export const REPORT_PROPOSAL_REFUSED =
	"A report proposal needs a current, direct owner conversation.";
export const REPORT_APPROVAL_STALE =
	"This report approval no longer applies. Request a new proposal.";

export const reportProposalInput = z.strictObject({
	when: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.describe(
			"Owner-local schedule: every day at HH:mm, every weekday at HH:mm, or every week on monday,friday at HH:mm",
		),
	text: z.string().trim().min(1).max(1200).describe("Exact request for the recurring text report"),
});
export type ReportProposalInput = z.infer<typeof reportProposalInput>;
export const reportProposalTerms = reportProposalInput.extend({
	conversation: z.string(),
	timeZone: z.string(),
	tokenCap: z.number().int().positive(),
	epoch: z.string(),
});
export type ReportProposalTerms = z.infer<typeof reportProposalTerms>;

export function reportProposalKey(terms: ReportProposalTerms, run: string) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				run,
				terms.conversation,
				terms.epoch,
				terms.when,
				terms.timeZone,
				terms.tokenCap,
				terms.text,
			]),
		)
		.digest("hex");
}

export function reportProposalPreview(terms: ReportProposalTerms) {
	return [
		`Request: ${terms.text}`,
		`Timing: ${terms.when} · ${terms.timeZone}`,
		`Target: ${terms.conversation} conversation → owner's private Telegram`,
		`Limits: ${terms.tokenCap} tokens per run, deployment budgets, text only, no tools or attached skill.`,
		"Runs until cancelled. Manage it with /reminders.",
	].join("\n");
}

export function reportProposalAction(
	prepare: (input: ReportProposalInput, run: string) => Promise<ReportProposalTerms>,
	dispatch: (terms: ReportProposalTerms, run: string, signal: AbortSignal) => Promise<string>,
) {
	return action({
		description:
			"Suggest a recurring text report in a direct owner conversation. Use for a suggestion that the owner has not explicitly asked to schedule. The owner must approve the exact proposal before a job exists. Use the current conversation only and ask for a report that can be written without tools or an attached skill.",
		inputSchema: reportProposalInput,
		kind: "durable-pause",
		approvalSummary: "Schedule a recurring text report",
		approvalRisk: "medium",
		approval: async ({ input, ctx }) => {
			Object.assign(input, await prepare(input, ctx.requestId));
			ctx.signal.throwIfAborted();
			return true;
		},
		idempotencyKey: ({ input, ctx }) =>
			reportProposalKey(reportProposalTerms.parse(input), ctx.requestId),
		execute: (input, ctx) => dispatch(reportProposalTerms.parse(input), ctx.requestId, ctx.signal),
	});
}
