import { z } from "zod";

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
