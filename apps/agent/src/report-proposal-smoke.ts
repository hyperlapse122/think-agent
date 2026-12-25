import type { DynamicAgentStub } from "agents";
import type { LanguageModel } from "ai";
import { Assistant } from "./assistant.ts";
import { waitFor } from "./delegated-edit-smoke.ts";
import type { ReportProposalTerms } from "./report-proposal.ts";
import { REPORT_APPROVAL_STALE, REPORT_PROPOSAL, reportProposalTerms } from "./report-proposal.ts";
import { ownerPress, TELEGRAM_PROVIDER } from "./telegram.ts";
import type { Buttons, sendMessage } from "./telegram.ts";

export const REPORT_PROPOSAL_SMOKE = "report-proposal-smoke";
const owner = 452;
const token = "synthetic-fixture";
const timeZone = "Asia/Seoul";
const tokenCap = 24_000;
const reportRequest = "Summarize the synthetic rail notes.";
const scheduleKey = "proposal-smoke:schedule";
const request = "Keep track of the synthetic rail notes.";
const reportText = "Synthetic rail report.";
const countKey = "proposal-smoke:model-reports";
const noticeKey = "proposal-smoke:notice";
const replyKey = "proposal-smoke:report-deliveries";
type LocalModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type StreamPart =
	Awaited<ReturnType<LocalModel["doStream"]>>["stream"] extends ReadableStream<infer Part>
		? Part
		: never;

function check(condition: unknown, stage = "assertion"): asserts condition {
	if (!condition) {
		throw new Error(`Report proposal smoke failed: ${stage}`);
	}
}

export class ReportProposalSmokeFacet extends Assistant {
	constructor(ctx: DurableObjectState) {
		// Pass only synthetic settings. No production secrets, providers or service bindings enter.
		const env: Omit<Partial<Env>, "SOUL"> & { SOUL: Pick<R2Bucket, "get"> } = {
			TELEGRAM_OWNER_ID: String(owner),
			TELEGRAM_BOT_TOKEN: token,
			OWNER_TIME_ZONE: timeZone,
			RUN_TOKEN_BUDGET: String(tokenCap),
			DAILY_TOKEN_BUDGET: "100000",
			ASSISTANT_MODEL: "local-smoke",
			ASSISTANT_EFFORT: "low",
			MODEL_PRICES: {},
			SOUL: { get: async () => null },
		};
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The SDK requires the generated Worker environment type.
		super(ctx, Object.freeze(env) as Env);
	}

	protected override async sendDelivery(
		{ TELEGRAM_OWNER_ID, TELEGRAM_BOT_TOKEN }: Parameters<typeof sendMessage>[0],
		text: string,
		options?: Parameters<typeof sendMessage>[2],
	) {
		check(TELEGRAM_OWNER_ID === String(owner) && TELEGRAM_BOT_TOKEN === token);
		const { kv } = this.ctx.storage;
		if (options?.kind === "approval") {
			kv.put(noticeKey, { text, buttons: options.buttons });
		} else if (options?.kind === "turn" && text === reportText) {
			kv.put(replyKey, (kv.get<number>(replyKey) ?? 0) + 1);
		}
		return "sent" as const;
	}

	protected override turnModel(): LocalModel {
		return {
			specificationVersion: "v4",
			provider: "local",
			modelId: "report-proposal-smoke",
			supportedUrls: {},
			async doGenerate() {
				throw new Error("Unexpected report fixture generation");
			},
			doStream: async ({ prompt, tools }) => {
				const last = prompt.at(-1);
				const input = last?.role === "user" ? JSON.stringify(last.content) : "";
				const scheduled = input.includes(`A scheduled report is due. Request: ${reportRequest}`);
				const when = input.includes(request)
					? this.ctx.storage.kv.get<string>(scheduleKey)
					: undefined;
				if (scheduled) {
					const { kv } = this.ctx.storage;
					kv.put(countKey, (kv.get<number>(countKey) ?? 0) + 1);
					check(!tools?.length);
				}
				if (when) {
					check(tools?.some(({ name }) => name === REPORT_PROPOSAL));
				}
				return {
					stream: new ReadableStream<StreamPart>({
						start(controller) {
							controller.enqueue({ type: "stream-start", warnings: [] });
							if (when) {
								controller.enqueue({
									type: "tool-call",
									toolCallId: crypto.randomUUID(),
									toolName: REPORT_PROPOSAL,
									input: JSON.stringify({ when, text: reportRequest }),
								});
							} else {
								controller.enqueue({ type: "text-start", id: "reply" });
								controller.enqueue({
									type: "text-delta",
									id: "reply",
									delta: scheduled ? reportText : "Synthetic proposal turn settled.",
								});
								controller.enqueue({ type: "text-end", id: "reply" });
							}
							controller.enqueue({
								type: "finish",
								finishReason: { unified: when ? "tool-calls" : "stop", raw: undefined },
								usage: {
									inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
									outputTokens: { total: 1, text: 1, reasoning: 0 },
								},
							});
							controller.close();
						},
					}),
				};
			},
		};
	}

	async command(text: string, message: number) {
		const reply = await this.ownerInput(text, TELEGRAM_PROVIDER, `${owner}:${message}`);
		return typeof reply === "string" ? reply : reply?.text;
	}

	async propose(run: string, when: string) {
		const { kv } = this.ctx.storage;
		kv.delete(noticeKey);
		kv.put(scheduleKey, when);
		await this.submitMessages(
			[{ id: run, role: "user", parts: [{ type: "text", text: request }] }],
			{ submissionId: run },
		);
	}

	async parked(when: string) {
		const [pending, extra] = await this.pendingApprovals();
		const notice = this.ctx.storage.kv.get<{
			text: string;
			buttons?: Buttons;
		}>(noticeKey);
		if (!pending || !notice) {
			return;
		}
		const { action, input, requestId } = pending.descriptor;
		const terms = reportProposalTerms.parse(input);
		const [row, extraRow] = notice.buttons ?? [];
		const [once, reject, extraButton] = row ?? [];
		const id = /^approve:([a-f0-9]+)$/u.exec(once?.callback_data ?? "")?.[1];
		check(
			!extra &&
				!extraRow &&
				!extraButton &&
				action === REPORT_PROPOSAL &&
				id &&
				once?.text === "Approve once" &&
				reject?.text === "Reject" &&
				reject.callback_data === `reject:${id}` &&
				terms.conversation === "main" &&
				terms.text === reportRequest &&
				terms.when === when &&
				terms.timeZone === timeZone &&
				terms.tokenCap === tokenCap &&
				notice.text.includes(
					[
						`Request: ${reportRequest}`,
						`Timing: ${when} · ${timeZone}`,
						"Target: main conversation → owner's private Telegram",
						`Limits: ${tokenCap} tokens per run, deployment budgets, text only, no tools or attached skill.`,
					].join("\n"),
				),
		);
		const sent =
			this.ctx.storage.sql
				.exec("SELECT 1 FROM deliveries WHERE key = ? AND state = 'sent'", `approval:${id}`)
				.toArray().length > 0;
		return sent ? { id, requestId, terms } : undefined;
	}

	async press(data: string, sender = owner) {
		const callback = ownerPress(
			{
				callback_query: {
					id: "smoke",
					data,
					from: { id: sender },
					message: { chat: { type: "private" } },
				},
			},
			String(owner),
		);
		return callback && this.ownerPress(callback.data);
	}

	async approveWithoutWake(id: string) {
		check((await this.press(`approve:${id}`)) === "Approved.");
		const wakes = (await this.listSchedules()).filter(
			({ callback }) => callback === "applyDecision",
		);
		// Leave the saved owner decision for onStart() to recover.
		check(wakes.length === 1 && (await this.cancelSchedule(wakes[0].id)));
		const decision = this.ctx.storage.sql
			.exec("SELECT state, report_dispatched, report_job FROM approvals WHERE id = ?", id)
			.one();
		check(
			decision.state === "approved" &&
				decision.report_dispatched === null &&
				decision.report_job === null,
		);
		await this.ctx.storage.sync();
	}

	async receipt(id: string) {
		const result = this.ctx.storage.sql
			.exec<{ report_job: string | null; report_dispatched: number | null }>(
				"SELECT report_job, report_dispatched FROM approvals WHERE id = ?",
				id,
			)
			.one();
		return result.report_dispatched === null ? null : result.report_job;
	}

	async replay(run: string, terms: ReportProposalTerms) {
		try {
			return await this.dispatchReportProposal("main", run, terms, new AbortController().signal);
		} catch (error) {
			if (!(error instanceof Error) || error.message !== REPORT_APPROVAL_STALE) {
				throw error;
			}
			return null;
		}
	}

	async fire(job: string, when: string, at: number) {
		const [[taskId, task] = [], ...extra] = Object.entries(this.getScheduledTasks());
		check(
			!extra.length &&
				taskId &&
				task?.handler &&
				task.schedule === when &&
				task.timezone === timeZone,
			"schedule",
		);
		const occurrence = {
			taskId,
			scheduledFor: at,
			scheduledForDate: new Date(at),
			occurrenceKey: `${job}:${at}`,
			idempotencyKey: `fixture:${job}:${at}`,
			schedule: task.schedule,
			scheduleKind: "wall-clock" as const,
		};
		await task.handler(occurrence);
		await task.handler(occurrence);
	}

	reportCounts() {
		const { kv, sql } = this.ctx.storage;
		return {
			model: kv.get<number>(countKey) ?? 0,
			delivered: kv.get<number>(replyKey) ?? 0,
			occurrences: sql.exec("SELECT occurrence FROM job_occurrences").toArray().length,
		};
	}
}

export async function exerciseReportProposal(
	open: () => Promise<DynamicAgentStub<ReportProposalSmokeFacet>>,
	restart: () => void,
) {
	let fixture = await open();
	const deadline = Date.now() + 12_000;
	// Keep the real alarm away from the synthetic occurrence driven by this probe.
	const later = new Date(Date.now() + 12 * 60 * 60 * 1000);
	const when = `every day at ${new Intl.DateTimeFormat("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
	}).format(later)}`;
	const list = () => fixture.command("/reminders", 1);
	const empty = "No reminders or scheduled reports. Ask me to schedule one.";
	const park = async (run: string) => {
		await fixture.propose(run, when);
		const pending = await waitFor(() => fixture.parked(when), Boolean, deadline);
		check(pending && pending.requestId === run);
		return pending;
	};
	const rejected = await park("client:report-reject");
	check((await list()) === empty);
	check((await fixture.press(`reject:${rejected.id}`)) === "Rejected.");
	check((await fixture.press(`approve:${rejected.id}`)) === "Already rejected.");
	await waitFor(
		async () => (await fixture.pendingApprovals()).length,
		(n) => n === 0,
		deadline,
	);

	const approved = await park("client:report-approve");
	check((await list()) === empty);
	check((await fixture.press(`approve:${approved.id}`, owner + 1)) === undefined);
	check(
		(await fixture.press(`always:${approved.id}`)) ===
			"This request supports one-time approval. Choose Approve once or Reject.",
	);
	await fixture.approveWithoutWake(approved.id);
	check((await list()) === empty);
	restart();
	fixture = await open();
	const job = await waitFor(() => fixture.receipt(approved.id), Boolean, deadline);
	check(job && /^recurring-[a-f0-9]+$/u.test(job));
	check((await fixture.press(`approve:${approved.id}`)) === "Already approved.");
	const replay = () => fixture.replay(approved.requestId, approved.terms);
	check((await replay())?.includes(job));
	const jobs = await list();
	check(
		jobs?.startsWith(
			`${job} · Active scheduled report
${reportRequest}
${when} · ${timeZone}
Token cap: ${tokenCap} per run

`,
		) && jobs.split(reportRequest).length === 2,
		"duplicate jobs",
	);

	await fixture.fire(job, when, Math.floor(Date.now() / 1000) * 1000);
	const counts = await waitFor(
		() => fixture.reportCounts(),
		({ delivered }) => delivered > 0,
		deadline,
	);
	check(
		counts.model === 1 && counts.delivered === 1 && counts.occurrences === 1,
		"duplicate occurrence",
	);

	const reset = await park("client:report-reset");
	check((await fixture.command("/reset main confirm", 2)) === "main is empty now.", "reset");
	check((await fixture.press(`approve:${reset.id}`)) === "Already rejected.");
	check((await replay()) === null, "stale replay");
	check((await list()) === empty, "reset jobs");
	return true;
}
