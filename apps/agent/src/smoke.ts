import { createAI } from "agents/models/ai-sdk";
import { generateText } from "ai";
import { inspectDoctor } from "./doctor.ts";
import { diagnosticModelProbes } from "./model-settings.ts";
import { primaryModel } from "./model.ts";
import { statusRelease } from "./release.ts";
import { secretsMatch } from "./telegram.ts";
import { primarySearch } from "./web.ts";

export const SMOKE_PATH = "/owner/smoke";
type Fixture =
	| "checkpoints"
	| "transcript"
	| "conversations"
	| "approvals"
	| "mcp-grants"
	| "events";
const fixtureMediaTypes = new Map<string, Fixture>([
	["application/vnd.think-agent.events-smoke+json", "events"],
	["application/vnd.think-agent.mcp-grants-smoke+json", "mcp-grants"],
	["application/vnd.think-agent.approvals-smoke+json", "approvals"],
	["application/vnd.think-agent.checkpoints-smoke+json", "checkpoints"],
	["application/vnd.think-agent.transcript-smoke+json", "transcript"],
	["application/vnd.think-agent.conversations-smoke+json", "conversations"],
]);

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
	runFixture: Record<Fixture, (release: string) => Promise<boolean>>,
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
	if (!release || request.headers.get("if-match") !== `"${release}"`) {
		return new Response(null, { status: 412, headers });
	}
	const accept = request.headers.get("accept") ?? "";
	if (accept === "application/vnd.think-agent.model-fallback-smoke+json") {
		// The release ledger cannot authorize a deployment-side charge yet.
		return Response.json(
			{ release, checks: { modelFallback: "blocked" } },
			{ status: 503, headers },
		);
	}
	if (accept === "application/vnd.think-agent.diagnostics-smoke+json") {
		const { bindings, secrets, primary, fallback, memory } = await inspectDoctor(
			env,
			diagnosticModelProbes(env),
		);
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
	const fixture = fixtureMediaTypes.get(accept);
	if (fixture) {
		const verdict = await probe(() => runFixture[fixture](release));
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
