import { z } from "zod";
import type { ModelSelection } from "./model-settings.ts";

export const fallbackRoutesSchema = z.array(
	z.discriminatedUnion("provider", [
		z.strictObject({
			provider: z.literal("anthropic"),
			id: z.string().regex(/^claude-[a-z0-9][a-z0-9.-]*$/u),
			tools: z.boolean(),
		}),
		z.strictObject({
			provider: z.literal("workers-ai"),
			id: z.string().regex(/^@cf\/[\w-][\w.-]*\/[\w-][\w.:-]*$/u),
			tools: z.boolean(),
		}),
	]),
);

export type ModelTarget = { provider: "anthropic" | "workers-ai"; id: string };

export function fallbackRoutes(
	env: Pick<Env, "MODEL_PRICES">,
	selection: Pick<ModelSelection, "primary" | "provider" | "fallback" | "fallbacks">,
) {
	const routes =
		selection.fallbacks ??
		(selection.fallback ? [{ provider: "workers-ai" as const, ...selection.fallback }] : []);
	const primaryProvider = selection.provider ?? "anthropic";
	return routes.filter(
		({ provider, id }) =>
			(provider !== primaryProvider || id !== selection.primary) &&
			(!selection.fallbacks || Object.hasOwn(env.MODEL_PRICES, id)),
	);
}

export function deploymentDiagnosticFallbacks(env: {
	ASSISTANT_MODEL: string;
	ASSISTANT_FALLBACK_MODEL?: string;
	ASSISTANT_FALLBACK_ROUTES?: unknown;
	MODEL_PRICES: Env["MODEL_PRICES"];
}): Array<ModelTarget> | undefined {
	const configured = env.ASSISTANT_FALLBACK_ROUTES;
	if (configured === null || configured === undefined) {
		return env.ASSISTANT_FALLBACK_MODEL
			? [{ provider: "workers-ai", id: env.ASSISTANT_FALLBACK_MODEL }]
			: [];
	}
	const routes = fallbackRoutesSchema.safeParse(configured);
	if (!routes.success || routes.data.some(({ id }) => !Object.hasOwn(env.MODEL_PRICES, id))) {
		return undefined;
	}
	return fallbackRoutes(env, {
		primary: env.ASSISTANT_MODEL,
		fallbacks: routes.data,
	});
}
