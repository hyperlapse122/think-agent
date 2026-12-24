import type { Think } from "@cloudflare/think";
import type { LanguageModel } from "ai";
import type { Approvals } from "./approvals.ts";
import type { EndedTurn } from "./chat.ts";
import { draftLearnedSkill, learningRefusal, SKILL_REVIEW_MAX_BYTES } from "./learn.ts";
import type { ModelSelection } from "./model-settings.ts";
import type { Meter, Runs } from "./runs.ts";
import type { Skills } from "./skills.ts";

type ChatResponse = Parameters<Think<Env>["onChatResponse"]>[0];
type ReviewTurn = Pick<
	EndedTurn,
	"conversation" | "requestId" | "reviewReply" | "text" | "waiting"
>;

type ReviewDependencies = {
	budget: () => number;
	approvals: Pick<Approvals, "turnAccess" | "mcpEpoch">;
	runs: Runs;
	skills: Skills;
	secrets: Parameters<typeof learningRefusal>[1];
	readRequest: (conversation: string, reply: string) => Promise<string>;
	hasConversation: (conversation: string) => boolean;
	resolveModel: () => Promise<ModelSelection | undefined>;
	createModel: (meter: Meter, selection: ModelSelection) => LanguageModel;
};

export function completedSkillReviewReply(
	{ message, status, continuation }: Pick<ChatResponse, "message" | "status" | "continuation">,
	text: string,
) {
	return status === "completed" &&
		!continuation &&
		text &&
		message.parts.at(-1)?.type === "text" &&
		message.parts.some(({ type }) => type.startsWith("tool-") || type === "dynamic-tool") &&
		message.parts.every((part) =>
			"toolCallId" in part
				? part.state === "output-available" &&
					!(typeof part.output === "object" && part.output !== null && "error" in part.output)
				: true,
		)
		? message.id
		: undefined;
}

export class SkillReview {
	constructor(private readonly dependencies: ReviewDependencies) {}

	private active?: { conversation: string; controller: AbortController };

	cancel(conversation?: string) {
		const review = this.active;
		if (review && (conversation === undefined || review.conversation === conversation)) {
			review.controller.abort();
		}
	}

	async consider({ conversation, requestId, reviewReply, text, waiting }: ReviewTurn) {
		const { budget, approvals, runs, skills, secrets } = this.dependencies;
		if (
			!reviewReply ||
			!/^(?:messenger|client):/u.test(requestId) ||
			approvals.turnAccess(conversation, requestId) !== "owner" ||
			waiting.some(({ run }) => run === requestId)
		) {
			return;
		}
		const limit = budget();
		const epoch = approvals.mcpEpoch(conversation);
		if (!(limit > 0) || epoch === undefined || !runs.claimSkillReview(requestId) || this.active) {
			return;
		}
		const controller = new AbortController();
		const { signal } = controller;
		this.active = { conversation, controller };
		const sourceChanged = () =>
			signal.aborted ||
			approvals.mcpEpoch(conversation) !== epoch ||
			!this.dependencies.hasConversation(conversation);
		try {
			const request = await this.dependencies.readRequest(conversation, reviewReply);
			const source = { request, answer: text };
			if (
				!request ||
				new TextEncoder().encode(JSON.stringify(source)).byteLength > SKILL_REVIEW_MAX_BYTES ||
				learningRefusal(`${request}\n${text}`, secrets) ||
				sourceChanged()
			) {
				return;
			}
			const selection = await this.dependencies.resolveModel();
			if (!selection || sourceChanged()) {
				return;
			}
			const run = `review:${requestId}`;
			runs.start(run, "skill review");
			let status: "completed" | "error" = "error";
			try {
				await skills.importProposal(
					async () => {
						const model = this.dependencies.createModel(
							runs.skillReviewMeter(run, limit),
							selection,
						);
						const draft = await draftLearnedSkill(model, source, signal);
						if ("error" in draft) {
							if (draft.noSkill) {
								status = "completed";
							}
							return draft;
						}
						status = "completed";
						return { text: draft.text, reason: "Proposed after a completed owner task." };
					},
					{
						stale: "The skill changed during background review.",
						sourceChanged,
						scan: (text) => learningRefusal(text, secrets),
						backgroundReview: true,
					},
				);
			} finally {
				runs.finish(run, signal.aborted ? "aborted" : status);
			}
		} finally {
			this.active = undefined;
		}
	}
}
