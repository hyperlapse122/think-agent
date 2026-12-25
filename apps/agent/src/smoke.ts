import { createAI } from "agents/models/ai-sdk";
import { generateText } from "ai";
import { approvalStages } from "./approval-smoke.ts";
import { COMMAND_ROUTING_SMOKE } from "./command-routing-smoke.ts";
import { checkpointStages } from "./checkpoint-smoke.ts";
import { DELIVERY_SAFETY_SMOKE } from "./delivery-safety-smoke.ts";
import { inspectDoctor } from "./doctor.ts";
import { documentSmoke } from "./document-smoke.ts";
import type { EventStage } from "./event-smoke.ts";
import { GOALS_MEDIA } from "./goal-smoke.ts";
import { modelStages } from "./model-smoke.ts";
import { MONITOR_HISTORY_MEDIA } from "./monitor-history-smoke.ts";
import { primaryModel } from "./model.ts";
import { deploymentDiagnosticFallbacks } from "./fallback-routes.ts";
import { REPORT_PROPOSAL_SMOKE } from "./report-proposal-smoke.ts";
import { statusRelease } from "./release.ts";
import { secretsMatch } from "./telegram.ts";
import { transcriptStages } from "./transcript-smoke.ts";
import type { TranscriptResult } from "./transcript-smoke.ts";
import { WEB_POLICY_MEDIA } from "./web-policy-smoke.ts";
import { primarySearch } from "./web.ts";

export const SMOKE_PATH = "/owner/smoke";
type Fixture =
	| "checkpoints"
	| "transcript"
	| "conversations"
	| "approvals"
	| "mcp-grants"
	| "skills"
	| "events"
	| "models"
	| "delivery-safety"
	| "command-routing"
	| "report-proposal";
const fixtureMediaTypes = new Map<string, Fixture>([
	[`application/vnd.think-agent.${REPORT_PROPOSAL_SMOKE}+json`, "report-proposal"],
	[`application/vnd.think-agent.${COMMAND_ROUTING_SMOKE}+json`, "command-routing"],
	[`application/vnd.think-agent.${DELIVERY_SAFETY_SMOKE}+json`, "delivery-safety"],
	["application/vnd.think-agent.models-smoke+json", "models"],
	["application/vnd.think-agent.skills-smoke+json", "skills"],
	["application/vnd.think-agent.events-smoke+json", "events"],
	["application/vnd.think-agent.mcp-grants-smoke+json", "mcp-grants"],
	["application/vnd.think-agent.approvals-smoke+json", "approvals"],
	["application/vnd.think-agent.checkpoints-smoke+json", "checkpoints"],
	["application/vnd.think-agent.transcript-smoke+json", "transcript"],
	["application/vnd.think-agent.conversations-smoke+json", "conversations"],
]);

const releaseSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const TIMEOUT_MS = 15_000;
type Status = "ok" | "failed";
type OptionalStatus = Status | "disabled";

function diagnosticStatus(reachable: boolean | undefined): OptionalStatus {
	return reachable === undefined ? "disabled" : reachable ? "ok" : "failed";
}

async function probe(check: () => Promise<boolean>): Promise<Status> {
	try {
		return (await check()) ? "ok" : "failed";
	} catch {
		return "failed";
	}
}

async function checkMemory(brain: NonNullable<Env["SECOND_BRAIN"]>, workspace: string) {
	const timer = new AbortController();
	try {
		const result = await Promise.race([
			brain.call("list_recent", { workspace, limit: 1 }),
			scheduler.wait(TIMEOUT_MS, { signal: timer.signal }),
		]);
		return !!result && !result.isError && typeof result.text === "string" && result.text !== "";
	} finally {
		timer.abort();
	}
}

export async function smokeCheck(
	request: Request,
	env: Env,
	runFixture: Record<
		Exclude<Fixture, "checkpoints" | "approvals" | "events" | "transcript" | "models">,
		(release: string) => Promise<boolean>
	> & {
		releases: () => Promise<Array<string>>;
		goals: (release: string) => Promise<boolean>;
		"monitor-history": (release: string) => Promise<boolean>;
		webPolicy: (release: string) => Promise<boolean>;
		textAttachments: (release: string) => Promise<boolean>;
		checkpoints: (release: string) => Promise<boolean | string>;
		approvals: (release: string) => Promise<boolean | string>;
		events: (release: string) => Promise<boolean | EventStage>;
		models: (release: string) => Promise<true | (typeof modelStages)[number]>;
		transcript: (release: string) => Promise<TranscriptResult>;
	},
) {
	const headers = { "cache-control": "no-store" };
	const secret = env.OWNER_CLIENT_SECRET;
	if (
		!secret ||
		!(await secretsMatch(request.headers.get("authorization") ?? "", `Bearer ${secret}`))
	) {
		return new Response(null, { status: 401, headers });
	}
	const release = env.RELEASE_SHA;
	if (request.method === "GET" && !releaseSha.test(release)) {
		return new Response(null, { status: 503, headers });
	}
	if (!release || request.headers.get("if-match") !== `"${release}"`) {
		return new Response(null, { status: 412, headers });
	}
	if (request.method === "GET") {
		const releases = await Promise.resolve()
			.then(runFixture.releases)
			.catch(() => []);
		if (
			releases.length !== fixtureMediaTypes.size ||
			!releases.every((value) => typeof value === "string" && releaseSha.test(value))
		) {
			return new Response(null, { status: 503, headers });
		}
		const readiness = releases.every((value) => value === release) ? "ready" : "skew";
		return Response.json({ release, readiness }, { headers });
	}
	const accept = request.headers.get("accept") ?? "";
	if (accept === "application/vnd.think-agent.diagnostics-smoke+json") {
		const targets = deploymentDiagnosticFallbacks(env);
		const { bindings, secrets, primary, fallbacks, memory } = await inspectDoctor(
			env,
			{ provider: "anthropic", id: env.ASSISTANT_MODEL },
			targets ?? [],
		);
		const fallback =
			targets === undefined
				? false
				: fallbacks.length > 0
					? fallbacks.every(({ available }) => available)
					: undefined;
		const ok =
			primary &&
			bindings.every(({ configured }) => configured) &&
			secrets.every(({ configured }) => configured) &&
			memory !== false &&
			fallback !== false;
		return Response.json(
			{
				release,
				statusRelease: statusRelease(release),
				checks: {
					diagnostics: ok ? "ok" : "failed",
					memory: diagnosticStatus(memory),
					fallback: diagnosticStatus(fallback),
				},
			},
			{ status: ok ? 200 : 503, headers },
		);
	}
	if (accept === "application/vnd.think-agent.documents-smoke+json") {
		const documents = await probe(documentSmoke);
		return Response.json(
			{ release, checks: { documents } },
			{ status: documents === "ok" ? 200 : 503, headers },
		);
	}
	if (accept === "application/vnd.think-agent.text-attachments-smoke+json") {
		const verdict = await probe(() => runFixture.textAttachments(release));
		return Response.json(
			{ release, checks: { "text-attachments": verdict } },
			{ status: verdict === "ok" ? 200 : 503, headers },
		);
	}
	if (accept === WEB_POLICY_MEDIA) {
		const verdict = await probe(() => runFixture.webPolicy(release));
		return Response.json(
			{ release, checks: { "web-policy": verdict } },
			{ status: verdict === "ok" ? 200 : 503, headers },
		);
	}
	const fixture =
		accept === MONITOR_HISTORY_MEDIA
			? "monitor-history"
			: accept === GOALS_MEDIA
				? "goals"
				: fixtureMediaTypes.get(accept);
	if (fixture === "events") {
		let result: boolean | EventStage | "rpc";
		try {
			result = await runFixture.events(release);
		} catch {
			result = "rpc";
		}
		const ok = result === true;
		return Response.json(
			{
				release,
				checks: { events: ok ? "ok" : "failed" },
				stage: typeof result === "string" ? result : undefined,
			},
			{ status: ok ? 200 : 503, headers },
		);
	}
	if (
		fixture === "transcript" ||
		fixture === "approvals" ||
		fixture === "checkpoints" ||
		fixture === "models"
	) {
		const result = await Promise.resolve()
			.then(() => runFixture[fixture](release))
			.catch(() => undefined);
		if (result === true) {
			return Response.json({ release, checks: { [fixture]: "ok" } }, { headers });
		}
		const stages = {
			transcript: transcriptStages,
			models: modelStages,
			approvals: approvalStages,
			checkpoints: checkpointStages,
		}[fixture];
		const stage = stages.find((name) => name === result) ?? "rpc";
		return Response.json(
			{ release, checks: { [fixture]: "failed" }, stage },
			{ status: 503, headers },
		);
	}
	if (fixture) {
		const verdict = await probe(async () => (await runFixture[fixture](release)) === true);
		return Response.json(
			{ release, checks: { [fixture]: verdict } },
			{ status: verdict === "ok" ? 200 : 503, headers },
		);
	}

	const brain = env.SECOND_BRAIN;
	const [memory, gateway, search] = await Promise.all([
		brain ? probe(() => checkMemory(brain, env.SECOND_BRAIN_CONTEXT_WORKSPACE)) : "disabled",
		probe(async () => {
			const gateway = createAI({ binding: env.AI, gateway: env.AI_GATEWAY_ID });
			const { text } = await generateText({
				model: primaryModel(gateway, env.ASSISTANT_MODEL),
				prompt: "Reply with OK.",
				maxOutputTokens: 64,
				reasoning: "none",
				maxRetries: 0,
				abortSignal: AbortSignal.timeout(TIMEOUT_MS),
			});
			return text.trim().length > 0;
		}),
		probe(async () => {
			const { items } = await primarySearch(env).execute(
				{ query: "Cloudflare Workers documentation", limit: 1 },
				{ abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
			);
			return items.length > 0;
		}),
	]);
	const checks = { memory, gateway, search };
	const status = Object.values(checks).includes("failed") ? 503 : 200;
	return Response.json({ release, checks }, { status, headers });
}
