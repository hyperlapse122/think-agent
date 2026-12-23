import { createAI } from "agents/models/ai-sdk";
import { generateText } from "ai";
import { primaryModel } from "./model.ts";
import { secretsMatch } from "./telegram.ts";
import { primarySearch } from "./web.ts";

export const SMOKE_PATH = "/owner/smoke";

const TIMEOUT_MS = 15_000;
type Status = "ok" | "failed";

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

export async function smokeCheck(request: Request, env: Env) {
	const headers = { "cache-control": "no-store" };
	const secret = env.OWNER_CLIENT_SECRET;
	if (
		!secret ||
		!(await secretsMatch(request.headers.get("authorization") ?? "", `Bearer ${secret}`))
	) {
		return new Response(null, { status: 401, headers });
	}
	if (request.headers.get("if-match") !== `"${env.RELEASE_SHA}"`) {
		return new Response(null, { status: 412, headers });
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
	return Response.json({ release: env.RELEASE_SHA, checks }, { status, headers });
}
